import { accessSync, constants, readFileSync, statSync } from 'node:fs'

const env = process.env
const commit = readFileSync(new URL('./GIT_COMMIT', import.meta.url), 'utf8').trim()
const built = readFileSync(new URL('./BUILD_TIME', import.meta.url), 'utf8').trim()
if (!/^[a-f0-9]{40}$/.test(commit) || !built || !process.getuid()) {
  console.error('API requires valid build metadata and a non-root user')
  process.exit(1)
}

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

switch (process.argv[2]) {
  case 'check':
    // The image build checks the revision and effective UID without mounted keys.
    break
  case 'start':
    if (/^0{40}$/.test(commit) && !/^(0|false|no|off|)$/i.test((env.TASK51_STAGE_B_COORDINATOR_ENABLED || '').trim())) {
      console.error('Task 5.1 requires a versioned API image')
      process.exit(1)
    }
    if (env.JWT_KEY || env.JWT_PUB_KEY) checkKeyPaths()
    Object.assign(env, {
      NODE_ENV: 'production', TZ: 'Asia/Shanghai', GIT_COMMIT: commit, BUILD_TIME: built,
      HOST: env.HOST || '0.0.0.0', PORT: env.PORT || '80',
      API_LOG_DIRECTORY: env.API_LOG_DIRECTORY || env.YII_LOG_DIRECTORY || '/var/www/html/advanced/api/runtime/logs',
    })
    await import('./src/index.js')
    break
  case 'health':
    checkKeyPaths()
    try {
      const res = await fetch('http://127.0.0.1:' + Number(env.PORT || 80) + '/health', {
        signal: AbortSignal.timeout(10000), redirect: 'error',
      })
      const body = await res.json()
      if (res.ok && body.status === 'healthy' && body.gitCommit === commit && body.version === built) break
    } catch {}
    process.exit(1)
    break
  default:
    process.exit(1)
}
