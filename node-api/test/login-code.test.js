import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { claimCode, codeSettings } from '../src/identity/codes.js'
import { digest, now } from '../src/identity/common.js'
import { routes } from '../src/identity/index.js'
import { error } from '../src/http.js'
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

test('one shared QR claim covers every reader and writer mode without storing the raw code', async () => {
  const marks = new Set()
  const raw = 'fixture-login-code'
  const expires = { user_id: 14, expires_at: now() + 60 }
  const ctx = { env: {}, error, redis: {
    async eval(script, count, key, codeVersion, version) {
      assert.equal(key, 'auth:login-code:claimed:v1:' + digest(raw))
      assert.deepEqual([count,codeVersion,version], [3,'auth:login-code:version:v1:'+digest(raw),'auth:session-version:v1:14'])
      assert.match(script, /'EX', 300, 'NX'/)
      if (marks.has(key)) return null
      marks.add(key)
      return '0'
    },
  } }
  assert.equal(await claimCode(ctx, raw, expires), true)
  assert.equal(marks.size, 0)
  const calls = ['database/database','database/dual','redis-first/dual','redis-first/redis','redis/redis']
    .map((mode, index) => {
      const [read, write] = mode.split('/')
      const env = { IDENTITY_SHARED_WRITE_PHASE: index ? 'access' : 'accounts',
        LOGIN_CODE_READ_MODE: read, LOGIN_CODE_WRITE_MODE: write }
      return claimCode({ ...ctx, env }, raw, expires)
    })
  assert.equal((await Promise.all(calls)).filter(Boolean).length, 1)
  marks.clear()
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'accounts'
  assert.equal(await claimCode(ctx, raw, { expires_at: now() - 1 }), false)
  ctx.redis.eval = async () => { throw new Error('Redis unavailable') }
  await assert.rejects(claimCode(ctx, raw, expires), { status: 503 })
})

test('a rejected account cannot claim a QR code and uncertain Identity issuance cannot be replayed', async t => {
  let claimed = false
  let status = 0
  const ctx = {
    env: { IDENTITY_SHARED_WRITE_PHASE: 'access', AUTH_PROVIDER: 'identity', DEPLOYMENT_MODE: 'local',
      LEGACY_RATE_LIMIT_STORAGE: 'yii-request', IDENTITY_AUTH_BASE_URL: 'https://identity.example.test',
      IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN: 'fixture' },
    db: { one: async sql => sql.includes('user_linked') ? { user_id: 14, issued: now() } : { id: 14, status },
      query: async () => [] },
    redis: { eval: async script => {
      if (script.includes('EXISTS')) return Number(!claimed)
      if (claimed) return null
      claimed = true
      return '4'
    }, exists: async () => Number(claimed) },
    req: { headers: {} }, body: { refreshToken: 'web_fixture' }, query: { key: 'fixture' },
    user: { id: 14 }, can: async () => true, header() {}, error,
  }
  const issue = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Timeout') })
  const exchange = () => routes['v1/auth/refresh'](ctx)
  await assert.rejects(exchange(), { status: 401 })
  assert.equal(claimed, false)
  status = 10
  await assert.rejects(exchange(), { status: 503 })
  assert.equal(claimed, true)
  ctx.body.refreshToken = 'https://example.test/?web_fixture'
  await assert.rejects(exchange(), { status: 401 })
  assert.equal(issue.mock.callCount(), 1)
  assert.equal(JSON.parse(issue.mock.calls[0].arguments[1].body).sessionVersion, 4)
  assert.equal((await routes['v1/tools/user-linked-status'](ctx)).active, false)
})
