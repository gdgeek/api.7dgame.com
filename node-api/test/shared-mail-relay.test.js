import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { application } from '../src/app.js'
import { error, match } from '../src/http.js'
import { routes } from '../src/identity/index.js'
import { mailBody } from '../src/identity/mail.js'

const route = 'v1/internal-identity/send-code-email'
const relay = routes[route]
const header = 'x-identity-internal-token'

// There is no socket, Redis client or database. The injected transport records
// only synthetic mail and reports acceptance without opening an SMTP connection.
function fixture() {
  const outbox = []
  return {
    error, outbox,
    env: {
      IDENTITY_SHARED_WRITE_PHASE: 'accounts', IDENTITY_SHARED_MAIL_RELAY_ENABLED: 'true',
      IDENTITY_ACCOUNT_INTERNAL_TOKEN: 'account-test', IDENTITY_INTERNAL_API_TOKEN: 'general-test',
      IDENTITY_IAM_INTERNAL_API_TOKEN: 'iam-test',
      MAILER_USERNAME: 'sender@example.invalid', MAILER_PASSWORD: 'fake',
    },
    req: { headers: { [header]: 'account-test', 'content-type': 'application/json; charset=utf-8' } },
    body: { type: 'email_verification_code', email: 'test+relay@example.invalid', code: '000123' },
    mailer: { async sendMail(mail) { outbox.push(mail); return { accepted: [mail.to] } } },
  }
}

test('the relay is POST-only and requires both a shared phase and the literal true switch', async () => {
  assert.equal(match('POST', '/' + route)?.route, route)
  for (const method of ['GET', 'HEAD', 'PATCH', 'PUT', 'DELETE']) assert.equal(match(method, '/' + route), undefined)
  const ctx = fixture()
  for (const flag of [undefined, '', '0', '1', 'false', 'yes', 'true ']) {
    ctx.env.IDENTITY_SHARED_MAIL_RELAY_ENABLED = flag
    await assert.rejects(relay(ctx), { status: 404 })
  }
  ctx.env.IDENTITY_SHARED_MAIL_RELAY_ENABLED = 'true'
  for (const phase of [undefined, 'off']) {
    ctx.env.IDENTITY_SHARED_WRITE_PHASE = phase
    await assert.rejects(relay(ctx), { status: 404 })
  }
  assert.equal(ctx.outbox.length, 0)
})

test('requires the internal header and never accepts a lower priority secret or bearer alone', async () => {
  const ctx = fixture()
  ctx.env.IDENTITY_SHARED_REVOKE_USE_IAM_TOKEN = 'true'
  ctx.req.headers.authorization = 'Bearer account-test'
  for (const token of [undefined, '', ['account-test'], 'account-test ', 'general-test', 'iam-test']) {
    ctx.req.headers[header] = token
    await assert.rejects(relay(ctx), { status: 403 })
  }
  delete ctx.env.IDENTITY_ACCOUNT_INTERNAL_TOKEN
  await assert.rejects(relay(ctx), { status: 403 })
  assert.equal(ctx.outbox.length, 0)
  ctx.req.headers[header] = 'general-test'
  assert.deepEqual(await relay(ctx), { success: true })
})

test('IAM-only deployments need explicit callback reuse and a separately enabled relay', async () => {
  const ctx = fixture()
  delete ctx.env.IDENTITY_ACCOUNT_INTERNAL_TOKEN
  delete ctx.env.IDENTITY_INTERNAL_API_TOKEN
  ctx.req.headers[header] = 'iam-test'
  await assert.rejects(relay(ctx), { status: 404 })
  ctx.env.IDENTITY_SHARED_REVOKE_USE_IAM_TOKEN = 'true'
  delete ctx.env.IDENTITY_SHARED_MAIL_RELAY_ENABLED
  await assert.rejects(relay(ctx), { status: 404 })
  ctx.env.IDENTITY_SHARED_MAIL_RELAY_ENABLED = 'true'
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'off'
  await assert.rejects(relay(ctx), { status: 404 })
  ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'access'
  ctx.req.headers[header] = 'wrong'
  await assert.rejects(relay(ctx), { status: 403 })
  assert.equal(ctx.outbox.length, 0)
  ctx.req.headers[header] = 'iam-test'
  assert.deepEqual(await relay(ctx), { success: true })
  assert.equal(ctx.outbox.length, 1)
})

