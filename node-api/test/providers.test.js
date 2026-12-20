import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as httpServer } from 'node:http'
import { createServer as tcpServer } from 'node:net'
import { once } from 'node:events'
import { createTransport } from 'nodemailer'
import sdk from 'tencentcloud-sdk-nodejs-sts'
import { error } from '../src/http.js'
import { cloudRoutes } from '../src/assets/cloud.js'
import { wechatRoutes } from '../src/identity/wechat.js'
import { deliver, mailBody } from '../src/identity/mail.js'
import { providerAuth, proxyLifecycle } from '../src/identity/provider.js'
import { authorize } from '../src/access.js'

// External services are replaced before their first use. No environment or
// credentials are inherited by the handlers. Socket tests require loopback.
const loopback = { skip: process.env.XRUGC_PROVIDERS_LOOPBACK !== '1' }
async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return server.address().port
}

test('STS receives configured COS region, encoded bucket policy and restricted subtitle writes', async t => {
  const requests = []
  const response = {
    Credentials: { Token: 'fixture', TmpSecretId: 'test-id', TmpSecretKey: 'test-key' },
    ExpiredTime: 1800000000, Expiration: new Date(1800000000 * 1000).toISOString(), RequestId: 'request-fixture',
  }
  t.mock.method(sdk.sts.v20180813.Client.prototype, 'GetFederationToken', async function (input) {
    requests.push({ region: this.region, name: input.Name, policy: JSON.parse(decodeURIComponent(input.Policy)) })
    return { ...response, StartTime: 1799998200, Credentials: { ...response.Credentials, Extra: 'discard' } }
  })
  const ctx = {
    error, user: { id: 57, status: 10 }, db: { one: async () => ({ authorized: true }) },
    query: { region: 'unused', bucket: 'raw-100001' },
    env: {
      FILE_STORAGE_DRIVER: 'cos', ENABLE_DEV_SUBTITLE_RESOURCES: '1',
      SECRET_ID: 'test-only', SECRET_KEY: 'synthetic',
      COS_BUCKETS_PUBLIC_BUCKET: 'store-100001', COS_BUCKETS_PUBLIC_REGION: 'ap-nanjing',
      COS_BUCKETS_PRIVATE_BUCKET: 'raw-100001', COS_BUCKETS_PRIVATE_REGION: 'ap-shanghai'
    }
  }
  assert.deepEqual(await cloudRoutes['v1/tencent-cloud/token'](ctx), response)
  assert.equal(requests[0].region, 'ap-shanghai')
  assert.equal(requests[0].name, 'mrpp')
  assert.deepEqual(requests[0].policy.statement[1], {
    effect: 'deny', action: ['name/cos:*'], resource: ['qcs::cos:ap-shanghai:uid/100001:prefix//100001/raw/subtitles/*']
  })
  ctx.query.key = 'subtitles/57/' + 'a'.repeat(32) + '.json'
  assert.deepEqual(await cloudRoutes['v1/tencent-cloud/public-token'](ctx), response)
  assert.equal(requests[1].region, 'ap-nanjing')
  assert.equal(requests[1].policy.statement.length, 1)
  assert.deepEqual(requests[1].policy.statement[0].resource,
    ['qcs::cos:ap-nanjing:uid/100001:prefix//100001/store/' + ctx.query.key])
  ctx.query.key = ctx.query.key.replace('/57/', '/58/')
  await assert.rejects(cloudRoutes['v1/tencent-cloud/token'](ctx), { status: 403 })
  assert.equal(requests.length, 2)
})

test('WeChat QR and JS ticket use one cached access token without exposing it', async t => {
  const cache = new Map()
  const ctx = {
    error, query: {}, env: { ENABLE_WECHAT_LOGIN: '1', WECHAT_APP_ID: 'fixture', WECHAT_SECRET: 'fake', WECHAT_TOKEN: 'test' },
    db: {
      one: async (_, [key]) => cache.get(key),
      query: async (_, [name, token, updated_at, overdue_at]) => cache.set(name, { name, token, updated_at, overdue_at })
    }
  }
  const requests = []
  let qrResponse = { ticket: 'ticket+/=' }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { origin, pathname, searchParams } = new URL(url)
    requests.push({ origin, pathname, query: Object.fromEntries(searchParams), method: options.method,
      body: options.body && JSON.parse(options.body) })
    if (pathname === '/cgi-bin/token') return Response.json({ access_token: 'private-fixture', expires_in: 7200 })
    if (pathname === '/cgi-bin/ticket/getticket') return Response.json({ ticket: 'public-js-ticket', expires_in: 7200 })
    if (pathname === '/cgi-bin/qrcode/create') return Response.json(qrResponse)
    throw new Error('Unexpected provider URL')
  })
  const qr = await wechatRoutes['v1/wechat/qrcode'](ctx)
  assert.equal(qr.qrcode.url, 'https://mp.weixin.qq.com/cgi-bin/showqrcode?ticket=ticket%2B%2F%3D')
  assert.equal(qr.lifetime, 6 * 86400)
  assert.deepEqual(requests[0].query, { appid: 'fixture', secret: 'fake', grant_type: 'client_credential' })
  assert.equal(requests[1].method, 'POST')
  assert.deepEqual(requests[1].body, { expire_seconds: qr.lifetime, action_name: 'QR_STR_SCENE', action_info: { scene: { scene_str: qr.token } } })
  for (const name of ['jsapi_ticket', 'access_token']) {
    ctx.query = { name }
    const result = await wechatRoutes['v1/token/index'](ctx)
    assert.equal(result.token, 'public-js-ticket')
    assert.equal(result.appid, 'fixture')
    assert.ok(!JSON.stringify(result).includes('private-fixture'))
  }
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[2].query, { type: 'jsapi', access_token: 'private-fixture' })
  assert.ok(requests.every(r => r.origin === 'https://api.weixin.qq.com'))
  qrResponse = { errcode: 40001 }
  await assert.rejects(wechatRoutes['v1/wechat/qrcode'](ctx), { status: 503 })
})

