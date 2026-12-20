import test from 'node:test'
import assert from 'node:assert/strict'
import { context } from '../src/http.js'
import { resource, withSubtitleAvailability } from '../src/assets/models.js'

test('only loopback Apache may relay a single peer IP when explicitly configured', () => {
  const request = (remoteAddress, address, mode='1') => context({
    socket:{ remoteAddress }, method:'GET', url:'/health',
    headers:{ host:'localhost', 'x-api-remote-addr':address, 'x-forwarded-for':'192.0.2.90' },
  }, {}, { env:{API_APACHE_PROXY:mode} }).ip
  assert.equal(request('127.0.0.1','192.0.2.1'), '192.0.2.1')
  assert.equal(request('::ffff:127.0.0.1','2001:db8::3'), '2001:db8::3')
  assert.equal(request('127.0.0.1','192.0.2.1','0'), '127.0.0.1')
  assert.equal(request('127.0.0.1','192.0.2.1, 192.0.2.2'), '127.0.0.1')
  assert.equal(request('192.0.2.2','192.0.2.1'), '192.0.2.2')
})

test('subtitle availability only serializes queried audio and video and checks author in a single query', async () => {
  const rows = [{id:1,type:'audio'}, {id:2,type:'video'}, {id:3,type:'image'}]
  let count=0
  const ctx={env:{ENABLE_DEV_SUBTITLE_RESOURCES:'1'},db:{query:async(sql,params)=>{
    ++count
    assert.match(sql,/s\.author_id=m\.author_id/)
    assert.match(sql,/s\.type='subtitle'/)
    assert.deepEqual(params, [[1,2]])
    return [{media_resource_id:'2'}]
  }}}
  const read=()=>Promise.all(rows.map(r=>resource(ctx,r,{fields:'id,hasSubtitle'})))
  assert.deepEqual(await read(), [{id:1},{id:2},{id:3}])
  await withSubtitleAvailability(ctx,rows)
  assert.deepEqual(await read(), [{id:1,hasSubtitle:false},{id:2,hasSubtitle:true},{id:3}])
  assert.deepEqual(await resource(ctx,rows[1],{fields:'id'}), {id:2})
  ctx.env.ENABLE_DEV_SUBTITLE_RESOURCES='0'
  await withSubtitleAvailability(ctx,rows)
  assert.deepEqual(await read(), [{id:1,hasSubtitle:false},{id:2,hasSubtitle:false},{id:3}])
  assert.equal(count,1)
})
