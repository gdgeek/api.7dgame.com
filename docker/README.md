# Node API image

Build from the repository root with `docker build -f docker/Release --target develop-node --build-arg GIT_COMMIT="$(git rev-parse HEAD)" -t xrugc-api:local .`. The final `release` stage uses the same runtime. Run `bash scripts/ci/smoke-develop-node.sh xrugc-api:local` to exercise the image without credentials or an external network.

The runtime uses UID and GID 33. Mount signing keys read-only and grant this UID read access. Keep persistent storage writable. Use the image health check and entrypoint, port 80 and SIGTERM. The compatibility command names only support previously configured containers. The API never runs DDL on startup.
