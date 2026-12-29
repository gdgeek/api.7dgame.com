import assert from 'node:assert/strict'
import test from 'node:test'
import { can,unsupportedRules } from '../src/identity/rbac.js'

function role(rule_data) {
  return {
    route:'v1/space/view',req:{method:'GET'},query:{},body:{},params:{id:'7'},user:{id:501,roles:['user']},
    db:{
      query:async()=>[
        {name:'@restful/v1/space/view',parent:'own-space'},
        {name:'own-space',rule_name:'私有空间',rule_data,parent:'user'},
        {name:'user',item_name:'user'},
      ],
      one:async()=>({user_id:501}),
    },
  }
}

test('historical rule captions are not executable and cannot grant access with missing, damaged or unknown classes',async()=>{
  const name='api\\modules\\v1\\components\\SpaceRule'
  const data=Buffer.from('O:'+name.length+':"'+name+'":1:{s:4:"name";s:12:"私有空间";}')
  const owner=role(data)
  assert.equal(await can(owner,'/v1/space/view'),true)
  for (const raw of [null,'space_rule',Buffer.from('O:4:"Fake":0:{}'),data.subarray(0,-1),
    data.toString().replace('O:'+name.length,'O:999')]) {
    const bad=role(raw)
    assert.equal(await can(bad,'/v1/space/view'),false)
    const db={query:async()=>[{rule_data:raw}]}
    assert.equal(await unsupportedRules(db,['v1/space/view']),1)
  }
})

test('route aliases query narrowest first and never add a wildcard to a named grant', async () => {
  const ctx = role()
  const queries = []
  ctx.db.query = async (_, params) => {
    queries.push(params)
    return [{ name: '/*', item_name: '/*' }]
  }
  const route = ['@restful/v1/space/view', '@restful/v1/space/*', '@restful/v1/*', '@restful/*', '/*']
  for (const name of ['v1/space/view', '/v1/space/view', route[0]]) {
    assert.equal(await can(ctx, name), true)
    assert.deepEqual(queries.pop(), [route, '501', '501'])
  }
  assert.equal(await can(ctx, 'organization.list'), false)
  assert.deepEqual(queries.pop(), [['organization.list'], '501', '501'])
  for (const value of [undefined, 0, {}, '']) assert.equal(await can(ctx, value), false)
  assert.equal(await can({ ...ctx, user: null }, 'v1/space/view'), false)
  assert.equal(queries.length, 0)
})

test('a cyclic branch cannot hide a second parent, and an earlier grant stops object lookups', async () => {
  const ctx = role()
  const path = '@restful/v1/space/view'
  const [leaf, condition, assignment] = await ctx.db.query()
  const name = 'api\\modules\\v1\\components\\SpaceRule'
  const branches = [
    { name: path, parent: 'cycle' }, { name: 'cycle', parent: path },
    { name: path, parent: 'valid' }, { name: 'valid', parent: 'user' },
    leaf, { ...condition, rule_data: 'O:' + name.length + ':"' + name + '":0:{}' }, assignment,
  ]
  ctx.db.query = async () => branches
  let reads = 0
  ctx.db.one = async () => { reads++; return { user_id: 501 } }
  assert.equal(await can(ctx, ctx.route), true)
  assert.equal(reads, 0)
  branches.splice(2, 2)
  assert.equal(await can(ctx, ctx.route), true)
  assert.equal(reads, 1)
  branches.pop()
  assert.equal(await can(ctx, ctx.route), false)
})

test('an object error terminates the request before another branch or wildcard', async () => {
  const name = 'api\\modules\\v1\\components\\SpaceRule'
  const ctx = role('O:' + name.length + ':"' + name + '":0:{}')
  const rows = await ctx.db.query()
  rows.push({ name: '@restful/v1/space/view', parent: 'user' }, { name: '/*', item_name: '/*' })
  ctx.db.query = async () => rows
  ctx.db.one = async () => null
  ctx.error = (status, message) => { throw Object.assign(new Error(message), { status }) }
  await assert.rejects(can(ctx, ctx.route), { status: 400, message: '找不到空间' })
})