test('Identity reports transport, malformed responses and rejection separately', loopback, async t => {
  let status = 401
  let raw = '{}'
  const port = await listen(t,httpServer((req,res)=>res.writeHead(status).end(raw)))
  const ctx = {error,env:{IDENTITY_AUTH_BASE_URL:'http://127.0.0.1:'+port},req:{headers:{}}}
  const login = () => providerAuth(ctx,'login',{})
  await assert.rejects(login(), {status:401, message:'Identity provider rejected the request.'})
  status=200
  raw='null'
  await assert.rejects(login(), {status:500, message:'Identity provider response is not valid JSON.'})
  raw='invalid'
  await assert.rejects(login(), {status:500, message:'Identity provider response is not valid JSON.'})
  // This listener never completes TLS. A connect deadline must expire
  // independently of the longer request deadline.
  const sockets = new Set()
  const stalled = await listen(t,tcpServer(socket=>sockets.add(socket)))
  t.after(()=>{for (const socket of sockets) socket.destroy()})
  Object.assign(ctx.env, { IDENTITY_AUTH_BASE_URL:'https://127.0.0.1:'+stalled,
    IDENTITY_AUTH_TIMEOUT_MS:'5000', IDENTITY_AUTH_CONNECT_TIMEOUT_MS:'50' })
  const start=performance.now()
  await assert.rejects(login(), {status:503,message:'Identity provider is unavailable.'})
  assert.ok(performance.now()-start < 3000)
})

test('Identity and IAM use separate headers, retain lifecycle queries and reject unsafe policy decisions', loopback, async t => {
  const requests = []
  let status = 200
  let payload = { token: { access_token: 'mock-user-token' } }
  const port = await listen(t, httpServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({ method: req.method, path: req.url, headers: req.headers, data: raw ? JSON.parse(raw) : null })
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
  }))
  const origin = 'http://127.0.0.1:' + port
  const localFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (input, options) => {
    if (new URL(input).origin !== origin || !['manual','error'].includes(options.redirect)) throw new Error('HTTP confined to test listener')
    return localFetch(input, options)
  })
  const ctx = {
    error, ip: '127.0.0.1', user: { id: 42, username: 'student' }, can: async () => true,
    route: 'v1/plugin-user/users', status: code => { ctx.statusCode = code },
    req: { method: 'POST', url: '/v1/wechat/register?lang=zh', headers: { 'user-agent': 'integration', authorization: 'Bearer fixture' } },
    body: { username: 'student' },
    env: {
      IDENTITY_AUTH_BASE_URL: origin, IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN: 'issue-only',
      IDENTITY_IAM_INTERNAL_API_TOKEN: 'iam-only', IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED: '1',
      IDENTITY_ACCOUNT_LIFECYCLE_PROVIDER: 'identity', IDENTITY_ACCOUNT_LIFECYCLE_ENABLED: '1',
      IDENTITY_ACCOUNT_REGISTER_ENABLED: '1', IDENTITY_AUTH_TIMEOUT_MS: '5000'
    }
  }
  assert.deepEqual(await providerAuth(ctx, 'login', ctx.body), payload.token)
  assert.equal(requests[0].path, '/v1/auth/login')
  assert.equal(requests[0].headers['x-identity-internal-token'], undefined)
  assert.equal(requests[0].headers.authorization, undefined)
  assert.equal(requests[0].headers['x-forwarded-for'], ctx.ip)
  assert.equal(requests[0].headers['user-agent'], 'integration')
  assert.deepEqual(requests[0].data, ctx.body)
  await providerAuth(ctx, 'issue-user-token', { user_id: 42 })
  assert.equal(requests[1].path, '/internal/auth/issue-user-token')
  assert.equal(requests[1].headers['x-identity-internal-token'], 'issue-only')
  payload = { success: true }
  status = 201
  assert.deepEqual(await proxyLifecycle(ctx, 'register', '/v1/wechat/register'), payload)
  assert.equal(ctx.statusCode, 201)
  assert.equal(requests[2].headers.authorization, 'Bearer fixture')
  assert.equal(requests[2].path, ctx.req.url)
  status = 200
  payload = { data: {
    outcome: { responseSource: 'identity', decision: 'allow', failClosed: false },
    safety: { permissionUnionApplied: false }, evidence: { severity: 'none' }
  } }
  const check = () => authorize(ctx, 'user-management.users')
  assert.equal(await check(), true)
  assert.equal(requests[3].path, '/internal/iam/authz/resolve')
  assert.equal(requests[3].headers['x-identity-internal-token'], 'iam-only')
  assert.equal(requests[3].headers.authorization, undefined)
  assert.deepEqual(requests[3].data.subject, { legacyUserId: 42, username: 'student' })
  assert.equal(requests[3].data.requestKey, 'plugin-user.users')
  payload.data.outcome.decision = 'deny'
  assert.equal(await check(), false)
  payload.data.outcome.decision = 'allow'
  payload.data.safety.permissionUnionApplied = true
  assert.equal(await check(), false)
  payload.data.safety.permissionUnionApplied = false
  payload.data.evidence.severity = 'p0'
  assert.equal(await check(), false)
  status = 403
  payload = { code: 'DEVICE_SN_REJECTED' }
  assert.equal(await providerAuth(ctx, 'refresh', {}), null)
})

