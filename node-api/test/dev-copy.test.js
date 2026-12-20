import assert from 'node:assert/strict'
import test from 'node:test'
import { throttle } from '../src/identity/common.js'
import { routes } from '../src/app.js'
import { error } from '../src/http.js'

test('Yii legacy request storage is local and never applies to login-code issuance', async () => {
  const headers = {}
  let attempts = 0
  const ctx = {
    env:{DEPLOYMENT_MODE:'local',LEGACY_RATE_LIMIT_STORAGE:'yii-request'},
    error, status:status=>assert.equal(status,429), header:(k,v)=>{headers[k]=v},
    redis:{eval:async()=>{ attempts++; return [0,5,Math.floor(Date.now()/1000)+6,5] }},
  }
  const login = () => throttle(ctx,'rate_limit:login:127.0.0.1',5,900)
  assert.equal(await login(),undefined)
  assert.equal(headers['X-RateLimit-Remaining'],'4')
  assert.equal(attempts,0)
  assert.equal((await throttle(ctx,'rate_limit:ip:issue-rate:user-linked-issue:user_1',5,60)).error.retry_after,5)
  assert.equal(headers['Retry-After'],'5')
  ctx.env.DEPLOYMENT_MODE='cloud'
  assert.equal((await login()).error.code,'RATE_LIMIT_EXCEEDED')
  ctx.env={DEPLOYMENT_MODE:'local'}
  assert.equal((await login()).error.code,'RATE_LIMIT_EXCEEDED')
  assert.equal(attempts,3)
})

test('disabled Swagger uses the Yii error action and never sends its schema', () => {
  for (const route of ['swagger/index','swagger/json-schema']) {
    const headers={}
    let status
    const ctx={route,env:{SWAGGER_ENABLED:'false'},header:(k,v)=>{headers[k]=v},status:s=>{status=s}}
    assert.deepEqual(routes[route](ctx),{statusCode:404})
    assert.equal(status,404)
    assert.equal(headers.Vary,'Accept, Origin')
  }
})

test('invalid inputs preserve legacy error boundaries before writes or provider calls', async () => {
  const ctx={error,env:{},body:{avatar_id:124},query:{name:'unsupported'},user:{id:1,roles:['root']},
    can:async()=>false,db:{one:async()=>null}}
  await assert.rejects(routes['v1/user/update'](ctx),{status:400,message:'用户资料无效'})
  await assert.rejects(routes['v1/token/index'](ctx),{status:400,message:'Unsupported token name.'})
  await assert.rejects(routes['v1/tools/user-linked-status'](ctx),{status:403,message:'您没有执行此操作的权限。'})
  await assert.rejects(routes['v1/person/auth']({...ctx,body:{id:123}}),{status:400,message:'缺乏 auth 数据'})
})
