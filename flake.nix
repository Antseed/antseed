{
  description = "AntSeed development environment and CLI package";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;

      # Prebuilt native binaries fetched by prebuild-install at package build
      # time (the pnpm sandbox has no network, so they are pinned here).
      # Versions must stay in sync with pnpm-lock.yaml.
      prebuildInfo = {
        better-sqlite3 = {
          version = "12.6.2";
          abi = "node-v137";
          repo = "WiseLibs/better-sqlite3";
          napi = false;
          hashes = {
            x86_64-linux = "sha256-MTi6apJotwoZSyEoCcEpZ7d6wobWVkX4+wFHJGS5hls=";
            aarch64-linux = "sha256-TmbCwMviACBgCKNfvPuKiTqkdd8iOhEAzMUNbdLc6EQ=";
            x86_64-darwin = "sha256-/gYtua8AzW1J5kd3vBuwkzZErhoQu6bZFi6DGRBoIno=";
            aarch64-darwin = "sha256-ZkqBSpBFDrRy9yl9GZK33CtRLDfKu9mhAps+hY56mBw=";
          };
        };
        node-datachannel = {
          version = "0.7.0";
          abi = "napi-v8";
          repo = "murat-dogan/node-datachannel";
          napi = true;
          hashes = {
            x86_64-linux = "sha256-Ua6kZdUJMi+39hw7teHCbZbiTXoqk85pYp3Y+PKlJGw=";
            aarch64-linux = "sha256-Slpx9pTjMc1Bkv5JiDPoQDfFTURK1jxBDjkuo8afAbw=";
            x86_64-darwin = "sha256-aTeyR9F9c0ogujPGPtET7gWTK30MGO4jpYB1LpWCoPw=";
            aarch64-darwin = "sha256-Kd7nVMz2tqymCAFc5HsxvQK4BBK/X401VtNj99tan0c=";
          };
        };
        keytar = {
          version = "7.9.0";
          abi = "napi-v3";
          repo = "atom/node-keytar";
          napi = true;
          hashes = {
            x86_64-linux = "sha256-LXV1P6v53OtJU3riMeGJfeU3J7wPrbwqAeY3ShRDxnw=";
            aarch64-linux = "sha256-HFGsnSLKqIWwwvRhFvomqxfLEVlRJj2uo9YMRBelQ70=";
            x86_64-darwin = "sha256-TOVuOJbnai3q7xP4o2IH76bZTZZnjTAgCVLYPTJ+tfk=";
            aarch64-darwin = "sha256-GV8IVeJvg+DWHiKNG2HHdpuqmTJEUY3Jh52dVxBMfOw=";
          };
        };
      };

      # The pnpm that package.json pins. nixpkgs ships pnpm_12 at 12.9.0, which is in the range of
      # GHSA-jg5c-8mvg-5wph, so build the pinned release with nixpkgs' own pnpm 12 recipe. That
      # release builds with Rust 1.100 (its rust-toolchain.toml) and already carries the webpki
      # updates nixpkgs patches into 12.9.0. Drop this when nixpkgs' pnpm_12 reaches the pin.
      # The version comes from packageManager, so a pnpm bump that misses the hashes below fails
      # the build on srcHash instead of building the old release.
      pinnedPnpm = pkgs: pkgs.pnpm_12.override {
        version = pkgs.lib.removePrefix "pnpm@" (builtins.fromJSON (builtins.readFile ./package.json)).packageManager;
        srcHash = "sha256-2tfLwn9otsByuIEozksOVV9f7jcPhIkVveMd6CfkQdc=";
        cargoHash = "sha256-VIwECY9es+86zTHN6nI+E8AakBn+1aB1+U0jbcV2H88=";
        cargoPatches = [ ];
        rustPackages_1_97 = pkgs.rustPackages_1_100;
      };

      platformInfo = {
        x86_64-linux = { os = "linux"; cpu = "x64"; };
        aarch64-linux = { os = "linux"; cpu = "arm64"; };
        x86_64-darwin = { os = "darwin"; cpu = "x64"; };
        aarch64-darwin = { os = "darwin"; cpu = "arm64"; };
      };
    in
    {
      devShells = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              cacert
              cmake
              git
              ninja
              nodejs_24
              pkg-config
              (pinnedPnpm pkgs)
              python311
            ] ++ lib.optionals stdenv.isLinux [
              libsecret
            ];

            shellHook = ''
              export PATH="$PWD/node_modules/.bin:$PATH"
              export npm_config_python="${pkgs.python311}/bin/python3"
            '';
          };
        });

      packages = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          inherit (pkgs) lib stdenv;

          nodejs = pkgs.nodejs_24;
          pnpm = pinnedPnpm pkgs;
          inherit (nodejs) version;

          platform = platformInfo.${system};

          prebuildTarballs = lib.mapAttrs (name: info:
            let
              file = "${name}-v${info.version}-${info.abi}-${platform.os}-${platform.cpu}.tar.gz";
            in
            pkgs.fetchurl {
              url = "https://github.com/${info.repo}/releases/download/v${info.version}/${file}";
              hash = info.hashes.${system};
            }
          ) prebuildInfo;

          cliVersion = (lib.importJSON ./apps/cli/package.json).version;

          # Modules the bundle needs at runtime that cannot be inlined:
          # the native packages above plus their pure-JS runtime deps.
          runtimeNodeModules = [
            "better-sqlite3"
            "bindings"
            "countries-list"
            "file-uri-to-path"
            "geoip-country"
            "keytar"
            "koffi"
            "node-datachannel"
            "node-domexception"
          ];
        in
        {
          default = stdenv.mkDerivation (finalAttrs: {
            pname = "antseed-cli";
            version = cliVersion;

            src = lib.cleanSourceWith {
              src = ./.;
              filter = path: type:
                (type != "directory" || baseNameOf path != "node_modules")
                && lib.cleanSourceFilter path type;
            };

            pnpmDeps = pkgs.fetchPnpmDeps {
              inherit (finalAttrs) pname version src;
              inherit pnpm;
              fetcherVersion = 5;
              pnpmWorkspaces = [ "@antseed/cli..." ];
              # NIX-PNPM-HASH: this fixed-output hash goes stale on every
              # pnpm-lock.yaml change (the store no longer matches). After
              # touching the lockfile, regenerate it with:
              #   ./scripts/update-nix-hash.sh
              hash = "sha256-SnbZsEaXy7puHsc4x03vZkSjegCESjNcY00pqQ+ztSg=";
            };

            pnpmWorkspaces = [ "@antseed/cli..." ];

            # Avoid the Darwin Bash locale crash in patchShebangs (nixpkgs#565511).
            env = lib.optionalAttrs stdenv.isDarwin { LANG = "C"; };

            nativeBuildInputs = [
              nodejs
              pnpm
              pkgs.pnpmConfigHook
              pkgs.esbuild
              pkgs.makeWrapper
              pkgs.writableTmpDirAsHomeHook
            ] ++ lib.optionals stdenv.isLinux [
              pkgs.autoPatchelfHook
            ];

            # pnpm's hoisted linker sometimes fails in the sandbox with
            # ERR_PNPM_EEXIST (two copies of one package racing for the same
            # file); the same install passes when run again. pnpmConfigHook
            # exits on the first failure, so take it out of the configure hooks
            # and run it here, up to three times, from a clean tree each time.
            preConfigure = ''
              keptHooks=()
              for hook in "''${postConfigureHooks[@]}"; do
                [ "$hook" = pnpmConfigHook ] || keptHooks+=("$hook")
              done
              postConfigureHooks=("''${keptHooks[@]}")
            '';
            postConfigure = ''
              for attempt in 1 2 3; do
                if (pnpmConfigHook); then
                  break
                fi
                if [ "$attempt" = 3 ]; then
                  echo "error: pnpm install failed three times" >&2
                  exit 1
                fi
                echo "pnpm install failed (attempt $attempt of 3); retrying from a clean tree" >&2
                find . -name node_modules -type d -prune -exec rm -rf {} +
              done
            '';

            # Shared libraries for the prebuilt native binaries (Linux).
            buildInputs = lib.optionals stdenv.isLinux [
              pkgs.glib
              pkgs.libsecret
              stdenv.cc.cc.lib
            ];

            buildPhase = ''
              runHook preBuild

              # pnpm installs with --ignore-scripts, so replicate the install
              # scripts the build actually depends on.

              # 1. packages/node postinstall: patch ethers type declarations.
              node packages/node/scripts/patch-ethers.js

              # 2. Native modules: unpack the pinned prebuilds exactly the way
              #    prebuild-install would (it checks ./prebuilds/<tarball> first).
              #    The workspace uses node-linker=hoisted, so packages are real
              #    directories directly under node_modules/.
              pi_bin="$(readlink -f node_modules/prebuild-install)/bin.js"

              install_prebuild() {
                local pkg="$1" tarball="$2" file="$3"; shift 3
                local dir
                dir="$(readlink -f "node_modules/$pkg")"
                if [ ! -d "$dir" ]; then
                  echo "error: package $pkg not found in node_modules" >&2
                  return 1
                fi
                echo "Installing prebuild for $pkg ($dir)"
                mkdir -p "$dir/prebuilds"
                cp "$tarball" "$dir/prebuilds/$file"
                (cd "$dir" && node "$pi_bin" "$@")
              }

              ${lib.concatStringsSep "\n" (lib.mapAttrsToList (name: info:
                let
                  file = "${name}-v${info.version}-${info.abi}-${platform.os}-${platform.cpu}.tar.gz";
                in
                "install_prebuild ${name} ${prebuildTarballs.${name}} ${file} ${lib.optionalString info.napi "-r napi"}"
              ) prebuildInfo)}

              # 3. Type-check/build the workspace packages the CLI depends on.
              #    The pnpmConfigHook's patchShebangs only covers the root
              #    node_modules, but pnpm recreates .bin wrapper scripts in
              #    per-package node_modules whose /usr/bin/env shebangs break
              #    inside the sandbox — patch those too.
              find apps packages plugins -type d -name node_modules | while read -r d; do
                patchShebangs "$d"
              done
              #    Native bin wrappers (esbuild) can lose their exec bit in
              #    the pnpm store, so restore it before vite shells out to them.
              for f in node_modules/@esbuild/*/bin/esbuild node_modules/*/node_modules/@esbuild/*/bin/esbuild; do
                [ -f "$f" ] && chmod +x "$f"
              done
              pnpm --filter='@antseed/cli...' run build

              # 4. Bundle the CLI into a single ESM file; native modules stay
              #    external and are shipped alongside (same as build:bundle).
              # ESM output breaks CJS deps that call require(); shim it.
              esbuild apps/cli/src/cli/index.ts \
                --bundle --platform=node --format=esm \
                --outfile=apps/cli/dist/bundle.mjs \
                --external:better-sqlite3 --external:node-datachannel \
                --external:koffi --external:keytar \
                '--banner:js=import { createRequire as __antseedCreateRequire } from "node:module"; var require = __antseedCreateRequire(import.meta.url);'

              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall

              mkdir -p "$out/libexec/antseed/node_modules" "$out/bin"

              cp apps/cli/dist/bundle.mjs "$out/libexec/antseed/"

              # Web dashboard assets; @antseed/payments resolves ./web relative
              # to import.meta.url, which is the bundle's directory once built.
              cp -r apps/payments/dist/web "$out/libexec/antseed/web"
              cp -r apps/ants/dist/ants-web "$out/libexec/antseed/ants-web"
              # Gateway console web app: @antseed/gateway-console resolves
              # ./dist/ relative to import.meta.url, i.e. the bundle's directory.
              cp -r apps/gateway-console/dist "$out/libexec/antseed/dist"

              for pkg in ${lib.concatStringsSep " " runtimeNodeModules}; do
                if [ -e "node_modules/$pkg" ]; then
                  cp -rL "node_modules/$pkg" "$out/libexec/antseed/node_modules/$pkg"
                fi
              done

              # koffi's npm package ships binaries for every platform; keep
              # only the target one so autoPatchelf does not trip on the rest.
              if [ -d "$out/libexec/antseed/node_modules/koffi/build/koffi" ]; then
                find "$out/libexec/antseed/node_modules/koffi/build/koffi" \
                  -mindepth 1 -maxdepth 1 \
                  ! -name "${platform.os}_${platform.cpu}" \
                  -exec rm -rf {} +
              fi

              makeWrapper ${nodejs}/bin/node "$out/bin/antseed" \
                --add-flags "$out/libexec/antseed/bundle.mjs" \
                --prefix PATH : ${lib.makeBinPath [ nodejs ]}

              runHook postInstall
            '';

            meta = {
              description = "AntSeed Network CLI — P2P network for AI services";
              homepage = "https://github.com/antseed/antseed";
              license = lib.licenses.gpl3Only;
              mainProgram = "antseed";
              platforms = systems;
            };
          });
        });

      apps = forAllSystems (system: {
        default = {
          type = "app";
          program = "${self.packages.${system}.default}/bin/antseed";
        };
      });
    };
}
