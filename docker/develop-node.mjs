import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const env = process.env
const commit = readFileSync(new URL('./GIT_COMMIT', import.meta.url), 'utf8').trim()
const built = readFileSync(new URL('./BUILD_TIME', import.meta.url), 'utf8').trim()
const local = 'http://127.0.0.1:17881'
if (!/^[a-f0-9]{40}$/.test(commit) || !built || !process.getuid()) process.exit(1)

// Check the effective worker UID against the mounted paths. Do not read,
// copy, change permissions on, or log either key during this check.
function checkKeyPaths() {
  try {
    for (const path of [env.JWT_KEY || '/var/www/.ssh/jwt-key.pem', env.JWT_PUB_KEY || '/var/www/.ssh/jwt-key-pub.pem']) {
      if (!statSync(path).isFile()) throw new Error()
      accessSync(path, constants.R_OK)
    }
  } catch {
    console.error('JWT key files unavailable to the API worker')
    process.exit(1)
  }
}

async function checkListener() {
  // A release-image smoke must also work with unavailable DB and Redis.
  // Only expose port 80 once an actual API response is available.
  for (let i = 0; i < 200; ++i) {
    try {
      const res = await fetch(local + '/v1/system/deployment', { signal: AbortSignal.timeout(500) })
      if (res.ok && (await res.json()).features) return
    } catch {}
    await sleep(50)
  }
  console.error('Node API listener did not become ready')
  process.exit(1)
}

switch (process.argv[2]) {
  case 'start':
    if (env.JWT_KEY || env.JWT_PUB_KEY) checkKeyPaths()
    Object.assign(env, {
      NODE_ENV: 'production', TZ: 'Asia/Shanghai', GIT_COMMIT: commit, BUILD_TIME: built,
      HOST: '127.0.0.1', PORT: '17881', API_APACHE_PROXY: '1',
      YII_LOG_DIRECTORY: env.YII_LOG_DIRECTORY || '/var/www/html/advanced/api/runtime/logs',
    })
    await import('./src/index.js')
    break
  case 'ready':
    await checkListener()
    break
  case 'health':
    checkKeyPaths()
    try {
      const res = await fetch('http://127.0.0.1/health', { signal: AbortSignal.timeout(10000) })
      const body = await res.json()
      if (res.ok && body.status === 'healthy' && body.gitCommit === commit) break
    } catch {}
    process.exit(1)
    break
  default:
    process.exit(1)
}
