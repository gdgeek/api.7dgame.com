import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../src/app.js'
import { match, error } from '../src/http.js'
import { sharedWrite } from '../src/identity/provider.js'

const accountWrites = [
  'user/update', 'person/update', 'person/delete', 'plugin-campus/password',
  'plugin-user/create-user', 'plugin-user/batch-create-users', 'plugin-user/update-user',
  'plugin-user/delete-user', 'plugin-user/create-invitation', 'plugin-user/delete-invitation',
]
const accessWrites = [
  'plugin-user/change-role', 'person/auth', 'organization/create', 'organization/update',
  'organization/bind-user', 'organization/unbind-user',
]
const permissions = {
  'plugin-user/users': 'user-management.list-users',
  'plugin-user/create-user': 'user-management.create-user',
  'plugin-user/batch-create-users': 'user-management.create-user',
  'plugin-user/update-user': 'user-management.update-user',
  'plugin-user/delete-user': 'user-management.delete-user',
  'plugin-user/change-role': 'user-management.change-role',
  'plugin-user/invitations': 'user-management.manage-invitations',
  'plugin-user/create-invitation': 'user-management.manage-invitations',
  'plugin-user/delete-invitation': 'user-management.manage-invitations',
  'plugin-user/invitation-records': 'user-management.manage-invitations',
  'organization/list': 'organization.list',
  'organization/create': 'organization.create',
  'organization/update': 'organization.update',
  'organization/bind-user': 'organization.bind-user',
  'organization/unbind-user': 'organization.bind-user',
}

test('only the established write routes delegate in each migration phase, including aliases', () => {
  for (const [phase, expected] of [
    ['off', []], ['accounts', accountWrites], ['access', [...accountWrites, ...accessWrites]],
  ]) {
    const env = { IDENTITY_SHARED_WRITE_PHASE:phase }
    const delegated = Object.keys(routes).filter(route => sharedWrite({ route, env }))
    assert.deepEqual(delegated.sort(), expected.map(name => 'v1/' + name).sort())
    for (const [method, url] of [['POST', '/v1/organization'], ['PATCH', '/v1/organization/8']]) {
      assert.equal(sharedWrite({ ...match(method, url), env }), phase === 'access')
    }
  }
})

test('each managed endpoint requires its existing permission before any data access or delegation', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected upstream call'))
  for (const phase of ['off', 'accounts', 'access']) {
    const env = { IDENTITY_SHARED_WRITE_PHASE:phase, IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED:'1' }
    const cases = Object.entries(permissions).map(([name, permission]) => [name, permission, {}])
    cases.push(['plugin-user/users', 'user-management.view-user', { id:'42' }],
      ['plugin-user/users', 'user-management.list-users', { id:'0' }])
    for (const [name, permission, query] of cases) {
      const route = 'v1/' + name
      const asked = [], headers = {}
      const ctx = { route, env, query, body:{}, req:{ headers:{} },
        authorize:async key => { asked.push(key); return false },
        header: (key, value) => { headers[key] = value },
        status: value => { ctx.responseStatus = value }, error }
      const result = await routes[route](ctx)
      assert.deepEqual(asked, [permission], phase + ' ' + name)
      assert.deepEqual([ctx.responseStatus, result], [403, { code:2003, message:'没有权限执行此操作' }])
      assert.equal(headers['X-Identity-IAM-Role-Write'],
        name === 'plugin-user/change-role' && phase !== 'access' ? 'legacy-direct' : undefined)
    }
  }
})

test('a denied organization probe still returns its original evidence and no-cache headers', async () => {
  const route = 'v1/organization/list'
  const headers = {}
  const ctx = { route, env:{}, query:{}, authorize:async () => false, probeEvidence:'v1;binding=missing',
    status: status => assert.equal(status,403), header: (key,value) => { headers[key] = value } }
  assert.deepEqual(await routes[route](ctx), {
    code:2003, message:'没有权限执行此操作', iamAuthzProbeEvidence:ctx.probeEvidence,
  })
  assert.deepEqual(headers, { 'Cache-Control':'no-store, private', Pragma:'no-cache',
    'X-Identity-IAM-AuthZ-Probe-Evidence':ctx.probeEvidence })
})
