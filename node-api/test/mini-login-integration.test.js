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
import { hashPassword, verifyPassword, digest } from '../src/identity/common.js'
import { connect } from '../src/database.js'
import { wechatRoutes } from '../src/identity/wechat.js'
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

  await t.test('one approved trial scan can link or explicitly register across both nodes', async t => {
    // This isolated Redis database has independent rate limits from the older two-code flow.
    await Promise.all([a.redis.select(1), b.redis.select(1)])
    const existing = { username:'fixtureExisting', password:'Correct!' + randomBytes(12).toString('hex') }
    const fresh = { username:'fixtureFresh', password:'Create!' + randomBytes(12).toString('hex') }
    await db.query('INSERT INTO user(id,username,password_hash) VALUES(46,?,?)',
      [existing.username,await hashPassword(existing.password)])
    await redis.set('auth:session-version:v1:46','7')
    const requests = []
    const login = '/v1/auth/login'
    const register = '/internal/account/mini-dev-register'
    const issue = '/internal/auth/issue-user-token'
    const authority = createServer(async (req,res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const input = JSON.parse(body)
      const internal = req.headers['x-identity-internal-token']
      requests.push({ path:req.url, input, internal })
      const send = (status, data) => res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(data))
      let uid
      if (req.url === login) {
        const row = await db.one('SELECT id,password_hash FROM user WHERE username=? AND status=10',[input.username])
        if (!row || !await verifyPassword(input.password, row.password_hash)) {
          return send(401,{ code:'INVALID_CREDENTIALS', message:'Username or password is invalid.' })
        }
        uid = row.id
      } else if (req.url === register && internal === env.IDENTITY_IAM_INTERNAL_API_TOKEN) {
        if (await db.one('SELECT id FROM user WHERE username=?',[input.username])) return send(409,{ code:'CONFLICT' })
        await db.transaction(async conn => {
          const created = await conn.query('INSERT INTO user(username,password_hash) VALUES(?,?)',
            [input.username,await hashPassword(input.password)])
          uid = created.insertId
          await conn.query('INSERT INTO wechat_mini_dev_binding(user_id,subject_hash,union_hash) VALUES(?,?,?)',
            [uid,input.subjectHash,input.unionHash])
        })
      } else if (req.url === '/v1/auth/logout') {
        return send(200,{ revoked:true })
      } else if (req.url === issue && internal === env.IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN) {
        uid = input.legacyUserId
      } else return send(404,{})
      const version = Number(await redis.get('auth:session-version:v1:' + uid) ?? 0)
      if (req.url === issue && input.sessionVersion !== version) return send(401,{ code:'SESSION_REVOKED' })
      const accessToken = await new SignJWT({ uid, roles:['user'], session_version:version, session_id:'sv1.' + version + '.fixture' })
        .setSubject(String(uid)).setProtectedHeader({alg:'ES256'}).setIssuedAt().setExpirationTime('5m').sign(pair.privateKey)
      const token = { accessToken, refreshToken:randomBytes(32).toString('hex'), expires:new Date(Date.now()+300000).toISOString() }
      if (req.url === register) return send(200,{ success:true, uid, token })
      // Native Identity POST login / issue-user-token has no top-level uid.
      return send(201,{ success:true, message:'login', token:{ ...token, token:accessToken, tokenType:'Bearer' } })
    })
    servers.push(authority)
    authority.listen(0,'127.0.0.1')
    await once(authority,'listening')
    env.IDENTITY_AUTH_BASE_URL = 'http://127.0.0.1:' + authority.address().port

    const identity = name => ({ openid:'mini-openid-fixture-' + name, unionid:'mini-union-fixture-' + name })
    let exchanges = 0
    miniWechatClient.identity = async code => {
      exchanges++
      return code === 'collision' ? { ...identity(code),unionid:direct } : identity(code)
    }
    const expired = { status:'expired' }, unbound = { status:'unbound' }
    const counts = async () => db.one('SELECT (SELECT COUNT(*) FROM user) users, (SELECT COUNT(*) FROM wechat_mini_dev_binding) grantsCount')
    const start = async (code, link = true) => {
      const opt = link ? { linkOnMiss:true } : {}
      const {scene,browserKey,checkNumber} = await b0('start', opt)
      const info = await b1('inspect',{scene})
      assert.equal(info.status,'scanned')
      assert.equal(info.linkOnMiss,opt.linkOnMiss)
      assert.equal(info.checkNumber,checkNumber)
      assert.equal(info.site,'d.dev.xrugc.com')
      return {
        browser:{ scene,browserKey },
        phone:{ scene,phoneKey:info.phoneKey,checkNumber,approved:true,code,...opt }
      }
    }
    const approve = async code => {
      const {browser,phone} = await start(code)
      assert.deepEqual(await b0('confirm',phone),unbound)
      assert.deepEqual(await b1('poll',browser),unbound)
      assert.deepEqual(await b0('poll',browser),unbound)
      assert.deepEqual(await b1('confirm',phone),expired)
      return { ...browser, approved:true, linkOnMiss:true }
    }
    const checkLogin = async (code, uid, version, optIn) => {
      const {browser,phone} = await start(code,optIn)
      assert.deepEqual(await b1('confirm',phone),{ status:'confirmed' })
      const result = await b0('poll',browser)
      assert.equal(result.status,'confirmed')
      assert.equal(decodeJwt(result.token.accessToken).uid,uid)
      assert.deepEqual(requests.at(-1),{ path:issue, internal:env.IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN,
        input:{ legacyUserId:uid, sessionVersion:version } })
      assert.deepEqual(await b1('poll',browser),expired)
    }

    await t.test('both sides opt in, and a cancellation or expiry cannot create any account',async () => {
      const before = await counts()
      const old = await start('old-client',false)
      assert.deepEqual(await b1('confirm',old.phone),{ status:'fallback' })
      assert.deepEqual(await b0('poll',old.browser),{ status:'fallback' })
      assert.deepEqual(await b1('bind-finish',{...old.browser,...fresh,approved:true,linkOnMiss:true,register:true}),expired)
      const legacy = await start('legacy-phone')
      assert.deepEqual(await b0('confirm',{...legacy.phone,linkOnMiss:undefined}),{ status:'fallback' })
      assert.deepEqual(await b1('poll',legacy.browser),{ status:'fallback' })
      const { browser,phone } = await start('cancelled')
      assert.deepEqual(await b1('confirm',{ ...phone,approved:false,code:undefined,linkOnMiss:undefined }),{ status:'cancelled' })
      assert.deepEqual(await b0('poll',browser),{ status:'cancelled' })
      const cancelled = await approve('cancel-after')
      await b1('cancel',{scene:cancelled.scene,browserKey:cancelled.browserKey})
      assert.deepEqual(await b0('bind-finish',{...cancelled,...fresh,register:true}),expired)
      const timeout = await approve('time-limit')
      const keys = await redis.keys('auth:wechat-mini:v1:*')
      assert.equal(keys.length,1)
      await redis.pexpire(keys[0],1)
      await wait(15)
      assert.deepEqual(await b1('bind-finish',{...timeout,...fresh,register:true}),expired)
      assert.deepEqual(await b0('poll',timeout),expired)
      assert.deepEqual(await counts(),before)
      assert.equal(requests.length,0)
    })

    await t.test('a wrong password never registers, and the same scan accepts a retry with the right password',async () => {
      const before = await counts(), scans = exchanges
      const grant = await approve('existing')
      const body = { ...grant,...existing }
      assert.deepEqual(await b1('bind-finish',{...body,browserKey:'other-browser'}),expired)
      await b1('bind-finish',{ ...body,linkOnMiss:undefined },400)
      await b1('bind-finish',{ ...body,approved:false },400)
      await b0('bind-finish',{ ...body,password:'invalid' },401)
      assert.deepEqual(await counts(),before)
      assert.deepEqual(requests.map(r=>r.path),[login])
      assert.deepEqual(await b1('poll',grant),unbound)
      const linked = await b1('bind-finish',body)
      assert.equal(linked.status,'confirmed')
      const claims = decodeJwt(linked.token.accessToken)
      assert.deepEqual([claims.uid,claims.session_version],[46,7])
      assert.equal(exchanges,scans+1)
      assert.deepEqual(requests.at(-1),{ path:login,input:existing,internal:undefined })
      assert.deepEqual(await b0('bind-finish',body),expired)
      assert.deepEqual(await counts(),{ users:before.users, grantsCount:before.grantsCount+1 })
      await checkLogin('existing',46,7,true)
    })

    await t.test('explicit registration retries a duplicate name and creates only one account from one scan',async () => {
      const before = await counts(), scans = exchanges
      const grant = await approve('registration')
      const body = { ...grant,...fresh,register:true }
      await b0('bind-finish',{...body,username:existing.username},409)
      assert.deepEqual(await counts(),before)
      assert.deepEqual(await b1('poll',grant),unbound)
      const results = await Promise.all([b0('bind-finish',body),b1('bind-finish',body)])
      assert.deepEqual(results.map(r=>r.status).sort(),['confirmed','expired'])
      assert.equal(decodeJwt(results.find(r=>r.token).token.accessToken).uid,47)
      assert.equal(exchanges,scans+1)
      assert.equal(requests.filter(r=>r.path===register).length,2)
      const id = identity('registration')
      assert.deepEqual(requests.at(-1),{ path:register,internal:env.IDENTITY_IAM_INTERNAL_API_TOKEN,
        input:{...fresh,subjectHash:digest(JSON.stringify([env.WECHAT_MINI_APP_ID,id.openid])),unionHash:digest(id.unionid.toLowerCase())} })
      assert.deepEqual(await counts(),{ users:before.users+1,grantsCount:before.grantsCount+1 })
      await checkLogin('registration',47,0,false)
      await checkLogin('registration',47,0,true)
    })

    if (process.env.BUJIABAN_MP_BUILD) {
      await t.test('compiled trial phone opts in only on approval and hands off unbound scans',
        () => verifyBuiltPhone(process.env.BUJIABAN_MP_BUILD, b0, b1, 'existing', 'trial', { linkOnMiss:true, uid:46 }))
    }

    await t.test('the five-attempt limit is shared by registration and binding across nodes',async () => {
      const before = await counts()
      const grant = await approve('rate-limited')
      const wrong = { ...grant,...existing,password:'invalid' }
      const duplicate = { ...grant,...fresh,register:true }
      for (let i=0;i<2;i++) {
        await b0('bind-finish',wrong,401)
        await b1('bind-finish',duplicate,409)
      }
      await b0('bind-finish',wrong,401)
      const sent = requests.length
      const limited = await b1('bind-finish',duplicate,429)
      assert.equal(limited.error.code,'RATE_LIMIT_EXCEEDED')
      assert.ok(limited.error.retry_after > 0 && limited.error.retry_after <= 180)
      assert.deepEqual(await b0('poll',grant),unbound)
      await b0('bind-finish',wrong,429)
      assert.equal(requests.length,sent)
      assert.deepEqual(await counts(),before)
    })

    await t.test('a busy password window leaves the approved scan intact without calling Identity',async () => {
      await Promise.all([a.redis.select(4), b.redis.select(4)])
      const grant = await approve('busy-window')
      const key = 'rate_limit:login:127.0.0.1'
      const now = Date.now()
      for (let i=0;i<5;i++) await redis.zadd(key,now-850000,String(i))
      const sent = requests.length
      const limited = await b1('bind-finish',{...grant,...existing},429)
      assert.ok(limited.error.retry_after > 0 && limited.error.retry_after <= 60)
      assert.equal(requests.length,sent)
      assert.equal(await redis.zcard(key),5)
      assert.deepEqual(await b0('poll',grant),unbound)
      await b0('cancel',grant)
      assert.deepEqual(await b1('poll',grant),expired)
    })

    await t.test('a conflicting older wx row requires both the exact official owner and their original password', async () => {
      // The same official OpenID is held by wechat user 42 and old wx user 44.
      // A fresh mini identity must never choose either account automatically.
      await Promise.all([a.redis.select(3), b.redis.select(3)])
      const owner = { ...existing, username:'fixtureOfficial' }
      const unrelated = { ...existing, username:'fixtureOtherUnbound' }
      await db.query('INSERT INTO user(id,username,password_hash) VALUES (51,?,?)',
        [unrelated.username, await hashPassword(unrelated.password)])
      await db.query('UPDATE user SET username=?,password_hash=? WHERE id=42',
        [owner.username, await hashPassword(owner.password)])
      const history = async () => Promise.all([db.query('SELECT * FROM wechat ORDER BY id'),db.query('SELECT * FROM wx ORDER BY id')])
      const before = await counts(), old = await history()
      const verifyOwner = async () => {
        const {browser,phone} = await start('collision')
        assert.deepEqual(await b0('confirm',phone),unbound)
        assert.deepEqual(await b1('poll',browser),{ ...unbound,existingOnly:true })
        assert.deepEqual(await b1('confirm',phone),expired)
        return { ...browser,approved:true,linkOnMiss:true }
      }
      const ordinary = await start('collision',false)
      assert.deepEqual(await b0('confirm',ordinary.phone),{status:'fallback'})
      assert.deepEqual(await b1('poll',ordinary.browser),{status:'fallback'})
      await db.query('INSERT INTO wechat_mini_dev_binding(user_id,subject_hash,union_hash) VALUES(42,?,?)',
        [digest('unrelated-subject'),digest('unrelated-union')])
      const unavailable = await start('collision')
      assert.deepEqual(await b0('confirm',unavailable.phone),{status:'fallback'})
      assert.deepEqual(await b1('poll',unavailable.browser),{status:'fallback'})
      await db.query('DELETE FROM wechat_mini_dev_binding WHERE user_id=42')
      const renamed = await verifyOwner()
      await db.query("UPDATE wechat SET openid='Official' WHERE openid='official'")
      const changedIdentity = await b0('bind-finish',{...renamed,...owner},409)
      assert.equal(changedIdentity.error,undefined)
      await b1('cancel',renamed)
      await db.query("UPDATE wechat SET openid='official' WHERE openid='Official'")
      const changed = await verifyOwner()
      await db.query("UPDATE wechat SET user_id=NULL WHERE openid='official'")
      await b1('bind-finish',{...changed,...owner},409)
      const sent = requests.length
      await b0('bind-finish',{...changed,...fresh,register:true},409)
      assert.equal(requests.length,sent)
      await b1('cancel',changed)
      await db.query("UPDATE wechat SET user_id=42 WHERE openid='official'")
      const scanCount = exchanges
      const grant = await verifyOwner()
      const count = requests.length
      await b1('bind-finish',{...grant,...fresh,register:true},409)
      assert.equal(requests.length,count)
      const key = 'rate_limit:login:127.0.0.1'
      await redis.zadd(key,Date.now(),'prior-attempt')
      const mismatch = await b0('bind-finish',{...grant,...unrelated},409)
      assert.deepEqual(mismatch.error,{code:'MINI_OWNER_MISMATCH'})
      assert.ok(!JSON.stringify(mismatch).includes(owner.username))
      assert.deepEqual(await redis.zrange(key,0,-1),['prior-attempt'])
      assert.equal(requests.at(-1).path,'/v1/auth/logout')
      await b1('bind-finish',{...grant,...owner,password:'wrong'},401)
      assert.equal(await redis.zcard(key),2)
      assert.deepEqual(await counts(),before)
      assert.deepEqual(await b0('poll',grant),{...unbound,existingOnly:true})
      const result = await b1('bind-finish',{...grant,...owner,username:owner.username.toLowerCase()})
      assert.equal(await redis.zcard(key),2)
      assert.equal(decodeJwt(result.token.accessToken).uid,42)
      assert.equal(exchanges,scanCount+1)
      assert.deepEqual(await b0('bind-finish',{...grant,...owner}),expired)
      assert.deepEqual(await counts(),{...before,grantsCount:before.grantsCount+1})
      await checkLogin('collision',42,0,true)
      assert.deepEqual(await history(),old)
      const inFlight = await start('collision')
      assert.deepEqual(await b0('confirm',inFlight.phone),{status:'confirmed'})
      await db.query("UPDATE wechat SET user_id=44 WHERE openid='official'")
      assert.deepEqual(await b1('poll',inFlight.browser),{status:'fallback'})
      await db.query("UPDATE wechat SET user_id=42 WHERE openid='official'")
    })

    await t.test('isolated legacy scan history on the development site', async t => {
      await Promise.all([a.redis.select(2), b.redis.select(2)])
      const owner = { ...existing, username:'fixtureOrphan' }
      const oldClient = { ...existing, username:'fixtureDedicated' }
      const signup = { ...fresh, username:'fixtureOrphanNew' }
      const hash = await hashPassword(existing.password)
      await db.query('INSERT INTO user(id,username,password_hash) VALUES (48,?,?),(49,?,?)',
        [owner.username,hash,oldClient.username,hash])
      await db.query("INSERT INTO user(id,status,wx_openid) VALUES(50,0,'disabled-owner')")
      const historical = async (code, openid = 'official-' + code, unionid = identity(code).unionid, uid = null) => {
        await db.query('INSERT INTO wechat(openid,unionid,user_id) VALUES(?,?,?)',[openid,unionid,uid])
      }
      const publicRows = async () => Promise.all([
        db.query('SELECT * FROM wechat ORDER BY id'),
        db.query('SELECT * FROM wx ORDER BY id'),
        db.query('SELECT id,wx_openid FROM user WHERE wx_openid IS NOT NULL ORDER BY id'),
        db.query('SELECT * FROM auth_identities ORDER BY openid,unionid'),
      ])
      const denied = async (code, optIn = true) => {
        const { browser,phone } = await start(code,optIn)
        const sent = requests.length
        assert.deepEqual(await b0('confirm',phone),{ status:'fallback' },code)
        assert.deepEqual(await b1('poll',browser),{ status:'fallback' },code)
        assert.equal(requests.length,sent)
      }

      await t.test('a trial scan signs in the unique official account without a password or a new grant', async () => {
        const code = 'OfficialOnly'
        await db.query("INSERT INTO user(id,username,status) VALUES(52,'fixtureOfficialOnly',10)")
        await historical(code,'unique-official',identity(code).unionid,52)
        const before = await counts(), history = await publicRows(), sent = requests.length
        assert.equal(await db.one('SELECT user_id FROM wechat_mini_dev_binding WHERE user_id=52'),null)
        await checkLogin(code,52,0,true)
        assert.deepEqual(requests.slice(sent).map(r => r.path),[issue])
        assert.deepEqual(await counts(),before)
        assert.deepEqual(await publicRows(),history)
      })

      await t.test('an exact scan alone cannot sign in, but password binding survives both nodes',async () => {
        const code = 'OrphanLink'
        await historical(code)
        const before = await counts(), history = await publicRows()
        await denied(code,false)
        const grant = await approve(code)
        assert.deepEqual(await counts(),before)
        const result = await b1('bind-finish',{ ...grant,...owner })
        assert.equal(decodeJwt(result.token.accessToken).uid,48)
        assert.deepEqual(requests.at(-1),{path:login,input:owner,internal:undefined})
        assert.deepEqual(await counts(),{...before,grantsCount:before.grantsCount+1})
        await checkLogin(code,48,0,true)
        await checkLogin(code,48,0,false)
        assert.deepEqual(await publicRows(),history)
        const { browser,phone } = await start(code)
        assert.deepEqual(await b1('confirm',phone),{ status:'confirmed' })
        await db.query('UPDATE user SET status=0 WHERE id=48')
        assert.deepEqual(await b0('poll',browser),{ status:'fallback' })
        await denied(code)
      })

      await t.test('only a verified unowned row adds the case-sensitive digest to registration',async () => {
        const code = 'OrphanRegister', id = identity(code)
        await historical(code)
        const before = await counts(), history = await publicRows()
        const grant = await approve(code)
        const result = await b0('bind-finish',{...grant,...signup,register:true})
        const uid = decodeJwt(result.token.accessToken).uid
        assert.equal(uid,(await db.one('SELECT id FROM user WHERE username=?',[signup.username])).id)
        assert.deepEqual(requests.at(-1),{ path:register,internal:env.IDENTITY_IAM_INTERNAL_API_TOKEN,
          input:{...signup,subjectHash:digest(JSON.stringify([env.WECHAT_MINI_APP_ID,id.openid])),
            unionHash:digest(id.unionid.toLowerCase()),unionExactHash:digest(id.unionid)} })
        assert.deepEqual(await counts(),{users:before.users+1,grantsCount:before.grantsCount+1})
        await checkLogin(code,uid,0,true)
        assert.deepEqual(await publicRows(),history)
        // A late public-account claim also invalidates a previously issued grant.
        await db.query('UPDATE wechat SET user_id=50 WHERE unionid=?',[id.unionid])
        await denied(code)
      })

      await t.test('ownership added after phone approval blocks linking and registration',async () => {
        const before = await counts()
        await historical('LateWxOwner')
        const grant = await approve('LateWxOwner')
        await db.query("INSERT INTO wx(user_id,wx_openid) VALUES(50,'official-LateWxOwner')")
        const linked = await publicRows()
        await b1('bind-finish',{ ...grant,...oldClient },409)
        assert.deepEqual(await publicRows(),linked)
        await historical('LateOAuth')
        const next = await approve('LateOAuth')
        await db.query("INSERT INTO auth_identities VALUES('wechat_official_account',?,'other-identity',?)",
          [official,identity('LateOAuth').unionid])
        const sent = requests.length, registered = await publicRows()
        await b0('bind-finish',{...next,...fresh,username:'fixtureLate',register:true},409)
        assert.equal(requests.length,sent)
        assert.deepEqual(await publicRows(),registered)
        assert.deepEqual(await counts(),before)
      })

      await t.test('ambiguous, malformed or previously owned legacy scans cannot enter account choice',async () => {
        await historical('WrongCase','case-official',identity('WrongCase').unionid.toLowerCase())
        await historical('BlankOpen','')
        await historical('SpaceOpen','invalid openid')
        await historical('Disabled','disabled-public',identity('Disabled').unionid,50)
        await historical('UserOwner','disabled-owner')
        await historical('OAuthOpen')
        await db.query("INSERT INTO auth_identities VALUES('wechat_official_account',?,'official-OAuthOpen',NULL)",[official])
        const before = await counts(), history = await publicRows()
        for (const code of ['WrongCase','BlankOpen','SpaceOpen','Disabled','UserOwner','OAuthOpen','LateWxOwner','LateOAuth']) {
          await denied(code)
        }
        assert.deepEqual(await counts(),before)
        assert.deepEqual(await publicRows(),history)
      })

      await t.test('dedicated two-code linking still works without the optional OAuth table',async () => {
        const code = 'OldDedicated'
        await historical(code)
        const history = await publicRows()
        await db.query('RENAME TABLE auth_identities TO optional_oauth_fixture')
        try {
          const {scene,browserKey,checkNumber} = await b0('bind-start',{ username:oldClient.username })
          const review = await b1('inspect',{scene})
          assert.equal(review.purpose,'bind')
          assert.equal(review.linkOnMiss,undefined)
          const receipt = await b0('confirm',{scene,checkNumber,phoneKey:review.phoneKey,approved:true,code,purpose:'bind'})
          assert.equal(receipt.status,'binding')
          assert.match(receipt.bindingCode,/^\d{6}$/)
          const result = await b1('bind-finish',{...oldClient,scene,browserKey,approved:true,bindingCode:receipt.bindingCode})
          assert.equal(decodeJwt(result.token.accessToken).uid,49)
          await checkLogin(code,49,0,true)
        } finally {
          await db.query('RENAME TABLE optional_oauth_fixture TO auth_identities')
        }
        assert.deepEqual(await publicRows(),history)
      })

      await t.test('only a password-verified legacy owner with matching wx and user records may choose their older account', async t => {
        await Promise.all([a.redis.select(5), b.redis.select(5)])
        t.after(() => Promise.all([a.redis.select(2), b.redis.select(2)]))
        const code = 'LegacyDualOwner', openid = 'fixture-legacy-official-openid'
        const fixture = async (name, open = null) => {
          const credentials = { username:'fixtureDual' + name, password:'Fixture!' + randomBytes(16).toString('hex') }
          const result = await db.query('INSERT INTO user(username,password_hash,wx_openid,status) VALUES(?,?,?,10)',
            [credentials.username,await hashPassword(credentials.password),open])
          return { uid:result.insertId, credentials }
        }
        const primary = await fixture('Primary')
        const legacy = await fixture('Legacy',openid)
        const other = await fixture('Unrelated')
        await historical(code,openid,identity(code).unionid,primary.uid)
        const events = await db.query('INSERT INTO wx(wx_openid,user_id) VALUES (?,?),(?,?),(?,?),(?,?)',
          [openid,legacy.uid,openid,legacy.uid,openid,legacy.uid,openid,legacy.uid])
        // Scanning before signing in also leaves a separate, unowned event.
        await db.query('INSERT INTO wx(wx_openid,user_id) VALUES (?,NULL)',[openid])
        const version = 6
        await redis.set('auth:session-version:v1:' + legacy.uid,String(version))
        const original = await publicRows(), before = await counts()
        const fallback = { status:'fallback' }
        const restricted = { ...unbound,existingOnly:true }
        const review = async () => {
          const sent = requests.length
          const {browser,phone} = await start(code)
          assert.deepEqual(await b0('poll',browser),{status:'scanned'})
          assert.deepEqual(await b1('confirm',phone),unbound)
          assert.deepEqual(await b0('poll',browser),restricted)
          assert.equal(requests.length,sent)
          return { ...browser,approved:true,linkOnMiss:true }
        }
        const legacyOpen = value => db.query('UPDATE user SET wx_openid=? WHERE id=?',[value,legacy.uid])
        const eventOwner = uid => db.query('UPDATE wx SET user_id=? WHERE id=?',[uid,events.insertId])
        const noApproval = await start(code,false)
        assert.deepEqual(await b1('confirm',noApproval.phone),fallback)
        assert.deepEqual(await b0('poll',noApproval.browser),fallback)

        // Keep one conflicting source in place. Neither a partial match nor
        // collation equality is enough to claim the older account.
        const refuseLegacy = async () => {
          const {browser,phone} = await start(code)
          const result = await b1('confirm',phone)
          const state = await b0('poll',browser)
          if (result.status === 'unbound') {
            assert.deepEqual(state,restricted)
            await b1('bind-finish',{...browser,approved:true,linkOnMiss:true,...legacy.credentials},409)
            await b0('cancel',browser)
          } else {
            assert.deepEqual(result,fallback)
            assert.deepEqual(state,fallback)
          }
          assert.deepEqual(await counts(),before)
        }
        await legacyOpen(null)
        await refuseLegacy()
        await legacyOpen(openid.toUpperCase())
        await refuseLegacy()
        await legacyOpen(openid)
        await db.query('UPDATE wx SET wx_openid=NULL WHERE user_id=?',[legacy.uid])
        await refuseLegacy()
        await db.query('UPDATE wx SET wx_openid=? WHERE user_id=?',[openid,legacy.uid])
        await eventOwner(other.uid)
        await refuseLegacy()
        await eventOwner(legacy.uid)
        await db.query('UPDATE user SET wx_openid=? WHERE id=?',[openid,other.uid])
        await refuseLegacy()
        await db.query('UPDATE user SET wx_openid=NULL WHERE id=?',[other.uid])
        const otherOpen = await db.query('INSERT INTO wx(wx_openid,user_id) VALUES (?,?)',
          ['another-owned-openid',legacy.uid])
        await refuseLegacy()
        await db.query('DELETE FROM wx WHERE id=?',[otherOpen.insertId])
        const alternate = await db.query('INSERT INTO wechat(openid,unionid,user_id) VALUES(?,?,?)',
          ['fixture-other-official',identity('LegacyOtherOfficial').unionid,legacy.uid])
        await refuseLegacy()
        await db.query('DELETE FROM wechat WHERE id=?',[alternate.insertId])

        // A scan cannot gain the right to link after its evidence changes.
        const changed = await review()
        await eventOwner(other.uid)
        await b0('bind-finish',{...changed,...legacy.credentials},409)
        await b1('cancel',changed)
        await eventOwner(legacy.uid)
        assert.deepEqual(await publicRows(),original)
        assert.deepEqual(await counts(),before)

        const scanned = exchanges, grant = await review()
        const sent = requests.length
        await b1('bind-finish',{...grant,...fresh,username:'fixtureDualSignup',register:true},409)
        assert.equal(requests.length,sent)
        await b0('bind-finish',{...grant,...other.credentials},409)
        assert.equal(requests.at(-1).path,'/v1/auth/logout')
        await b1('bind-finish',{...grant,...legacy.credentials,password:'wrong'},401)
        assert.deepEqual(await b0('poll',grant),restricted)
        assert.deepEqual(await counts(),before)
        const result = await b1('bind-finish',{...grant,...legacy.credentials})
        assert.equal(result.status,'confirmed')
        assert.equal(decodeJwt(result.token.accessToken).uid,legacy.uid)
        assert.equal(exchanges,scanned+1)
        assert.deepEqual(await b0('bind-finish',{...grant,...legacy.credentials}),expired)
        const linked = { ...before,grantsCount:before.grantsCount+1 }
        assert.deepEqual(await counts(),linked)
        assert.deepEqual(await publicRows(),original)
        await checkLogin(code,legacy.uid,version,true)

        // Recheck the two historical sources at session handoff and on every
        // subsequent scan. Never switch to the newer official owner instead.
        const pending = await start(code)
        assert.deepEqual(await b0('confirm',pending.phone),{status:'confirmed'})
        const issued = requests.length
        await legacyOpen(null)
        assert.deepEqual(await b1('poll',pending.browser),fallback)
        assert.equal(requests.length,issued)
        await denied(code)
        await legacyOpen(openid)
        await eventOwner(other.uid)
        await denied(code)
        await eventOwner(legacy.uid)
        await db.query('UPDATE wechat SET unionid=NULL WHERE openid=?',[openid])
        await denied(code)
        await db.query('UPDATE wechat SET unionid=? WHERE openid=?',[identity(code).unionid,openid])
        await db.query('UPDATE user SET status=0 WHERE id=?',[legacy.uid])
        await denied(code)
        await db.query('UPDATE user SET status=10 WHERE id=?',[legacy.uid])
        await checkLogin(code,legacy.uid,version,true)
        assert.deepEqual(await publicRows(),original)
        assert.deepEqual(await counts(),linked)

        // The trial can retire all scan history without changing which account
        // an in-flight or future approval authorizes. Only disposable fixtures.
        const inflight = await start(code)
        assert.deepEqual(await b1('confirm',inflight.phone),{status:'confirmed'})
        await db.query(`CREATE TABLE wechat_dev_owner_guard AS
          SELECT user_id,SHA2(LOWER(TRIM(?)),256) open_hash,SHA2(?,256) exact_open_hash,subject_hash,union_hash
          FROM wechat_mini_dev_binding WHERE user_id=?`,[openid,openid,legacy.uid])
        await db.query('RENAME TABLE wx TO wx_test_archive')
        try {
          const result = await b0('poll',inflight.browser)
          assert.equal(decodeJwt(result.token.accessToken).uid,legacy.uid)
          await checkLogin(code,legacy.uid,version,true)
          await checkLogin('OfficialOnly',52,0,true)
          const refresh = token => wechatRoutes['v1/wechat/refresh']({
            db,env:{...env,ENABLE_WECHAT_LOGIN:'true',WECHAT_APP_ID:'fixture',WECHAT_SECRET:'fixture',WECHAT_TOKEN:'fixture'},
            query:{token},
          })
          const ticket = 'fixture-guard-ticket'
          assert.deepEqual(await refresh(ticket),{success:false,message:'pending'})
          await db.query('UPDATE wechat SET token=? WHERE openid=?',[ticket,openid])
          assert.deepEqual(await refresh(ticket),{success:true,message:'signin',token:ticket})
          await db.query('UPDATE wechat SET token=NULL WHERE openid=?',[openid])
          await legacyOpen(null)
          await denied(code)
          await legacyOpen(openid)
          await db.query('UPDATE user SET status=0 WHERE id=?',[legacy.uid])
          await denied(code)
          await db.query('UPDATE user SET status=10 WHERE id=?',[legacy.uid])
          const move = (from,to) => db.query('UPDATE wechat_mini_dev_binding SET user_id=? WHERE user_id=?',[to,from])
          await move(legacy.uid,primary.uid)
          await denied(code)
          await move(primary.uid,legacy.uid)
          await db.query('UPDATE wechat SET unionid=NULL WHERE openid=?',[openid])
          await denied(code)
          await db.query('UPDATE wechat SET unionid=? WHERE openid=?',[identity(code).unionid,openid])
          await checkLogin(code,legacy.uid,version,true)
          await db.query('DELETE FROM wechat_mini_dev_binding WHERE user_id=?',[legacy.uid])
          await legacyOpen(null)
          await denied(code)
          await denied(code,false)
          await legacyOpen(openid)
          await denied(code)
          const choice = await approve('NewAfterArchive')
          await b0('cancel',choice)
        } finally {
          await db.query('RENAME TABLE wx_test_archive TO wx')
          await db.query('DROP TABLE wechat_dev_owner_guard')
        }
      })

      await t.test('multiple scan rows never qualify on older schemas without unique indexes',async () => {
        // Last fixture only. The current baseline enforces both keys in MySQL.
        await db.query('ALTER TABLE wechat DROP INDEX openid, DROP INDEX unionid')
        await historical('ManyUnion')
        await historical('ManyUnion','second-official')
        await historical('ManyOpen')
        await historical('OtherScan','official-ManyOpen')
        await denied('ManyUnion')
        await denied('ManyOpen')
      })
    })
  })
})

