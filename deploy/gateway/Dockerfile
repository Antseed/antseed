# syntax=docker/dockerfile:1.7
#
# Antseed gateway image: the API-key gateway and the buyer it runs, from a published
# @antseed/cli version. Built and published by .github/workflows/gateway-image.yml;
# see deploy/gateway/README.md and https://antseed.com/docs/gateway/docker.
#
#   docker build --build-arg ANTSEED_VERSION=<cli version> -t antseed-gateway deploy/gateway

ARG NODE_IMAGE=node:24-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9

FROM ${NODE_IMAGE} AS build
ARG ANTSEED_VERSION
# Build tools in case a native module (better-sqlite3, node-datachannel) has no prebuild.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ cmake \
    && rm -rf /var/lib/apt/lists/*
RUN test -n "${ANTSEED_VERSION}" || { echo "pass --build-arg ANTSEED_VERSION=<cli version>"; exit 1; }
# npm 11 runs install scripts only for the packages named here: the native modules.
RUN npm install --global --prefix /opt/antseed --no-audit --no-fund \
      --allow-scripts=@antseed/node,better-sqlite3,node-datachannel \
      "@antseed/cli@${ANTSEED_VERSION}" \
    && npm cache clean --force \
    && /opt/antseed/bin/antseed --version

FROM ${NODE_IMAGE}
ARG ANTSEED_VERSION
LABEL org.opencontainers.image.title="antseed-gateway" \
      org.opencontainers.image.description="Antseed API-key gateway and buyer" \
      org.opencontainers.image.source="https://github.com/Antseed/antseed" \
      org.opencontainers.image.version="${ANTSEED_VERSION}"
# tini reaps the buyer the gateway runs as a child and forwards stop signals to the gateway.
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 antseed \
    && useradd --system --uid 10001 --gid 10001 --home-dir /var/lib/antseed --shell /usr/sbin/nologin antseed \
    && install -d -o antseed -g antseed -m 0700 /var/lib/antseed
COPY --from=build /opt/antseed /opt/antseed
# Everything the CLI keeps (wallets, gateway database, config, plugins) is under
# $HOME/.antseed, so the one volume holds the whole gateway. A new image is how it
# updates, so the CLI's own update check stays off. The MALLOC_ settings make glibc
# give freed request buffers back to the OS, as the server installer does.
ENV HOME=/var/lib/antseed \
    PATH=/opt/antseed/bin:$PATH \
    NODE_ENV=production \
    ANTSEED_NO_UPDATE_CHECK=1 \
    MALLOC_ARENA_MAX=2 \
    MALLOC_MMAP_THRESHOLD_=131072 \
    MALLOC_TRIM_THRESHOLD_=131072
USER antseed
WORKDIR /var/lib/antseed
VOLUME ["/var/lib/antseed"]
# The gateway (API and console). The buyer's port, 8377, stays inside the container.
# The UID and GID 10001 own the volume: a file mounted for the gateway to read (a
# passphrase file, a migration bundle) must be readable by them.
EXPOSE 8379
# Healthy while the gateway serves and its buyer answers. The buyer is checked too: the
# gateway keeps serving after it gives up restarting a buyer that keeps failing to start.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "Promise.all(['http://127.0.0.1:8379/healthz','http://127.0.0.1:8377/_antseed/buyer-identities'].map((u)=>fetch(u,{signal:AbortSignal.timeout(4000)}).then((r)=>{if(!r.ok)throw new Error(u)}))).then(()=>process.exit(0),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "antseed"]
# Listens on every address of the container, so a published port reaches it. Behind a
# reverse proxy that shares the container's network (compose.yaml), pass --host 127.0.0.1.
CMD ["gateway", "start", "--host", "0.0.0.0"]
