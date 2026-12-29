import assert from 'node:assert/strict'
import test from 'node:test'
import { routes } from '../src/organizations.js'

function fixture({ user = true, organization = true, role = 'user', memberships = [], actor = 'admin', withdrawn, charset = 'utf8mb4' } = {}) {
  const trace = []
  const checks = []
  const db = {
    async transaction(work) {
      trace.push('begin')
      const response = await work({
        async one(sql, params) {
          trace.push(sql)
          if (sql.includes('information_schema.COLUMNS')) {
            assert.deepEqual(params, ['organization', 'title'])
            return { charset, capacity: 255 }
          }
          if (sql.includes('WHERE name=')) return null
          return organization ? { id:+params[0], title:'Before', name:'group' } : null
        },
        async query(sql, args) {
          if (sql.startsWith('SELECT id,status FROM user WHERE id IN')) {
            checks.push([sql, args])
            return args[0].filter(id => id === 2 || user).map(id => ({ id, status:10 }))
          }
          if (sql.includes('WITH RECURSIVE ancestors')) {
            checks.push([sql, args])
            return args[0].filter(name => name.startsWith('organization.') ||
              (name.startsWith('@restful/v1/organization/') && !name.endsWith('*')))
              .filter(name => name !== withdrawn).map(name => ({ name, item_name:name }))
          }
          if (sql.includes('FROM auth_assignment') && args[0] === '2') {
            checks.push([sql, args])
            return [{ name:actor, item_name:actor }]
          }
          trace.push(sql)
          if (sql.includes('FROM auth_assignment')) return [{ name:role, item_name:role }]
          if (sql.startsWith('SELECT organization_id')) return memberships.map(organization_id => ({ organization_id }))
          return { affectedRows:1, insertId:8 }
        },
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
      route, body, db, user:{ id:2, roles:['admin'] }, env:{}, authorize:async () => true, status:code => { status = code },
    })
    return { status, ...result }
  }
  return { trace, checks, run }
}

test('each local organization writer rechecks both grants before any change', async () => {
  for (const action of ['create', 'update', 'bind-user', 'unbind-user']) {
    const input = { id:3, name:'edited', title:'Title', user_id:1, organization_id:3 }
    const membership = action.endsWith('-user')
    const route = '@restful/v1/organization/' + action
    const grant = 'organization.' + (membership ? 'bind-user' : action)
    for (const withdrawn of [route, grant]) {
      const { trace, checks, run } = fixture({ withdrawn })
      assert.deepEqual(await run(action, input), { status:403, code:2003, message:'没有权限执行此操作' })
      assert.deepEqual(checks[0][1], [membership ? [1, 2] : [2]])
      assert.match(checks[0][0], membership ? /ORDER BY id FOR UPDATE$/ : /ORDER BY id FOR SHARE$/)
      assert.match(checks[2][0], /LOCK IN SHARE MODE$/)
      assert.ok(!trace.some(sql => /^(INSERT|DELETE|UPDATE)/.test(sql)))
    }
  }
})

test('membership uses the current actor rank even if their grants still apply', async () => {
  for (const action of ['bind-user', 'unbind-user']) {
    const { run, trace } = fixture({ actor:'manager', role:'admin' })
    const result = await run(action, { user_id:4, organization_id:3 })
    assert.equal(result.status, 403)
    assert.ok(!trace.some(sql => sql.includes('user_organization')))
  }
})

test('organization writers validate title storage on the locked connection', async () => {
  for (const action of ['create', 'update']) {
    const body = { id:3, name:'new', title:'校园𠮷' }
    const legacy = fixture({ charset:'utf8mb3' })
    const rejected = await legacy.run(action, body)
    assert.deepEqual(rejected, { status:422, code:4220, message:'参数校验失败',
      errors:{ title:['Title包含当前数据库不支持的字符。'] } })
    assert.ok(!legacy.trace.some(sql => /^(INSERT|UPDATE)/.test(sql)))
    const normal = fixture()
    assert.equal((await normal.run(action, body)).data.title, body.title)
    const broken = await normal.run(action, { ...body, title:'课程\ud800' })
    assert.deepEqual(broken.errors, { title:['Title必须是一条字符串。'] })
  }
  const missing = fixture({ organization:false, charset:'utf8mb3' })
  assert.equal((await missing.run('update', { id:3, title:'𠮷' })).status, 404)
  assert.ok(!missing.trace.some(sql => sql.includes('information_schema')))
})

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
  assert.match(trace[1], /FROM organization WHERE id=\? LOCK IN SHARE MODE$/)
  assert.match(trace[2], /FROM auth_assignment .*LOCK IN SHARE MODE$/)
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

test('membership writes protect the target before comparing locked memberships', async () => {
  const body = { user_id:4, organization_id:2, expected_organization_ids:[2] }
  for (const action of ['bind-user', 'unbind-user']) {
    const root = fixture({ role:'root' })
    assert.deepEqual(await root.run(action, body), { status:403, code:2003, message:'没有权限执行此操作' })
    assert.ok(!root.trace.some(q => q.includes('user_organization')))
    const stale = fixture({ memberships:[1, 2] })
    assert.deepEqual(await stale.run(action, body), { status:409, code:4090, message:'账号权限或组织已变更，请刷新后重试' })
    assert.ok(stale.trace.some(q => q.endsWith('ORDER BY organization_id FOR UPDATE')))
    assert.ok(!stale.trace.some(q => /^(INSERT|DELETE)/.test(q)))
    const fresh = fixture({ memberships:[2, 12] })
    assert.equal((await fresh.run(action, { ...body, expected_organization_ids:['12', 2, '2'] })).code, 0)
    assert.equal(fresh.trace.filter(q => /^(INSERT|DELETE)/.test(q)).length, 1)
  }
  const absent = fixture({ user:false })
  assert.equal((await absent.run('unbind-user', body)).code, 0)
  assert.ok(!absent.trace.some(q => q.includes('user_organization')))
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