// Optional sibling-project check. Replace only uni-app's platform bridge. All
// requests go to the two loopback listeners above, never to the production host.
async function verifyBuiltPhone(buildPath, browser, phone, direct, envVersion, { linkOnMiss, uid = 42 } = {}) {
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
    for (const expected of ['cancelled', linkOnMiss ? 'unbound' : 'fallback', 'confirmed']) {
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
        assert.equal(data.linkOnMiss, data.approved ? linkOnMiss : undefined)
        phone(match[1], data).then(body => success({ data: body, statusCode: 200 }), fail)
      }
      const { scene, browserKey, checkNumber } = await browser('start',{ linkOnMiss })
      const session = { scene, browserKey }
      const scanner = site.createSiteScanner(site.takeSiteLoginScene(scene))
      const review = await scanner.inspect(() => false)
      assert.equal(review.origin, siteOrigin)
      assert.equal(review.linkOnMiss,linkOnMiss)
      assert.equal(review.confirmationCode, checkNumber)
      assert.equal(logins, 0)
      assert.deepEqual(await browser('poll', session), { status: 'scanned' })
      const approved = expected !== 'cancelled'
      assert.equal(await review.decide(approved), expected)
      assert.equal(logins, approved ? 1 : 0)
      const result = await browser('poll', session)
      assert.equal(result.status, expected)
      if (expected === 'confirmed') assert.equal(decodeJwt(result.token.accessToken).uid, uid)
      else assert.equal(result.token, undefined)
      if (expected === 'unbound') {
        assert.deepEqual(await browser('poll', session), { status:'unbound' })
        await browser('cancel', session)
      }
      assert.deepEqual(await browser('poll', session), { status: 'expired' })
    }
  } finally {
    delete require.cache[client]
    delete require.cache[vendor]
  }
}
