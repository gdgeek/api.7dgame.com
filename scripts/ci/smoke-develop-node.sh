#!/bin/bash
# No published ports, external networks, mounts, or real credentials.
set -euo pipefail
image=${1:?Supply the built API image}
expected_commit=${EXPECTED_GIT_COMMIT:-$(git rev-parse HEAD)}
SWAGGER_PASSWORD=$(openssl rand -hex 20)
TASK51_STAGE_B_INTERNAL_TOKEN=$(openssl rand -base64 32 | tr '/+' '_-' | tr -d '=\n')
export SWAGGER_PASSWORD TASK51_STAGE_B_INTERNAL_TOKEN
container=
cleanup() {
    if [[ -n $container ]]; then docker rm -f "$container" >/dev/null; fi
}
trap cleanup EXIT

test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$expected_commit"
docker run --pull=never --network none --rm "$image" node /opt/xrugc-api/src/console/index.js --help >/dev/null

for mode in native legacy; do
    run=(docker run --pull=never --detach --network none
         -e SWAGGER_USERNAME=ci -e SWAGGER_PASSWORD
         -e CORS_ALLOWED_ORIGINS=https://client.example
         -e MYSQL_HOST=127.0.0.1 -e REDIS_HOST=127.0.0.1)
    if [[ $mode = legacy ]]; then
        # Simulate a retained entrypoint, command, working directory and stop signal.
        # Bind the coordinator to this synthetic test revision to exercise its rejection paths.
        run+=(--entrypoint docker-php-entrypoint --workdir /var/www/html/advanced --stop-signal SIGWINCH
              -e API_APACHE_PROXY=1 -e TASK51_STAGE_B_INTERNAL_TOKEN
              -e TASK51_STAGE_B_COORDINATOR_ENABLED=1
              -e TASK51_STAGE_B_COORDINATOR_PUBLIC_ORIGIN=https://api.xrteeth.com
              -e TASK51_STAGE_B_COORDINATOR_SERVER_PUBLISH_SHA="$expected_commit"
              "$image" apache2-foreground)
    else
        run+=("$image")
    fi
    container=$("${run[@]}")

    docker exec "$container" sh -ec '
        test "$(id -u)" = 33
        test "$(id -g)" = 33
        for binary in php composer apache2 apache2ctl; do
            if command -v "$binary" >/dev/null; then exit 1; fi
        done
        test ! -e /var/www/html/advanced/vendor
        test -w /var/www/html/advanced/api/runtime/logs
        test -w "$LOCAL_STORAGE_ROOT"
        test -s /opt/xrugc-api/db/baseline.sql
        test -s /opt/xrugc-api/src/console/task51.sql
    '
    if [[ $mode = legacy ]]; then
        # Without mounted keys this must reach the real Node probe, which
        # fails closed. A setpriv/initgroups failure would instead return 127.
        status=0
        message=$(docker exec "$container" setpriv --reuid=www-data --regid=www-data --init-groups --no-new-privs node /opt/xrugc-api/develop-node.mjs health 2>&1) || status=$?
        test "$status" = 1
        test "$message" = "JWT key files unavailable to the API worker"
        docker exec "$container" setpriv --no-new-privs node -e 'if (process.getuid() !== 33) process.exit(1)'
    fi
    docker exec -i "$container" node --input-type=module - "$expected_commit" "$mode" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync, readlinkSync } from 'node:fs'
import { request } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { context } from '/opt/xrugc-api/src/http.js'
const [commit, mode] = process.argv.slice(2)
const legacy = mode === 'legacy'
assert.match(process.version, /^v24\./)
assert.equal(readlinkSync('/proc/1/exe'), process.execPath)

function probe(path, headers = {}, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    request({ hostname: '127.0.0.1', port: 80, method, path, headers: { host: 'api.xrteeth.com', ...headers },
      signal: AbortSignal.timeout(5000) }, async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        const bytes = Buffer.concat(chunks)
        resolve({ status: res.statusCode, headers: res.headers, bytes, body: bytes.toString('utf8') })
      } catch (e) { reject(e) }
    }).on('error', reject).end(body)
  })
}

const route = '/v1/system/deployment'
const origin = process.env.CORS_ALLOWED_ORIGINS
let response
for (let attempt = 0; attempt < 100; attempt++) {
  try { response = await probe(route, { origin }) } catch {}
  if (response?.status === 200) break
  await sleep(100)
}
assert.equal(response?.status, 200)
assert.equal(response.headers['access-control-allow-origin'], origin)
assert.equal((await probe(route, { origin: 'https://untrusted.example' })).headers['access-control-allow-origin'], undefined)
for (const path of ['/robots.txt', '/.well-known/apple-app-site-association', '/apple-app-site-association', '/favicon.ico', '/css/site.css', '/Toolbar.js']) {
  const file = await probe(path)
  assert.equal(file.status, 200, path)
  assert.deepEqual(file.bytes, readFileSync('/opt/xrugc-api/src/static' + path), path)
  assert.equal((await probe(path, {}, 'HEAD')).headers['content-length'], String(file.bytes.length))
}
for (const path of ['/phpinfo.php', '/.env', '/db/baseline.sql']) assert.equal((await probe(path)).status, 404)
for (const path of [route, '/robots.txt', '/health']) assert.equal((await probe(path, { host: 'APP.xrugc.com:80' })).status, 410)
assert.equal((await probe('/v1/plugin/verify-token')).status, 401)
assert.equal((await probe('/swagger')).status, 401)
const basic = Buffer.from('ci:' + process.env.SWAGGER_PASSWORD).toString('base64')
assert.equal((await probe('/swagger', { authorization: 'Basic ' + basic })).status, 200)

for (const action of ['issue', 'claim', 'consume']) {
  const path = '/v1/task51/stage-b/' + action
  for (const [url, size, status] of [[path, 16385, 413], [path, 2, legacy ? 403 : 404], ['/index.php' + path, 2, 404]]) {
    const res = await probe(url, {}, 'POST', Buffer.alloc(size))
    assert.equal(res.status, status, url)
    assert.equal(res.headers['cache-control'], 'no-store, private, max-age=0')
  }
}

for (const remoteAddress of ['127.0.0.1', '192.0.2.99']) {
  const req = { socket: { remoteAddress }, method: 'GET', url: '/health',
    headers: { host: 'api.example', 'x-api-remote-addr': '192.0.2.1', 'x-forwarded-for': '192.0.2.2' } }
  assert.equal(context(req, {}, { env: process.env }).ip, remoteAddress)
}
const health = await probe('/health')
assert.equal(health.status, 503)
const body = JSON.parse(health.body)
assert.equal(body.status, 'unhealthy')
assert.equal(body.runtime, 'nodejs')
assert.equal(body.gitCommit, commit)
assert.equal(body.version, readFileSync('/opt/xrugc-api/BUILD_TIME', 'utf8').trim())
assert.equal(body.checks.database.status, 'down')
assert.equal(body.checks.redis.status, 'down')
console.log('Node 24 API smoke passed (' + mode + ' command).')
JS

    docker logs "$container" 2>&1 | grep -F '"route":"v1/system/deployment","status":200' >/dev/null
    docker stop --time 8 "$container" >/dev/null
    test "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = 0
    cleanup
    container=
done
