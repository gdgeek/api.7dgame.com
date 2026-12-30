import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Agent } from 'undici'
import { access, generate, reveal, routes } from '../src/devices.js'
import { preflight } from '../src/preflight.js'
import { error } from '../src/http.js'

const disabled = { DEVICE_SN_MANAGEMENT_ENABLED:'false' }
const denied = { allowed:false, access_scope:null }
const unconfigured = { status:503, extras:{ error_code:'PLUGIN_ACCESS_CONFIG_UNAVAILABLE' } }
const profiles = ['admin','developer','manager','root','user','','admin+user',
  '@manager/*+root+user','developer+user','admin+root+user','manager+user']

test('an explicit SN shutdown denies every profile before policy, account and credential reads', async t => {
  const blocked = t.mock.fn(() => { throw new Error('Unexpected external or database access') })
  t.mock.method(globalThis, 'fetch', blocked)
  const db = { one:blocked, query:blocked, transaction:blocked }
  const env = { ...disabled, PLUGIN_ACCESS_CONFIG_BASE_URL:'http://127.0.0.1:1' }
  assert.equal(Object.keys(routes).length, 8)
  for (const profile of profiles) for (const [route, handler] of Object.entries(routes)) {
    const headers = {}
    const user = { id:1, status:10, roles:profile ? profile.split('+') : [] }
    const request = handler({ env, db, user, header:(key,value)=>{headers[key]=value} })
    if (route === 'v1/plugin-sn/access') {
      assert.deepEqual(await request, {success:true,data:denied})
    } else {
      await assert.rejects(request, {status:403,message:'SN management access is not allowed.'})
    }
    assert.equal(headers['Cache-Control'],'no-store')
    assert.equal(headers.Pragma,'no-cache')
  }
  for (const user of [null, {id:1,status:0,roles:['root']}]) {
    await assert.rejects(routes['v1/plugin-sn/access']({env,db,user,header(){}}), {status:401})
  }
  assert.equal(blocked.mock.callCount(),0)
})

test('device pages and history use one snapshot after the policy and role check', async t => {
  const env = { PLUGIN_ACCESS_CONFIG_BASE_URL:'https://policy.example.test' }
  const data = { id:'sn-management', enabled:true, policy_version:1, access_scope:'root-only' }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code:0, data }))
  for (const action of ['index', 'accounts', 'view']) {
    const calls = []
    const db = {
      async query() { calls.push('roles'); return [{ item_name:'root' }] },
      transaction(read, options) {
        calls.push('snapshot')
        assert.deepEqual(options, { isolation:'REPEATABLE READ', readOnly:true })
        return read({
          async one(sql) {
            calls.push('one')
            return sql.includes('count(*)') ? { total:1 } : { id:3, user_id:4, enabled:1 }
          },
          async query(sql) {
            calls.push('related')
            if (action === 'view') {
              assert.match(sql, /FROM audit_log .*ORDER BY id DESC LIMIT 100/)
              return [{ id:2, context:'{"source":"test"}' }]
            }
            return [{ id:3, user_id:4, enabled:1 }]
          },
        })
      },
    }
    const ctx = { env, db, header() {}, user:{ id:1, status:10 }, query:{}, params:{ id:'3' } }
    const result = await routes['v1/plugin-sn/' + action](ctx)
    assert.deepEqual(calls, ['roles', 'snapshot', 'one', 'related'])
    if (action === 'view') assert.deepEqual(result.data.events, [{ id:2, context:{ source:'test' } }])
    else assert.equal(result.data.total, result.data.items.length)
  }
})

test('live SN scopes use only assigned roles, never a user-supplied role or a device credential', async t => {
  const scopes = {
    'root-only':['root'],
    'admin-only':['admin','root'],
    'manager-only':['manager','admin','root'],
    'auth-only':['user','manager','admin','root']
  }
  const env = { PLUGIN_ACCESS_CONFIG_BASE_URL:'http://127.0.0.1:1' }
  const data = { id:'sn-management',enabled:true,policy_version:1 }
  const fetch = t.mock.method(globalThis, 'fetch', async()=>Response.json({code:0,data}))
  for (const [scope, allowedRoles] of Object.entries(scopes)) {
    data.access_scope = scope
    for (const profile of profiles) {
      const assigned = profile ? profile.split('+') : []
      const db = { query:async()=>assigned.map(item_name=>({item_name})) }
      const user = {id:1,status:10,roles:['root']}
      assert.deepEqual(await access({env,db,user}), {
        allowed:assigned.some(role=>allowedRoles.includes(role)), access_scope:scope
      }, scope+' '+profile)
      user.authContext = { auth_method:'device_sn',device_sn_id:1 }
      assert.deepEqual(await access({env,db,user}), denied)
    }
  }
  assert.equal(fetch.mock.callCount(),profiles.length * Object.keys(scopes).length)
})

