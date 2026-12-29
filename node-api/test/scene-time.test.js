import test from 'node:test'
import assert from 'node:assert/strict'
import { sceneFields } from '../src/scenes/fields.js'

function fixture(normalized, seconds = 0, warnings = []) {
  const calls = []
  const db = {
    one: async (sql, params) => {
      assert.match(sql, /CAST\(\? AS DATETIME\)/)
      calls.push(params[0])
      return { normalized, seconds }
    },
    query: async sql => {
      assert.equal(sql, 'SHOW WARNINGS')
      calls.push(sql)
      return warnings.map(Code => ({ Code }))
    }
  }
  const fields = (type, body, row = {}) => sceneFields({ db, body, user: { id: 5 }, req: { headers: {} } }, type, body, row)
  return { fields, calls }
}

test('server timestamps and ignored values stay out of the supplied time checks', async () => {
  const { fields, calls } = fixture(null)
  const body = { created_at: 'invalid', updated_at: 'invalid' }
  assert.deepEqual((await fields('meta', body)).errors, {})
  assert.deepEqual((await fields('verse', { ...body, name: 'new', updated_at: null })).errors, {})
  assert.deepEqual((await fields('meta', { ...body, created_at: 23 }, { id: 4 })).errors, {})
  assert.deepEqual(calls, [])
})

test('the connection determines TIMESTAMP bounds while DATETIME can hold later years', async () => {
  const value = '2038-01-19 11:14:07'
  const body = { created_at: value, updated_at: value }
  for (const seconds of [0, 1, 2147483647, 2147483648]) {
    const { fields } = fixture(value, seconds)
    const result = await fields('verse', body, { id: 1, name: 'scene' })
    const allowed = seconds > 0 && seconds <= 2147483647
    assert.equal(result.fields.created_at, allowed ? value : undefined)
    assert.equal(!!result.errors.created_at, !allowed)
    assert.equal(result.fields.updated_at, value)
  }
})

test('discard zero components, failed conversions and truncated dates, preserving accepted input formats', async () => {
  for (const [normalized, warnings, valid] of [
    [null, [], false], ['0000-00-00 00:00:00', [], false], ['2025-01-00 00:00:00', [], false],
    ['2025-01-01 00:00:00', [1292], false], ['2025-01-01 00:00:00', [4095], true]
  ]) {
    const value = valid ? '2025/01/01' : '2025-01-01suffix'
    const { fields } = fixture(normalized, 1, warnings)
    const result = await fields('verse', { name: 'test', updated_at: value })
    assert.equal(result.fields.updated_at, valid ? value : undefined)
    assert.equal(!!result.errors.updated_at, !valid)
  }
})
