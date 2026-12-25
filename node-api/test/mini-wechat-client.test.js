import test from 'node:test'
import assert from 'node:assert/strict'
import { createMiniWechatClient } from '../src/identity/mini-wechat-client.js'

const config = { appId: 'fixture-app', secret: 'fixture-secret', version: 'release' }
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a4cAAAAASUVORK5CYII=', 'base64')
const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')
const qr = () => new Response(png, { headers: { 'content-type': 'image/png' } })
const token = (value = 'mock+token&', ttl = 7200) => Response.json({ access_token: value, expires_in: ttl })
const failed = { message: 'WeChat Mini Program service unavailable.' }

function fixture(respond, options = config) {
  const calls = []
  const client = createMiniWechatClient(options, async (url, init) => {
    const call = { url: new URL(url), ...init, body: init.body && JSON.parse(init.body) }
    calls.push(call)
    return respond(call, calls.length)
  })
  return { client, calls }
}

test('unlimited codes target the fixed confirmation page and the configured version', async () => {
  for (const version of ['release', 'trial', 'develop']) {
    const { client, calls } = fixture((_, n) => n === 1 ? token() : qr(), { ...config, version })
    const scene = 'A-b_'.repeat(8)
    assert.equal(await client.image(scene), 'data:image/png;base64,' + png.toString('base64'))
    assert.equal(calls.length, 2)
    for (const call of calls) {
      assert.equal(call.method, 'POST')
      assert.equal(call.headers['Content-Type'], 'application/json')
      assert.equal(call.redirect, 'error')
      assert.ok(call.signal instanceof AbortSignal)
    }
    assert.equal(calls[0].url.href, 'https://api.weixin.qq.com/cgi-bin/stable_token')
    assert.deepEqual(calls[0].body, {
      appid: config.appId, secret: config.secret, grant_type: 'client_credential', force_refresh: false,
    })
    assert.equal(calls[1].url.href, 'https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token=mock%2Btoken%26')
    assert.deepEqual(calls[1].body, {
      scene, env_version: version, page: 'pages/auth/site-confirm', check_path: version === 'release',
    })
  }
})

test('concurrent QR requests share token refresh, including late failures from a prior generation', async () => {
  const late = Promise.withResolvers()
  let refreshes = 0, images = 0
  const { client, calls } = fixture(async call => {
    if (call.url.pathname === '/cgi-bin/stable_token') {
      refreshes++
      return token('same-token')
    }
    const n = ++images
    if (n === 2) await late.promise
    if (n <= 2) return Response.json({ errcode: 42001 })
    late.resolve()
    return new Response(jpeg)
  })
  const expected = 'data:image/jpeg;base64,' + jpeg.toString('base64')
  assert.deepEqual(await Promise.all([client.image('first'), client.image('second')]), [expected, expected])
  assert.equal(await client.image('third'), expected)
  assert.equal(refreshes, 2)
  assert.equal(images, 5)
  assert.ok(calls.filter(call => call.body.appid).every(call => call.body.force_refresh === false))
})

test('cache obeys expires_in, stays per client and recovers from failed refresh', async t => {
  let time = Date.now()
  t.mock.method(Date, 'now', () => time)
  let count = 0
  function respond(call) {
    if (call.body.scene) return qr()
    if (++count === 1) throw new Error(config.secret)
    return token('mock', 120)
  }
  const { client } = fixture(respond)
  await assert.rejects(client.image('scene'), failed)
  await client.image('one')
  await client.image('two')
  assert.equal(count, 2)
  time += 120000
  await client.image('three')
  await fixture(respond, { ...config, secret: 'rotated' }).client.image('four')
  assert.equal(count, 4)
})

test('only invalid or expired access tokens trigger one retry, never a forced refresh', async () => {
  for (const [errcode, attempts] of [[40001, 2], [40014, 2], [42001, 2], [41030, 1], [45011, 1]]) {
    const { client, calls } = fixture(({ body }) => body.scene ? Response.json({ errcode, errmsg: config.secret }) : token())
    await assert.rejects(client.image('scene'), failed)
    assert.equal(calls.length, 2 * attempts)
    assert.ok(calls.filter(call => call.body.appid).every(call => call.body.force_refresh === false))
  }
})