test('SN policy errors still revoke capabilities and cannot reuse an earlier live grant', async t => {
  const ctx = { user:{id:1,status:10}, db:{query:async()=>[{item_name:'root'}]} }
  const policy = { code:0, data:{id:'sn-management',enabled:true,access_scope:'root-only',policy_version:1} }
  const fetch = t.mock.method(globalThis,'fetch',async()=>Response.json(policy))
  for (const flag of [undefined,'true','','0','False']) {
    await assert.rejects(access({...ctx,env:{DEVICE_SN_MANAGEMENT_ENABLED:flag}}), unconfigured)
  }
  assert.equal(fetch.mock.callCount(),0)
  ctx.env = { PLUGIN_ACCESS_CONFIG_BASE_URL:'http://127.0.0.1:1', DEVICE_SN_MANAGEMENT_ENABLED:'true' }
  assert.deepEqual(await access(ctx), {allowed:true,access_scope:'root-only'})
  ctx.db.query = async()=>[{item_name:'admin'},{item_name:'user'}]
  assert.deepEqual(await access(ctx), {allowed:false,access_scope:'root-only'})
  assert.deepEqual(await access({...ctx,user:{...ctx.user,authContext:{device_sn_id:1}}}),denied)
  assert.equal(fetch.mock.callCount(),2)
  fetch.mock.mockImplementation(async()=>new Response(null,{status:404}))
  assert.deepEqual(await access(ctx),denied)
  fetch.mock.mockImplementation(async()=>new Response(null,{status:503}))
  await assert.rejects(access(ctx), unconfigured)
  fetch.mock.mockImplementation(async()=>{throw new Error('Internal diagnostic')})
  await assert.rejects(access(ctx), {...unconfigured,message:'Plugin access configuration is unavailable.'})
  assert.throws(()=>generate(ctx.env), {status:503,message:'SN encryption keys are not configured.'})
  assert.throws(()=>reveal(ctx.env,{}), {status:503,message:'SN encryption keys are not configured.'})
})

test('SN generation and re-enabling reject noncanonical privileged assignments without widening policy grants', async t => {
  const env = { PLUGIN_ACCESS_CONFIG_BASE_URL: 'https://policy.example.test' }
  const data = { id: 'sn-management', enabled: true, policy_version: 1, access_scope: 'root-only' }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0, data }))
  let assignment
  const db = {
    transaction(work) { return work(this) },
    one: async sql => sql.includes('FROM device_sn') ? { user_id: 2, enabled: 0 } : { '1': 1 },
    query: async (sql, [id]) => {
      assert.match(sql, /^SELECT /)
      if (id === '1') return [{ item_name: 'root' }]
      assert.equal(id, '2')
      if (sql.includes('LEFT JOIN')) assert.match(sql, /FOR UPDATE$/)
      return [{ item_name: assignment }]
    },
  }
  const ctx = { env, db, header() {}, user: { id: 1, status: 10 }, params: { id: 7 } }
  for (assignment of ['RoOt', ' ADMIN ', 'Manager', ' Røöt ']) {
    const rejected = { status: 400, message: 'Selected account is unavailable or not an eligible ordinary account.' }
    await assert.rejects(routes['v1/plugin-sn/generate']({ ...ctx, body: { user_id: 2 } }), rejected)
    await assert.rejects(routes['v1/plugin-sn/update']({ ...ctx, body: { enabled: true } }), rejected)
    assert.equal((await access({ ...ctx, user: { id: 2, status: 10 } })).allowed, false)
  }
})

test('with SN management unset, missing and unavailable policy block all 88 cases', async t => {
  const blocked = t.mock.fn(() => { throw Error('Unexpected database access') })
  const db = { one:blocked, query:blocked, transaction:blocked }
  const fetch = t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:503}))
  for (const env of [{}, {PLUGIN_ACCESS_CONFIG_BASE_URL:'https://policy.example.test'}]) {
    for (const profile of profiles) for (const handler of Object.values(routes)) {
      const user = { id:1, status:10, roles:profile ? profile.split('+') : [] }
      await assert.rejects(handler({env,db,user,header(){}}),unconfigured)
    }
    assert.equal(fetch.mock.callCount(),env.PLUGIN_ACCESS_CONFIG_BASE_URL ? 88 : 0)
  }
  assert.equal(blocked.mock.callCount(),0)
})

test('SN policy uses direct requests and rejects transparently decoded grants', async t => {
  const ctx = { user:{id:1,status:10}, env:{PLUGIN_ACCESS_CONFIG_BASE_URL:'https://policy.example.test'},
    db:{query:t.mock.fn(async()=>[{item_name:'root'}])} }
  const policy = {code:0,data:{id:'sn-management',enabled:true,policy_version:1,access_scope:'root-only'}}
  const timeout = t.mock.method(AbortSignal,'timeout')
  let encoding = 'Identity'
  // Simulate fetch exposing plain JSON after automatically decoding an encoded body.
  const fetch = t.mock.method(globalThis,'fetch',async()=>Response.json(policy,{headers:{'Content-Encoding':encoding}}))
  assert.deepEqual(await access(ctx),{allowed:true,access_scope:'root-only'})
  for (encoding of ['gzip','deflate','br','identity, gzip','unknown']) {
    await assert.rejects(access(ctx),unconfigured)
  }
  assert.equal(ctx.db.query.mock.callCount(),1)
  for (const [i, call] of fetch.mock.calls.entries()) {
    const [,options] = call.arguments
    assert.ok(options.dispatcher instanceof Agent && options.dispatcher.destroyed)
    assert.equal(options.redirect,'error')
    assert.equal(options.headers['Accept-Encoding'],'identity')
    assert.equal(timeout.mock.calls[i].arguments[0],5000)
    assert.equal(options.signal,timeout.mock.calls[i].result)
  }
})

