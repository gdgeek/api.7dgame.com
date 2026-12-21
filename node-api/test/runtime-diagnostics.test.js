import assert from 'node:assert/strict'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { health, routes } from '../src/platform.js'

test('health reports the actual service and retains revision, phase and dependency checks', async () => {
  const env = { GIT_COMMIT: 'a'.repeat(40), IDENTITY_SHARED_WRITE_PHASE: 'access', LOGIN_CODE_WRITE_MODE: 'database' }
  const result = await health({ env, db: { query: async () => [] }, redis: { ping: async () => 'PONG' } })
  assert.equal(result.status, 'healthy')
  assert.equal(result.runtime, 'nodejs')
  assert.equal(result.gitCommit, env.GIT_COMMIT)
  assert.equal(result.sharedWritePhase, 'access')
})

test('system diagnostics report real Node configuration and fail on missing tables', async () => {
  const tables = ['version','meta','verse','meta_code','verse_code','tags','property','verse_property','verse_tags']
  const ctx = { env: { API_LOG_DIRECTORY: tmpdir() }, db: {
    query: async () => tables.map(table => ({ table })), one: async () => ({ n: 0 }),
  } }
  const inspect = () => routes['v1/system/test'](ctx)
  const { status, checks } = await inspect()
  assert.equal(status, 'ok')
  assert.equal(checks.runtime.version, process.versions.node)
  assert.ok(checks.runtime.heapLimitBytes > 0)
  assert.ok(!('php_config' in checks) && !('models' in checks))
  tables.pop()
  assert.equal((await inspect()).status, 'error')
})
