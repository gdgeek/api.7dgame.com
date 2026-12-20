#!/bin/bash
# Run the exact develop image without networks, mounts or real credentials.
set -euo pipefail
image=${1:?Supply the built develop image}
expected_commit=$(git rev-parse HEAD)
SWAGGER_PASSWORD=$(openssl rand -hex 20)
export SWAGGER_PASSWORD
container=$(docker run --detach --network none \
    -e SWAGGER_USERNAME=ci -e SWAGGER_PASSWORD \
    -e CORS_ALLOWED_ORIGINS=https://client.example \
    -e MYSQL_HOST=127.0.0.1 -e REDIS_HOST=127.0.0.1 \
    "$image")
trap 'docker rm -f "$container" >/dev/null' EXIT

docker exec -i "$container" node --input-type=module - "$expected_commit" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { get } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

function probe(path, headers = {}, port = 80) {
  return new Promise((resolve, reject) => {
    get({ hostname: '127.0.0.1', port, path, headers: { host:'api.xrteeth.com', ...headers },
      signal: AbortSignal.timeout(5000) }, async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        const bytes = Buffer.concat(chunks)
        resolve({ status:res.statusCode, headers:res.headers, bytes, body:bytes.toString('utf8') })
      } catch (e) { reject(e) }
    }).on('error', reject)
  })
}

const route = '/v1/system/deployment'
const origin = process.env.CORS_ALLOWED_ORIGINS
let response
for (let attempt = 0; attempt < 100; attempt++) {
  try { response = await probe(route, {origin}) } catch {}
  if (response?.status === 200) break
  await sleep(100)
}
assert.equal(response?.status, 200)
assert.equal(response.headers['access-control-allow-origin'], origin)
assert.equal(response.body, (await probe(route, {origin}, 17881)).body)
assert.equal((await probe(route, {origin:'https://untrusted.example'})).headers['access-control-allow-origin'], undefined)
for (const path of ['/robots.txt','/.well-known/apple-app-site-association','/apple-app-site-association','/favicon.ico','/css/site.css','/Toolbar.js']) {
  const staticFile=await probe(path)
  assert.equal(staticFile.status,200,path)
  assert.deepEqual(staticFile.bytes,readFileSync('/var/www/html/advanced/api/web'+path),path)
}
assert.equal((await probe('/phpinfo.php')).status,404)
assert.equal((await probe('/robots.txt', {host:'app.xrugc.com'})).status, 200)
assert.equal((await probe('/v1/plugin/verify-token')).status, 401)
assert.equal((await probe('/swagger')).status, 401)
const basic = Buffer.from('ci:' + process.env.SWAGGER_PASSWORD).toString('base64')
assert.equal((await probe('/swagger', {authorization:'Basic ' + basic})).status, 200)
const health = await probe('/health')
assert.equal(health.status, 503)
const body = JSON.parse(health.body)
assert.equal(body.status, 'unhealthy')
assert.equal(body.gitCommit, process.argv[2])
assert.equal(body.version, readFileSync('/opt/xrugc-api/BUILD_TIME','utf8').trim())
assert.equal(body.checks.database.status, 'down')
assert.equal(body.checks.redis.status, 'down')
console.log('Develop Node API, Apache, backend host, authorization, CORS, revision and dependency failure checks passed.')
JS

docker stop --time 8 "$container" >/dev/null
test "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = 0

# Verify the actual Apache proxy separately with an in-memory upstream and
# two independent peers. Client-provided address headers must not win.
docker run --network none --rm -i "$image" bash -ec '
  apache2-foreground-php >/dev/null 2>&1 &
  exec setpriv --reuid=www-data --regid=www-data --init-groups --no-new-privs node --input-type=module
' <<'JS'
import assert from 'node:assert/strict'
import { createServer, get } from 'node:http'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { context } from '/opt/xrugc-api/src/http.js'
const server = createServer((req, res) => {
  const {ip} = context(req, res, { env: {API_APACHE_PROXY:'1'} })
  res.end(JSON.stringify({ip, host:req.headers.host, url:req.url, auth:req.headers.authorization}))
})
server.listen(17881, '127.0.0.1')
await once(server, 'listening')
const path = '/v1/plugin/verify-token?test=1%2B2'
const host = 'api.xrugc.com'
const auth = 'Bearer ci-fixture'
function probe(localAddress) {
  return new Promise((resolve, reject) => {
    get({ hostname:'127.0.0.1', port:80, path, localAddress, agent:false, signal:AbortSignal.timeout(3000),
      headers:{host, authorization:auth,'x-api-remote-addr':'192.0.2.1','x-forwarded-for':'192.0.2.1'} }, async res => {
      try {
        let body=''
        for await (const chunk of res) body += chunk
        resolve(JSON.parse(body))
      } catch (e) { reject(e) }
    }).on('error', reject)
  })
}
for (const ip of ['127.0.0.2','127.0.0.3']) {
  let result
  for (let i = 0; i < 50; i++) {
    try { result = await probe(ip); break } catch (e) {
      if (e.code !== 'ECONNREFUSED') throw e
      await sleep(50)
    }
  }
  assert.deepEqual(result, {ip, host, url:path, auth})
}
server.close()
console.log('Apache preserved Host, Authorization and URL and overwrote client peer headers.')
JS