test('preflight distinguishes intentional SN shutdown from missing configuration', async () => {
  const ctx = { error, db:{query:async()=>[]}, redis:{ping:async()=>'PONG'} }
  for (const env of [{}, disabled]) {
    const {warnings} = await preflight({...ctx,env})
    assert.ok(warnings.includes('SN_MANAGEMENT'))
    assert.equal(warnings.includes('SN_MANAGEMENT_DISABLED'), env===disabled)
  }
})

test('SN policy parsing rejects the same malformed replies as the Yii config client', async t => {
  const ctx = { user:{id:1,status:10}, env:{PLUGIN_ACCESS_CONFIG_BASE_URL:'https://policy.example.test'},
    db:{query:t.mock.fn(async()=>[{item_name:'admin'}])} }
  const json = JSON.stringify({code:0,data:{id:'sn-management',policy_version:1,enabled:true,access_scope:'admin-only'}})
  let body = json
  t.mock.method(globalThis,'fetch',async()=>new Response(body))
  const withExtra = value => json.slice(0,-1)+',"extra":'+value+'}'
  const allow = {allowed:true,access_scope:'admin-only'}
  assert.deepEqual(await access(ctx),allow)
  body = withExtra('['.repeat(14)+'0'+']'.repeat(14))
  assert.deepEqual(await access(ctx),allow)
  for (body of [
    json.replace('"code":0','"code":0.0'),
    json.replace('"policy_version":1','"policy_version":1e0'),
    json.replace('"policy_version":1','"policy_version":1.00000000000000001'),
    withExtra('['.repeat(15)+'0'+']'.repeat(15)),
    withExtra('"\\ud800"'),
    Buffer.from(withExtra('"\xff"'),'latin1'),
    '\ufeff'+json,
    json.padEnd(16385)
  ]) await assert.rejects(access(ctx),unconfigured)
  assert.equal(ctx.db.query.mock.callCount(),2)
})

test('SN management denies a stalled TLS handshake and an unfinished policy body', {
  skip:process.env.XRUGC_PROVIDERS_LOOPBACK!=='1',timeout:20000,
}, async () => {
  const {createServer}=await import('node:net')
  const {once}=await import('node:events')
  for (const [scheme,timeout] of [['https',1000],['http',5000]]) {
    const sockets=new Set()
    let contacted=false
    const server=createServer(socket=>{
      contacted=true
      sockets.add(socket)
      socket.on('error',()=>{})
      socket.once('close',()=>sockets.delete(socket))
      // Hold the TLS handshake, or send only an incomplete JSON response.
      if(scheme==='http') socket.once('data',()=>socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1024\r\n\r\n{'))
    })
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const env={PLUGIN_ACCESS_CONFIG_BASE_URL:scheme+'://127.0.0.1:'+server.address().port}
    const started=performance.now()
    try {
      await assert.rejects(access({env,user:{id:1,status:10}}),unconfigured)
      const elapsed=performance.now()-started
      assert.ok(contacted && elapsed>=timeout-250 && elapsed<timeout+2500,scheme+' '+Math.round(elapsed)+'ms')
    } finally {
      for(const socket of sockets) socket.destroy()
      await new Promise(resolve=>server.close(resolve))
    }
  }
})

test('SN updates check access, then fields, then the record', async t => {
  const env = { PLUGIN_ACCESS_CONFIG_BASE_URL: 'http://127.0.0.1:1' }
  const data = { id:'sn-management', enabled:true, policy_version:1, access_scope:'root-only' }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code:0, data }))
  let role = 'user'
  const db = {
    query: async () => [{ item_name:role }],
    transaction: t.mock.fn(work => work({ one:async () => null })),
  }
  const ctx = { env, db, params:{ id:7 }, header() {} }
  const update = body => routes['v1/plugin-sn/update']({ ...ctx, body })
  await assert.rejects(update({}), { status:401 })
  ctx.user = { id:1, status:10 }
  await assert.rejects(update({}), { status:403 })
  role = 'root'
  for (const body of [{}, { user_id:7 }, { enabled:1 }, { remark:42 }, { remark:'x'.repeat(501) },
    { remark:'\uD800abc' }, { remark:'abc\uDC00' }]) {
    await assert.rejects(update(body), { status:400 })
  }
  assert.equal(db.transaction.mock.callCount(), 0)
  await assert.rejects(update({ enabled:false }), { status:404 })
  assert.equal(db.transaction.mock.callCount(), 1)
  await assert.rejects(update({ remark:'  ' + '🙂'.repeat(500) + '  ' }), { status:404 })
  assert.equal(db.transaction.mock.callCount(), 2)
})
