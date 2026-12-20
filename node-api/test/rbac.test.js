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
