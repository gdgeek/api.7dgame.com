import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAuthorizer, localWriteGrants } from '../src/identity/authorization.js'
import { managementRoutes } from '../src/management/dispatch.js'

function fixture(t) {
  const request = t.mock.fn()
  const authorize = createAuthorizer({ request, iamSecret: () => 'internal-test' })
  const ctx = {
    route:'v1/plugin-user/users', env:{ IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED:'1' },
    req:{ headers:{ authorization:'Bearer test' } }, user:{ id:42 }, can:async () => true,
  }
  return { ctx, request, check: () => authorize(ctx, 'user-management.list-users') }
}

test('the legacy IAM fallback applies only to a transport error with local permission', async t => {
  const { ctx, request, check } = fixture(t)
  request.mock.mockImplementation(async () => { throw new Error('offline') })
  assert.equal(await check(), true)
  ctx.can = async () => false
  assert.equal(await check(), false)
  ctx.can = async () => true
  ctx.env.IDENTITY_IAM_AUTHZ_FALLBACK_ENABLED = '0'
  assert.equal(await check(), false)
  ctx.env.IDENTITY_IAM_AUTHZ_FALLBACK_ENABLED = '1'
  for (const response of [{ status:503 }, { status:200, data:{} }, { status:200, data:{ data:{
    outcome:{ decision:'allow', responseSource:'identity' }, evidence:{ severity:'none' },
  } } }]) {
    request.mock.mockImplementation(async () => response)
    assert.equal(await check(), false)
  }
})

test('shared reads require two grants, shared writes recheck in the writer without an IAM fallback', async t => {
  const { ctx, request, check } = fixture(t)
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'access'
  ctx.can = async () => false
  assert.equal(await check(), false)
  assert.equal(request.mock.callCount(), 0)
  ctx.can = async () => true
  request.mock.mockImplementation(async () => { throw new Error('offline') })
  await assert.rejects(check(), /offline/)
  assert.equal(request.mock.calls[0].arguments[1], '/internal/shared-user/authorize')
  ctx.route = 'v1/plugin-user/change-role'
  const authorize = createAuthorizer({ request, iamSecret: () => 'internal-test' })
  assert.equal(await authorize(ctx, 'user-management.change-role'), true)
  assert.equal(request.mock.callCount(), 1)
})

test('managed handlers cannot run under a missing or different policy', () => {
  const local = () => assert.fail('Unexpected local call')
  assert.throws(() => managementRoutes({ 'v1/plugin-user/unknown':local }), /Missing management policy/)
  const route = 'v1/plugin-user/change-role'
  const actions = managementRoutes({ [route]:local })
  assert.throws(() => actions[route]({ route:'v1/plugin-user/users' }), /Mismatched management route/)
})

test('the write transaction rechecks only grants used by the resolved route policy', async t => {
  const { ctx, request } = fixture(t)
  ctx.route = 'v1/plugin-user/update-user'
  const permission = 'user-management.update-user'
  const authorize = createAuthorizer({ request, iamSecret:() => 'internal-test' })
  const required = () => localWriteGrants(ctx, ctx.route, permission)
  for (const source of ['identity','legacy','identity','legacy-fallback','identity','offline']) {
    request.mock.mockImplementation(async () => {
      if (source === 'offline') throw new Error('offline')
      return { status:200, data:{ data:{
        outcome:{ decision:'allow', responseSource:source }, evidence:{ severity:'none' },
        safety:{ permissionUnionApplied:false }
      } } }
    })
    assert.equal(await authorize(ctx, permission), true)
    assert.deepEqual(required(), source === 'identity' ? [] : [permission])
    assert.deepEqual(localWriteGrants(ctx, ctx.route, 'other'), ['other'])
  }
  ctx.env.IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED = '0'
  assert.deepEqual(required(), ['/' + ctx.route, permission])
  assert.equal(request.mock.callCount(), 6)
})
