import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { guard } from '../src/access.js'
import { match, readBody } from '../src/http.js'
import api from '../src/openapi.json' with { type: 'json' }

const prefix = '/v1/wechat/mini/'
const post = action => api.paths[prefix + action].post
const request = action => post(action).requestBody.content['application/json'].schema
const response = action => post(action).responses['200'].content['application/json'].schema

test('development binding endpoints accept unauthenticated POST and document only the development Origin', async () => {
  for (const action of ['bind-start', 'bind-finish']) {
    const path = prefix + action
    assert.equal(match('GET', path), undefined)
    const { route } = match('POST', path)
    assert.equal(route, path.slice(1))
    await guard({ route })
    const op = post(action)
    assert.deepEqual(op.security, [])
    const origin = op.parameters.find(p => p.in === 'header' && p.name === 'Origin')
    assert.equal(origin.required, true)
    assert.deepEqual(origin.schema.enum, ['https://d.dev.xrugc.com'])
  }
})

test('binding contract keeps the phone code separate from the browser status and requires explicit approval', () => {
  const start = request('bind-start')
  assert.deepEqual(start.required, ['username'])
  assert.equal(start.properties.username.maxLength, 255)
  const finish = request('bind-finish')
  assert.deepEqual(new Set(finish.required), new Set(['scene', 'browserKey', 'username', 'password', 'approved']))
  assert.deepEqual(finish.oneOf, [
    { required: ['bindingCode'], not: { required: ['linkOnMiss'] } },
    { required: ['linkOnMiss'], not: { required: ['bindingCode'] } },
  ])
  assert.equal(finish.properties.password.writeOnly, true)
  assert.equal(finish.properties.bindingCode.writeOnly, true)
  assert.deepEqual(finish.properties.approved.enum, [true])
  const state = (action, status) => response(action).oneOf.find(s => s.properties.status.enum.includes(status))
  const inspect = response('inspect').oneOf.find(s => s.required.includes('purpose'))
  assert.ok(inspect.required.includes('accountHint'))
  assert.deepEqual(request('confirm').properties.purpose.enum, ['bind'])
  assert.equal(state('confirm', 'binding').properties.bindingCode.pattern, '^[0-9]{6}$')
  assert.equal(state('poll', 'binding').properties.bindingCode, undefined)
  assert.deepEqual(state('bind-finish', 'confirmed'), state('poll', 'confirmed'))
  assert.ok(state('bind-finish', 'expired'))
  const errors = post('bind-finish').responses
  assert.deepEqual(errors[409].content['application/json'].schema.properties.error.properties.code.enum,['MINI_OWNER_MISMATCH'])
  assert.equal(errors[429].headers['Retry-After'].schema.minimum,1)
  assert.equal(errors[429].content['application/json'].schema.properties.error.properties.retry_after.minimum,1)
})

test('one-scan login has distinct desktop and phone consent and an unbound handoff', () => {
  for (const action of ['start', 'confirm', 'bind-finish']) assert.deepEqual(request(action).properties.linkOnMiss.enum, [true])
  for (const action of ['confirm', 'poll']) {
    const unbound = response(action).oneOf.find(branch => branch.properties.status.enum.includes('unbound'))
    assert.deepEqual(Object.keys(unbound.properties), action === 'poll' ? ['status','existingOnly'] : ['status'])
    if (action === 'poll') assert.deepEqual(unbound.properties.existingOnly.enum,[true])
  }
  const allowed = request('confirm').oneOf.find(branch => branch.required?.includes('linkOnMiss'))
  assert.deepEqual(allowed.required, ['code', 'linkOnMiss'])
  assert.deepEqual(allowed.properties.approved.enum, [true])
  assert.deepEqual(response('inspect').oneOf.find(branch => branch.properties.linkOnMiss).properties.linkOnMiss.enum, [true])
})

test('legacy dedicated registration is explicit on both browser requests, the inspected purpose and the phone approval', () => {
  for (const action of ['bind-start', 'bind-finish', 'confirm']) {
    const body = request(action)
    assert.deepEqual(body.properties.register.enum, [true])
    assert.equal(body.required.includes('register'), false)
  }
  const registration = response('inspect').oneOf.find(s => s.required.includes('register'))
  assert.ok(registration.required.includes('purpose') && registration.required.includes('accountHint'))
  assert.deepEqual(registration.properties.purpose.enum, ['bind'])
  assert.deepEqual(registration.properties.register.enum, [true])

  const branches = request('confirm').oneOf
  const approval = branches.find(s => s.required?.includes('register'))
  assert.ok(approval.required.includes('purpose') && approval.required.includes('code'))
  assert.deepEqual(approval.properties.approved.enum, [true])
  for (const schema of [...branches.filter(s => s !== approval), ...response('inspect').oneOf.filter(
    s => s !== registration && s.properties.status.enum.includes('scanned'))]) {
    assert.ok((schema.not.anyOf ?? [schema.not]).some(rule => rule.required.includes('register')))
  }
})

test('only bind-finish accepts up to 8192 JSON bytes, including streamed UTF-8 bodies', async () => {
  async function read(action, bytes, streamed, type = 'application/json') {
    const json = JSON.stringify({ password: '密'.repeat(640) })
    const data = Buffer.from(json + ' '.repeat(bytes - Buffer.byteLength(json)))
    assert.equal(data.length, bytes)
    const req = Readable.from([data.subarray(0, 1000), data.subarray(1000)])
    req.method = 'POST'
    req.headers = { 'content-type': type }
    if (!streamed) req.headers['content-length'] = String(bytes)
    const ctx = { req, route: match('POST', prefix + action).route, header(name, value) {
      if (name === 'Cache-Control') this.cache = value
    } }
    await readBody(ctx)
    assert.equal(ctx.cache, 'no-store, private')
    assert.equal(ctx.body.password.length, 640)
  }
  for (const streamed of [false, true]) {
    await read('bind-finish', 8192, streamed)
    await assert.rejects(read('bind-finish', 8193, streamed), { status: 413 })
    for (const action of ['start', 'bind-start', 'poll', 'cancel', 'inspect', 'confirm']) {
      await read(action, 2048, streamed)
      await assert.rejects(read(action, 2049, streamed), { status: 413 })
    }
  }
  await assert.rejects(read('bind-finish', 2048, false, 'text/plain'), { status: 415 })
})