test('mail templates apply locale fallback, escaping and placeholders in both bodies', () => {
  const i18n = {
    'en-US': { subject: 'Reset {appName}', securityItems: [] },
    'zh-CN': { title: '<验证> & "提示"', securityItems: [42, '', '{expiryMinutes} 分钟'] },
  }
  const fallback = mailBody('000103', { locale: 'fr-FR', i18n }, true)
  assert.equal(fallback.subject, 'Reset XR UGC平台')
  assert.match(fallback.html, /<html lang="en-US">/)
  assert.match(fallback.text, /Reset code: 000103/)
  assert.match(fallback.text, /Do not share this code with anyone\./)
  assert.match(fallback.html, /This code expires in 15 minutes\./)
  const custom = mailBody('004321', { locale: 'zh-CN', i18n }, false)
  assert.match(custom.text, /<验证> & "提示"/)
  assert.match(custom.html, /<html lang="zh-CN">/)
  assert.match(custom.html, /<h1>&lt;验证&gt; &amp; &quot;提示&quot;<\/h1>/)
  assert.deepEqual(custom.html.match(/<li>.*?<\/li>/g), ['<li>15 分钟</li>'])
  assert.match(custom.text, /Verification code: 004321/)
})

test('SMTP loopback captures accepted verification mail and rejects a failed recipient', loopback, async t => {
  const transcript = []
  let reject = false
  const port = await listen(t, tcpServer(socket => {
    socket.setEncoding('utf8')
    socket.write('220 localhost test\r\n')
    let buffer = ''
    let message = false
    socket.on('data', chunk => {
      buffer += chunk
      while (buffer.includes('\r\n')) {
        const end = buffer.indexOf('\r\n')
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        transcript.push(line)
        if (message) {
          if (line !== '.') continue
          message = false
          socket.write('250 queued locally\r\n')
        } else if (line === 'DATA') {
          message = true
          socket.write('354 start input\r\n')
        } else if (line === 'QUIT') socket.end('221 bye\r\n')
        else if (reject && line.startsWith('RCPT TO:')) socket.write('550 unknown recipient\r\n')
        else socket.write('250 localhost\r\n')
      }
    })
  }))
  const mailer = createTransport({
    host: '127.0.0.1', port, secure: false, ignoreTLS: true, name: 'localhost',
    connectionTimeout: 3000, socketTimeout: 5000, disableFileAccess: true, disableUrlAccess: true
  })
  t.after(() => mailer.close())
  const ctx = { mailer, env: { MAILER_USERNAME: 'fixture@example.invalid', MAILER_PASSWORD: 'test-only' } }
  const message = mailBody('042501', { locale: 'en-US' }, false)
  assert.equal(await deliver(ctx, 'student@example.invalid', message), true)
  assert.ok(transcript.includes('MAIL FROM:<fixture@example.invalid>'))
  assert.ok(transcript.includes('RCPT TO:<student@example.invalid>'))
  assert.ok(transcript.some(line => line.includes('042501')))
  reject = true
  assert.equal(await deliver(ctx, 'blocked@example.invalid', message), false)
  assert.equal(transcript.filter(line => line === 'DATA').length, 1)
})
