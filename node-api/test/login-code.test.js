import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { codeSettings } from '../src/identity/codes.js'
import { digest } from '../src/identity/common.js'
import { health, loginCodeHealth } from '../src/platform.js'

const redisOnly = { LOGIN_CODE_READ_MODE: 'redis', LOGIN_CODE_WRITE_MODE: 'redis' }
const custom = { ...redisOnly, LOGIN_CODE_REDIS_PREFIX: ' custom:v1:: ' }
const fingerprint = digest('login-code-v1\ncustom:v1\n60\n300')

test('Yii login-code configuration pins the default fingerprint even with a custom prefix', () => {
  assert.throws(() => codeSettings(custom), /LOGIN_CODE_PROTOCOL_FINGERPRINT/)
  assert.throws(() => codeSettings({ ...custom, LOGIN_CODE_PROTOCOL_FINGERPRINT: '' }))
  assert.throws(() => codeSettings({ LOGIN_CODE_PROTOCOL_FINGERPRINT: fingerprint.toUpperCase() }))
  assert.equal(codeSettings({ LOGIN_CODE_PROTOCOL_FINGERPRINT: '' }).read, 'database')
  assert.deepEqual(codeSettings({ ...custom, LOGIN_CODE_PROTOCOL_FINGERPRINT: fingerprint,
    LOGIN_CODE_ISSUE_LIMIT: ' 07 ', LOGIN_CODE_LEGACY_DB_AVAILABLE: ' Off ' }),
  { read: 'redis', write: 'redis', limit: 7, prefix: 'custom:v1', fingerprint })
})

test('main entry rejects protocol drift before opening a listener', () => {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url))], {
    env: { ...custom, HOST: '127.0.0.1', PORT: '-1' }, encoding: 'utf8', timeout: 5000,
  })
  assert.equal(child.status, 1)
  assert.match(child.stderr, /Invalid LOGIN_CODE_PROTOCOL_FINGERPRINT/)
})

test('Yii accepts only decimal integers, recognized booleans and supported legacy storage modes', () => {
  for (const env of [
    { LOGIN_CODE_ACTIVE_WINDOW_SECONDS: '6e1' }, { LOGIN_CODE_ISSUE_WINDOW_SECONDS: '60.0' },
    { LOGIN_CODE_RECORD_TTL_SECONDS: '+300' }, { LOGIN_CODE_ISSUE_LIMIT: '0x05' },
    { LOGIN_CODE_LEGACY_DB_AVAILABLE: '' }, { LOGIN_CODE_LEGACY_DB_AVAILABLE: 'false' },
    { ...redisOnly, LOGIN_CODE_LEGACY_DB_AVAILABLE: 'disabled' },
  ]) assert.throws(() => codeSettings(env), /LOGIN_CODE/)
})

function context(env) {
  return {
    env, status(code) { this.code = code },
    redis: {
      ping: async () => 'PONG',
      time: async () => [String(Math.floor(Date.now() / 1000)), String(Date.now() % 1000 * 1000)],
      info: async section => section === 'memory'
        ? '# Memory\nused_memory:79\nmaxmemory:100\nmaxmemory_policy: NOEVICTION \n'
        : '# Stats\r\nevicted_keys:0\r\n',
    },
    db: { query: async () => [], one: async () => ({ ms: Date.now() }) },
  }
}

test('health uses the same normalized settings and clock checks as login-code issuance', async () => {
  const legacy = context({ LOGIN_CODE_READ_MODE: ' Database ', LOGIN_CODE_WRITE_MODE: 'DATABASE' })
  legacy.redis.time = () => { throw new Error('Unexpected Redis TIME') }
  assert.equal((await health(legacy)).checks.login_code, undefined)

  const ctx = context({ LOGIN_CODE_READ_MODE: ' REDIS-FIRST ', LOGIN_CODE_WRITE_MODE: ' Dual ', LOGIN_CODE_ISSUE_LIMIT: '09' })
  const check = (await health(ctx)).checks.login_code
  assert.equal(check.status, 'up')
  assert.equal(check.issue_limit, 9)
  assert.equal(check.protocol_fingerprint, codeSettings(ctx.env).fingerprint)
  ctx.db.one = async () => ({ ms: Date.now() - 5000 })
  assert.equal((await health(ctx)).checks.login_code.error, 'mysql_clock_skew')
  assert.equal(ctx.code, 503)
  ctx.redis.time = async () => ['1', '1000000']
  assert.equal((await loginCodeHealth(ctx)).error, 'dependency_unavailable')
})

test('health fails closed on invalid Redis memory data, threshold breaches or evictions', async () => {
  const ctx = context(redisOnly)
  for (const [used, policy, evicted, expected] of [
    ['01', 'noeviction', 0, 'redis_memory_configuration'],
    ['9223372036854775808', 'noeviction', 0, 'redis_memory_configuration'],
    [1, 'allkeys-lru', 0, 'redis_eviction_policy'],
    [80, 'noeviction', 0, 'redis_memory_threshold'],
    [79, 'noeviction', 1, 'redis_evictions_detected'],
  ]) {
    ctx.redis.info = async section => section === 'memory'
      ? 'used_memory:' + used + '\nmaxmemory:100\nmaxmemory_policy:' + policy
      : 'evicted_keys:' + evicted
    assert.equal((await loginCodeHealth(ctx)).error, expected)
  }
})