test('rejects malformed types, addresses, codes and caller-controlled mail fields before delivery', async () => {
  const ctx = fixture()
  const body = ctx.body
  for (const fields of [
    { type: 'verification_code' }, { type: ['password_reset_code'] }, { type: null },
    { email: ['a@example.invalid'] }, { email: 'a@example.invalid,b@example.invalid' },
    { email: 'x\r\nBcc: y@example.invalid' }, { email: 'bad' }, { code: '12345' },
    { code: '1234567' }, { code: '123456\n' }, { code: 123456 }, { code: ['123456'] },
    { code: '１２３４５６' }, { locale: 'en-US\r\nextra' }, { locale: {} },
    { i18n: { 'en-US': { subject: 'override' } } }, { subject: 'override' },
    { text: 'override' }, { html: '<b>override</b>' }, { bcc: 'b@example.invalid' },
    { attachments: [] }, { from: 'b@example.invalid' },
  ]) {
    ctx.body = { ...body, ...fields }
    await assert.rejects(relay(ctx), { status: 400 })
  }
  for (const invalid of [null, [], {}, 'message']) {
    ctx.body = invalid
    await assert.rejects(relay(ctx), { status: 400 })
  }
  ctx.body = body
  ctx.req.headers['content-type'] = 'application/x-www-form-urlencoded'
  await assert.rejects(relay(ctx), { status: 400 })
  assert.equal(ctx.outbox.length, 0)
})

test('both templates deliver the supplied six digits once and return only an acknowledgement', async () => {
  for (const reset of [false, true]) {
    const ctx = fixture()
    if (reset) {
      ctx.env.IDENTITY_SHARED_WRITE_PHASE = 'access'
      ctx.body.type = 'password_reset_code'
      ctx.body.locale = 'en-US'
    }
    assert.deepEqual(await relay(ctx), { success: true })
    assert.deepEqual(ctx.outbox, [{
      from: { name: 'XR UGC平台 团队', address: ctx.env.MAILER_USERNAME },
      to: ctx.body.email, ...mailBody('000123', {}, reset),
    }])
    assert.match(ctx.outbox[0].text, /000123/)
    assert.match(ctx.outbox[0].html, /000123/)
  }
})

test('dispatches the Identity JSON callback without an end-user session or a listening socket', async () => {
  const { env, mailer, body, req: { headers }, outbox } = fixture()
  const server = application({ env, mailer })
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ ...body, locale: 'zh-CN' }))]), {
    method: 'POST', headers: { ...headers, host: 'api.internal' }, headersDistinct: { host: ['api.internal'] },
    url: '/' + route, socket: { remoteAddress: '127.0.0.1' },
  })
  const res = new ServerResponse(req)
  let reply = ''
  res.write = chunk => { reply += chunk }
  res.end = () => {}
  await server.listeners('request')[0](req, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(reply), { success: true })
  assert.equal(outbox.length, 1)
  assert.equal(outbox[0].to, body.email)
})

test('missing SMTP setup, rejection and transport failure return a generic 503 without retry', async () => {
  const ctx = fixture()
  let attempts = 0
  ctx.mailer.sendMail = async () => {
    if (++attempts === 1) return { accepted: [] }
    throw new Error('private transport error ' + ctx.body.code)
  }
  const unavailable = { status: 503, message: 'Code email delivery failed.' }
  await assert.rejects(relay(ctx), unavailable)
  await assert.rejects(relay(ctx), unavailable)
  delete ctx.env.MAILER_PASSWORD
  await assert.rejects(relay(ctx), unavailable)
  assert.equal(attempts, 2)
})
