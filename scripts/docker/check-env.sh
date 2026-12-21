#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
for file in .env.docker jwt_keys/jwt-key.pem jwt_keys/jwt-key-pub.pem; do
  test -s "$file" || { echo "Configure $file first. See README.md." >&2; exit 1; }
done
docker compose --env-file .env.docker config --quiet
