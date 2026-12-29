import assert from 'node:assert/strict'
import test from 'node:test'
import { routes } from '../src/organizations.js'

function fixture({ user = true, organization = true } = {}) {
  const trace = []
  const db = {
    async transaction(work) {
      trace.push('begin')
      const response = await work({
        async one(sql, params) {
          trace.push(sql)
          if (sql.includes('FROM user WHERE')) return user ? { id:params[0] } : null
          return organization ? { id:+params[0], title:'Before', name:'group' } : null
        },
        async query(sql) { trace.push(sql); return { affectedRows:1 } },
      })
      trace.push('commit')
      return response
    },
    async query(sql) { trace.push(sql); return { affectedRows:0 } },
  }
  async function run(action, body) {
    const route = 'v1/organization/' + action
    let status = 200
    const result = await routes[route]({
      route, body, db, env:{}, authorize:async () => true, status:code => { status = code },
    })
    return { status, ...result }
  }
  return { trace, run }
}

test('organization updates lock the target before applying the title', async () => {
  const { run, trace } = fixture()
  const result = await run('update', { id:'3', title:' After ' })
  assert.deepEqual(result, { status:200, code:0, message:'ok', data:{ id:3, title:'After', name:'group' } })
  assert.equal(trace[0], 'begin')
  assert.match(trace[1], /FROM organization WHERE id=\? FOR UPDATE$/)
  assert.match(trace[2], /^UPDATE organization SET /)
  assert.equal(trace[3], 'commit')
  const missing = fixture({ organization:false })
  assert.deepEqual(await missing.run('update', { id:1, title:'' }), { status:404, code:4004, message:'组织不存在' })
  assert.ok(!missing.trace.some(q => q.startsWith('UPDATE')))
})

test('binding holds the user and organization until the idempotent insert completes', async () => {
  const { run, trace } = fixture()
  const input = { user_id:4, organization_id:2 }
  assert.deepEqual(await run('bind-user', input), { status:200, code:0, message:'ok', data:input })
  assert.equal(trace[0], 'begin')
  assert.match(trace[1], /FROM user WHERE id=\? FOR UPDATE$/)
  assert.match(trace[2], /FROM organization WHERE id=\? LOCK IN SHARE MODE$/)
  assert.match(trace[3], /INSERT INTO user_organization .*ON DUPLICATE KEY UPDATE/)
  assert.equal(trace[4], 'commit')
  const absent = fixture({ user:false, organization:false })
  const denied = await absent.run('bind-user', input)
  assert.equal(denied.status, 422)
  assert.deepEqual(Object.keys(denied.errors), ['user_id','organization_id'])
  assert.ok(!absent.trace.some(q => q.startsWith('INSERT')))
})

test('unbind accepts an absent link and assigns validation errors to the supplied fields', async () => {
  const { run, trace } = fixture()
  const input = { user_id:'04', organization_id:'2' }
  assert.deepEqual(await run('unbind-user', input), {
    status:200, code:0, message:'ok', data:{ user_id:4, organization_id:2 },
  })
  for (const [user_id,organization_id,fields] of [
    ['x',2,['user_id']], [4,'x',['organization_id']], [0,0,['user_id','organization_id']],
  ]) {
    const result = await run('unbind-user', { user_id,organization_id })
    assert.equal(result.status,422)
    assert.deepEqual(Object.keys(result.errors),fields)
  }
  assert.equal(trace.filter(q => q.startsWith('DELETE')).length,1)
})

test('non-scalar organization and user IDs never reach a write', async () => {
  const { run, trace } = fixture()
  for (const id of [{}, [1], true]) {
    assert.equal((await run('update', { id, title:'Next' })).status, 400)
    assert.equal((await run('unbind-user', { user_id:7, organization_id:id })).status, 422)
    assert.equal((await run('bind-user', { user_id:id, organization_id:1 })).status, 422)
  }
  assert.ok(!trace.some(q => /^(UPDATE|INSERT|DELETE)/.test(q)))
})
