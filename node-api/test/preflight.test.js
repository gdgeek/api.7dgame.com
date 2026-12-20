import { test } from 'node:test'
import assert from 'node:assert/strict'
import { preflight } from '../src/preflight.js'
import { error } from '../src/http.js'

test('preflight reports missing keys and dependencies without disclosing paths or credentials', async () => {
  const service = () => { throw new Error('secret from driver') }
  const result = await preflight({ env: { JWT_KEY:'/secret/missing', AUTH_PROVIDER:'identity' },
    redis:{ ping:service }, db:{ query:service }, error })
  assert.equal(result.ok, false)
  assert.deepEqual(result.failures, ['JWT_KEY_FILES','database','redis','IDENTITY_AUTH_BASE_URL'])
  assert.ok(!JSON.stringify(result).includes('secret'))
})
