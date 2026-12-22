# Gateway image

`Dockerfile` builds the Antseed gateway image: the API-key gateway and the buyer it runs, in one container, from a published `@antseed/cli` version. `.github/workflows/gateway-image.yml` builds it for linux/amd64 and linux/arm64 and pushes it to `ghcr.io/antseed/gateway:<version>` and `:latest`, with a signed build provenance attestation.

`compose.yaml` and `Caddyfile` serve it over HTTPS: Caddy shares the gateway's network, so the gateway listens on `127.0.0.1` and trusts the client address and https Caddy forwards, as with the server installer.

How to run it: https://antseed.com/docs/gateway/docker/

Build it locally:

```bash
docker build --build-arg ANTSEED_VERSION=<cli version> -t antseed-gateway deploy/gateway
```

The image doesn't update itself (`ANTSEED_NO_UPDATE_CHECK=1`): a new CLI release reaches it only through a new image, so run the workflow after each CLI release (publish skill, step 9b).