test('code2Session sends only the supplied code and app credentials and projects only validated IDs', async () => {
  for (const identity of [{ openid: 'Open-Id_2' }, { openid: 'open', unionid: 'Union_Id-1' }]) {
    const { client, calls } = fixture(() => Response.json({
      errcode: 0, ...identity, session_key: 'private-session', extra: 'not for the caller',
    }))
    const code = 'dummy+code&secret=override'
    assert.deepEqual(await client.identity(code), identity)
    assert.equal(calls.length, 1)
    const [call] = calls
    assert.equal(call.url.origin + call.url.pathname, 'https://api.weixin.qq.com/sns/jscode2session')
    assert.equal(call.method, 'GET')
    assert.equal(call.body, undefined)
    assert.equal(call.redirect, 'error')
    assert.ok(call.signal instanceof AbortSignal)
    assert.deepEqual(Object.fromEntries(call.url.searchParams), {
      appid: config.appId, secret: config.secret, js_code: code, grant_type: 'authorization_code',
    })
  }
})

test('invalid, consumed and blocked codes fail without replay or leaking WeChat details', async () => {
  for (const errcode of [40029, 40163, 40226]) {
    const { client, calls } = fixture(() => Response.json({ openid: 'ignored', errcode, errmsg: config.secret }))
    await assert.rejects(client.identity('fixture-code'), {
      code: 'WECHAT_CODE_REJECTED', message: 'WeChat Mini Program code rejected.',
    })
    assert.equal(calls.length, 1)
  }
})

test('untrusted API errors, malformed responses, redirects and truncated images fail closed', async () => {
  for (const reply of [
    () => { throw new Error('private upstream URL ' + config.secret) },
    () => Response.redirect('https://example.invalid/'),
    () => new Response(config.secret, { status: 503 }),
    () => new Response('{' + config.secret),
    () => new Response('x'.repeat(16385)),
    () => Response.json({ openid: 'valid', errcode: -1, errmsg: config.secret }),
    () => Response.json({ openid: [] }),
    () => Response.json({ openid: 'trailing ' }),
    () => Response.json({ openid: 'open', unionid: '' }),
    () => Response.json({ openid: 'open', unionid: 'x'.repeat(129) }),
  ]) {
    await assert.rejects(fixture(reply).client.identity('code'), failed)
  }
  for (const reply of [
    () => new Response('<svg/>', { headers: { 'content-type': 'image/png' } }),
    () => new Response(png.subarray(0, -1)),
    () => new Response(jpeg.subarray(0, -1)),
    () => Response.json({ errcode: 0, errmsg: config.secret }),
    () => new Response(png, { headers: { 'content-length': '1048577' } }),
  ]) {
    await assert.rejects(fixture((_, n) => n === 1 ? token() : reply()).client.image('scene'), failed)
  }
  for (const reply of [() => token(''), () => token('access', 0), () => token('access', '120')]) {
    const { client, calls } = fixture(reply)
    await assert.rejects(client.image('scene'), failed)
    assert.equal(calls.length, 1)
  }
})

test('chunked responses are cancelled at the decoded byte limit', async () => {
  for (const action of ['image', 'identity']) {
    let cancelled = false
    const { client } = fixture((_, n) => {
      if (action === 'image' && n === 1) return token()
      return new Response(new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(16384)) },
        cancel() { cancelled = true },
      }))
    })
    await assert.rejects(client[action]('value'), failed)
    assert.equal(cancelled, true)
  }
})

test('invalid local inputs never start a fetch', async () => {
  for (const invalid of [{ version: 'debug' }, { secret: '' }, { appId: null }]) {
    assert.throws(() => fixture(() => {}, { ...config, ...invalid }), /configuration/)
  }
  const { client, calls } = fixture(() => {})
  for (const scene of ['', {}, 'x'.repeat(33), '%20', 'a b', '中文']) await assert.rejects(client.image(scene))
  for (const code of ['', ' ', [], null, 'code\n']) await assert.rejects(client.identity(code))
  assert.equal(calls.length, 0)
})
