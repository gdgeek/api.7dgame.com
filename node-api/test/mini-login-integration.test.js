import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire, Module } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createServer } from 'node:http'
import { decodeJwt, SignJWT } from 'jose'
import { application } from '../src/app.js'
import { hashPassword, digest } from '../src/identity/common.js'
import { connect } from '../src/database.js'
import { databasePlan } from '../src/console/schema.js'

// No caller-supplied endpoints. Only disposable, local, loopback-published containers.
test('two API instances share one-shot mini logins with real Redis and MySQL', {
  skip: process.env.XRUGC_MINI_DOCKER_TEST !== '1', timeout: 240000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xrugc-mini-'))
  const containers = [], servers = [], services = []
  const env = {
    MYSQL_HOST: '127.0.0.1', MYSQL_DB: 'mini_fixture', MYSQL_USERNAME: 'fixture',
    MYSQL_PASSWORD: randomBytes(24).toString('hex'), MYSQL_SERVER_PUBLIC_KEY: join(directory, 'mysql.pem'),
    REDIS_HOST: '127.0.0.1', JWT_KEY: join(directory, 'sign.pem'),
    ENABLE_WECHAT_MINI_LOGIN: 'true', WECHAT_MINI_UNION_VERIFIED: 'true',
    WECHAT_MINI_APP_ID: 'wx0000000000000001', WECHAT_MINI_SECRET: 'fixture-only-secret',
  }
  const docker = (...args) => execFileSync('docker', args, {
    encoding:'utf8', timeout:30000, stdio:['ignore','pipe','pipe'],
    env:{ ...process.env, MYSQL_PASSWORD:env.MYSQL_PASSWORD, MYSQL_DATABASE:env.MYSQL_DB, MYSQL_USER:env.MYSQL_USERNAME },
  }).trim()
  t.after(async () => {
    try {
      for (const server of servers) {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
      await Promise.all(services.map(instance => instance.close()))
    } finally {
      try {
        if (containers.length) docker('stop', '--timeout', '3', ...containers)
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })
  const container = (port, ...args) => {
    const id = docker('run','-d','--pull=never','--rm','-p','127.0.0.1::'+port,...args)
    containers.push(id)
    return [id, docker('port',id,port+'/tcp').split(':').at(-1)]
  }
  const [mysql, port] = container(3306,'--cpus=1','--memory=512m','--tmpfs','/var/lib/mysql','-e','MYSQL_RANDOM_ROOT_PASSWORD=yes','-e','MYSQL_DATABASE',
    '-e','MYSQL_USER','-e','MYSQL_PASSWORD','mysql:8.4','--performance-schema=OFF','--innodb-buffer-pool-size=32M','--max-connections=20','--skip-log-bin')
  env.MYSQL_PORT = port
  for (let i=0; ;i++) {
    try {
      docker('exec', mysql, 'mysqladmin', '--protocol=tcp', 'ping')
      await writeFile(env.MYSQL_SERVER_PUBLIC_KEY, docker('exec',mysql,'cat','/var/lib/mysql/public_key.pem')+'\n')
      break
    } catch {
      if (i>=70) throw new Error('Fixture database did not start')
      await wait(800)
    }
  }
  env.REDIS_PORT = container(6379,'--memory=64m','redis:7.4-alpine')[1]
  const pair = generateKeyPairSync('ec', { namedCurve:'prime256v1' })
  await writeFile(env.JWT_KEY, pair.privateKey.export({ type:'sec1', format:'pem' }), { mode:0o600 })
  const a = connect(env)
  const b = connect(env)
  services.push(a,b)
  const { db, redis } = a
  for (const { ddl } of await databasePlan()) {
    for (const sql of ddl) if (/^CREATE TABLE `(user|wechat|wx)` /.test(sql)) await db.query(sql)
  }
  const direct = 'direct-fake-unionid-00000000'
  const legacy = 'legacy-fake-unionid-11111111'
  const official = 'wx0000000000000002'
  await db.query("INSERT INTO user(id,wx_openid) VALUES(42,NULL),(43,'old-wx'),(44,NULL)")
  await db.query("INSERT INTO wechat(user_id,openid,unionid) VALUES (42,'official',?),(NULL,'old-wx',?)",[direct,legacy])
  await db.query("INSERT INTO wx(user_id,wx_openid) VALUES(43,'old-wx')")
  const miniWechatClient = {
    image: async () => 'data:image/jpeg;base64,ZmFrZQ==',
    identity: async code => ({ openid:'unrelated-mini-openid', unionid:code }),
  }
  const create = async services => {
    const server = application({ ...services, env, miniWechatClient })
    servers.push(server)
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    return async (action,body = {}, expected = 200) => {
      const res = await fetch('http://127.0.0.1:' + server.address().port + '/v1/wechat/mini/' + action, {
        method:'POST', headers:{
          ...['inspect', 'confirm'].includes(action) ? {} : { origin: env.WECHAT_MINI_VERSION === 'trial' ? 'https://d.dev.xrugc.com' : 'https://bujiaban.com' },
          'content-type': 'application/json',
        }, body:JSON.stringify(body),
      })
      const data = await res.json()
      assert.equal(res.status, expected, action + ': ' + data.message)
      return data
    }
  }
  const b0 = await create(a)
  const b1 = await create(b)
  if (process.env.BUJIABAN_MP_BUILD) {
    for (const version of ['trial', 'release']) {
      env.WECHAT_MINI_VERSION = version
      await t.test('compiled AR mini program approves, cancels and falls back via the local API: ' + version,
        () => verifyBuiltPhone(process.env.BUJIABAN_MP_BUILD, b0, b1, direct, version))
    }
  }
  const initialSessions = await redis.llen('refresh_token')
  const begin = async () => {
    const {scene,browserKey,checkNumber} = await b0('start')
    const scans = await Promise.all([b1('inspect', { scene }), b0('inspect', { scene })])
    assert.deepEqual(scans.map(x => x.status).sort(), ['expired', 'scanned'])
    const review = scans.find(x => x.status === 'scanned')
    assert.equal(review.site, 'bujiaban.com')
    assert.equal(review.checkNumber, checkNumber)
    const browser = { scene, browserKey }
    const phone = { scene, checkNumber, phoneKey: review.phoneKey }
    assert.deepEqual(await b1('poll', browser), { status: 'scanned' })
    return { browser, phone }
  }
  const cancelled = await begin()
  assert.deepEqual(await b1('confirm', { ...cancelled.phone, approved: false }), { status: 'cancelled' })
  assert.deepEqual(await b0('poll', cancelled.browser), { status: 'cancelled' })
  assert.deepEqual(await b1('poll', cancelled.browser), { status: 'expired' })
  const { browser: session, phone } = await begin()
  const confirm = { ...phone, approved: true, code: direct }
  const confirmations = await Promise.all([b0('confirm',confirm),b1('confirm',confirm)])
  assert.deepEqual(confirmations.map(x=>x.status).sort(),['confirmed','expired'])
  const results = await Promise.all([b1('poll',session),b0('poll',session)])
  assert.deepEqual(results.map(x=>x.status).sort(),['confirmed','expired'])
  assert.equal(decodeJwt(results.find(x=>x.token).token.accessToken).uid,42)
  assert.equal(await redis.llen('refresh_token'), initialSessions + 1)
  assert.equal((await b1('poll',session)).status,'expired')

  const blocked = await begin()
  await b1('confirm',{ ...blocked.phone, approved: true, code: direct })
  await db.query('UPDATE user SET status=0 WHERE id=42')
  assert.equal((await b0('poll',blocked.browser)).status,'fallback')
  await db.query('UPDATE user SET status=10 WHERE id=42')
  const scan = async (code, expected) => {
    const login = await begin()
    assert.equal((await b1('confirm',{ ...login.phone, approved: true, code })).status,expected)
    const result = await b0('poll',login.browser)
    assert.equal(result.status,expected)
    return result.token
  }
  await scan(direct.toUpperCase(),'fallback')
  await scan(legacy,'fallback')
  env.WECHAT_MINI_LEGACY_OFFICIAL_APP_ID = official
  await scan(legacy,'fallback') // No OAuth table on a fresh platform install.
  await db.query('CREATE TABLE auth_identities(provider VARCHAR(64),provider_app_id VARCHAR(64),openid VARCHAR(64),unionid VARCHAR(64))')
  await db.query("INSERT INTO auth_identities VALUES('wechat_official_account',?,'old-wx',?)",[official,legacy])
  assert.equal(decodeJwt((await scan(legacy,'confirmed')).accessToken).uid,43)
  await db.query("INSERT INTO wx(user_id,wx_openid) VALUES(44,'old-wx')")
  await scan(legacy,'fallback')
  await db.query("INSERT INTO wx(user_id,wx_openid) VALUES(44,'official')")
  await scan(direct,'fallback')
  assert.equal(await redis.llen('refresh_token'), initialSessions + 2)
  assert.equal((await db.one('SELECT COUNT(*) n FROM user')).n,3)
  assert.equal((await db.one('SELECT COUNT(*) n FROM wechat WHERE user_id IS NULL')).n,1)

  await t.test('a separate trial grant requires an explicit phone action and the existing password', async () => {
    // The db pool above is pinned to the disposable fixture, never an environment database.
    const username = 'fixture44', password = randomBytes(20).toString('hex')
    const openid = 'explicit-mini-openid-111111'
    const newUnion = 'explicit-mini-union-22222'
    const identity = { openid, unionid: newUnion }
    miniWechatClient.identity = async () => identity
    await b0('bind-start', { username }, 403)
    env.WECHAT_MINI_VERSION = 'trial'
    await b0('bind-start', { username }, 403)
    env.MYSQL_DB = 'bujiaban_development'
    await b0('bind-start', { username }, 403)
    await db.query(await readFile(new URL('../db/optional-mini-dev-binding.sql', import.meta.url), 'utf8'))
    await db.query('CREATE TABLE auth_item(name varchar(64),type int)')
    await db.query('CREATE TABLE auth_assignment(user_id varchar(64),item_name varchar(64))')
    env.JWT_PUB_KEY = join(directory, 'public.pem')
    await writeFile(env.JWT_PUB_KEY, pair.publicKey.export({ type:'spki', format:'pem' }))
    await db.query('UPDATE user SET username=?,password_hash=? WHERE id=44',[username,await hashPassword(password)])
    const consent = async (overrides = {}) => {
      const { scene, browserKey, checkNumber } = await b0('bind-start', { username })
      const browser = { scene, browserKey }
      const review = await b1('inspect', { scene })
      assert.equal(review.purpose,'bind')
      assert.equal(review.accountHint,'f***4')
      const phone = { scene, phoneKey:review.phoneKey, checkNumber, approved:true, code:'fixture-code' }
      await b0('confirm', phone, 400)
      const approved = await b1('confirm', { ...phone, purpose:'bind' })
      assert.equal(approved.status,'binding')
      assert.match(approved.bindingCode,/^\d{6}$/)
      assert.notEqual(approved.bindingCode,checkNumber)
      assert.deepEqual(await b0('poll', browser),{ status:'binding' })
      return { ...browser, username, password, bindingCode:approved.bindingCode, approved:true, ...overrides }
    }
    const count = async () => (await db.one('SELECT COUNT(*) n FROM wechat_mini_dev_binding')).n
    const wrong = await consent({ password:'invalid' })
    await b0('bind-finish',wrong,400)
    assert.equal((await b0('bind-finish',{ ...wrong, password })).status,'expired')
    const switched = await consent({ register:true })
    await b1('bind-finish',switched,409)
    const declined = await consent({ approved:false })
    await b1('bind-finish',declined,409)
    const wrongCode = await consent()
    wrongCode.bindingCode = String((+wrongCode.bindingCode + 1)%1000000).padStart(6,'0')
    await b0('bind-finish',wrongCode,409)
    const abandoned = await consent()
    await b0('cancel',{ scene:abandoned.scene, browserKey:abandoned.browserKey })
    assert.equal((await b1('bind-finish',abandoned)).status,'expired')
    assert.equal(await count(),0)
    identity.unionid = direct
    await b0('bind-finish',await consent(),409)
    identity.unionid = newUnion
    const finish = await consent()
    const done = await Promise.all([b0('bind-finish',finish),b1('bind-finish',finish)])
    assert.deepEqual(done.map(x=>x.status).sort(),['confirmed','expired'])
    assert.equal(decodeJwt(done.find(x=>x.token).token.accessToken).uid,44)
    assert.equal(await count(),1)
    await b1('bind-finish', await consent(),409)
    assert.equal(await count(),1)
    const attempt = async () => {
      const {scene,browserKey,checkNumber} = await b1('start')
      const {phoneKey} = await b0('inspect',{scene})
      await b1('confirm',{scene,phoneKey,checkNumber,approved:true,code:'fixture-login'})
      return b0('poll',{scene,browserKey})
    }
    assert.equal(decodeJwt((await attempt()).token.accessToken).uid,44)
    identity.openid = 'different-mini-openid-99999'
    assert.equal((await attempt()).status,'fallback')
    identity.openid = openid
    await db.query('UPDATE user SET status=0 WHERE id=44')
    assert.equal((await attempt()).status,'fallback')
    assert.equal((await db.one('SELECT COUNT(*) n FROM wechat')).n,2)
  })

  await t.test('only the explicitly authorized registration reaches the Identity account writer', async () => {
    Object.assign(env, {
      AUTH_PROVIDER:'identity', IDENTITY_SHARED_WRITE_PHASE:'access',
      IDENTITY_IAM_INTERNAL_API_TOKEN:'fixture-accounts', IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN:'fixture-session',
      IDENTITY_ACCOUNT_INTERNAL_TOKEN:'fixture-legacy',
    })
    const username = 'fixtureNew', password = randomBytes(22).toString('hex')
    const identity = { openid:'fixture-new-identity-111111', unionid:'fixture-new-union-222222' }
    miniWechatClient.identity = async () => identity
    const requests = []
    // The actual native transaction is separately tested by identity-service.
    const authority = createServer(async (req,res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const input = JSON.parse(body)
      requests.push({ path:req.url, internal:req.headers['x-identity-internal-token'], input })
      const send = (status, payload) => res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(payload))
      if (req.url === '/internal/account/mini-dev-register') {
        if (requests.length === 1) return send(409,{ code:'CONFLICT' })
        await db.query('INSERT INTO user(id,username) VALUES(45,?)',[username])
        await db.query('INSERT INTO wechat_mini_dev_binding(user_id,subject_hash,union_hash) VALUES(45,?,?)',
          [input.subjectHash,input.unionHash])
      } else if (req.url !== '/internal/auth/issue-user-token') return send(404,{})
      const accessToken = await new SignJWT({ uid:45, session_version:0 }).setSubject('45')
        .setProtectedHeader({alg:'ES256'}).setIssuedAt().setExpirationTime('5m').sign(pair.privateKey)
      return send(200,{ success:true,uid:45,token:{ accessToken, refreshToken:'fixture-only',expires:'2030-01-01' } })
    })
    servers.push(authority)
    authority.listen(0,'127.0.0.1')
    await once(authority,'listening')
    env.IDENTITY_AUTH_BASE_URL = 'http://127.0.0.1:' + authority.address().port
    const setup = async () => {
      const { scene,browserKey,checkNumber } = await b0('bind-start',{ username,register:true })
      const review = await b1('inspect',{scene})
      assert.deepEqual([review.purpose,review.register,review.accountHint],['bind',true,'f***w'])
      const approve = {scene,phoneKey:review.phoneKey,checkNumber,code:'fixture-register',approved:true,purpose:'bind'}
      await b0('confirm', approve, 400)
      const { bindingCode } = await b1('confirm',{...approve,register:true})
      assert.match(bindingCode,/^\d{6}$/)
      assert.deepEqual(await b0('poll',{ scene,browserKey }),{ status:'binding' })
      return { scene,browserKey,username,password,bindingCode,approved:true,register:true }
    }
    await b0('bind-finish',{ ...await setup(), register:undefined },409)
    await b1('bind-finish',{ ...await setup(), username:'otherFixture' },409)
    assert.equal(requests.length,0)
    const conflict = await setup()
    await b0('bind-finish',conflict,409)
    assert.deepEqual(await b1('bind-finish',conflict),{ status:'expired' })
    assert.equal(requests.length,1)
    const success = await setup()
    const result = await b1('bind-finish',success)
    assert.equal(decodeJwt(result.token.accessToken).uid,45)
    assert.equal(requests.length,2)
    assert.deepEqual(requests[1],{ path:'/internal/account/mini-dev-register',internal:'fixture-accounts',
      input:{ username,password,subjectHash:digest(JSON.stringify([env.WECHAT_MINI_APP_ID,identity.openid])),
        unionHash:digest(identity.unionid.toLowerCase()) } })
    const {scene,browserKey,checkNumber} = await b0('start')
    const {phoneKey} = await b1('inspect',{scene})
    await b0('confirm',{scene,phoneKey,checkNumber,approved:true,code:'fixture-signin'})
    assert.equal(decodeJwt((await b1('poll',{scene,browserKey})).token.accessToken).uid,45)
    assert.equal(requests[2].path,'/internal/auth/issue-user-token')
    assert.equal(requests[2].internal,'fixture-session')
    assert.equal(requests[2].input.legacyUserId,45)
  })
})

// Optional sibling-project check. Replace only uni-app's platform bridge. All
// requests go to the two loopback listeners above, never to the production host.
async function verifyBuiltPhone(buildPath, browser, phone, direct, envVersion) {
  const build = resolve(buildPath)
  const require = createRequire(join(build, 'app.js'))
  const id = require('./project.config.json').appid
  const example = await readFile(new URL('../../.env.docker.example', import.meta.url), 'utf8')
  assert.equal(id, /^WECHAT_MINI_APP_ID=(wx[a-f0-9]{16})$/m.exec(example)?.[1])
  const { pages } = require('./app.json')
  assert.ok(pages.includes('pages/auth/confirm') && pages.includes('pages/auth/site-confirm'))
  const vendor = require.resolve('./common/vendor.js')
  const client = require.resolve('./api/site-login.js')
  const platform = new Module(vendor)
  platform.loaded = true
  const wx = { getAccountInfoSync: () => ({ miniProgram: { envVersion } }) }
  const siteOrigin = envVersion === 'trial' ? 'https://d.dev.xrugc.com' : 'https://bujiaban.com'
  platform.exports = { wx$1: wx }
  require.cache[vendor] = platform
  try {
    const site = require(client)
    for (const expected of ['cancelled', 'fallback', 'confirmed']) {
      let logins = 0
      wx.login = ({ success }) => {
        logins++
        success({ code: expected === 'confirmed' ? direct : 'unmatched-fixture-code' })
      }
      wx.request = ({ url, data, method, header, success, fail }) => {
        const target = new URL(url)
        assert.equal(target.origin, siteOrigin)
        const match = /^\/api\/v1\/wechat\/mini\/(inspect|confirm)$/.exec(target.pathname)
        assert.ok(match)
        assert.equal(method, 'POST')
        assert.equal(header.Authorization, undefined)
        assert.equal(data.browserKey, undefined)
        phone(match[1], data).then(body => success({ data: body, statusCode: 200 }), fail)
      }
      const { scene, browserKey, checkNumber } = await browser('start')
      const session = { scene, browserKey }
      const scanner = site.createSiteScanner(site.takeSiteLoginScene(scene))
      const review = await scanner.inspect(() => false)
      assert.equal(review.origin, siteOrigin)
      assert.equal(review.confirmationCode, checkNumber)
      assert.equal(logins, 0)
      assert.deepEqual(await browser('poll', session), { status: 'scanned' })
      const approved = expected !== 'cancelled'
      assert.equal(await review.decide(approved), expected)
      assert.equal(logins, approved ? 1 : 0)
      const result = await browser('poll', session)
      assert.equal(result.status, expected)
      if (expected === 'confirmed') assert.equal(decodeJwt(result.token.accessToken).uid, 42)
      else assert.equal(result.token, undefined)
      assert.deepEqual(await browser('poll', session), { status: 'expired' })
    }
  } finally {
    delete require.cache[client]
    delete require.cache[vendor]
  }
}
