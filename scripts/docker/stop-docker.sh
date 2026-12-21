#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ $# -gt 0 ]]; then echo 'Only non-destructive shutdown is supported.' >&2; exit 2; fi
exec make down
