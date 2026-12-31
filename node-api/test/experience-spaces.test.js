import test from 'node:test'
import assert from 'node:assert/strict'
import { error, match, rules } from '../src/http.js'
import { guard } from '../src/access.js'
import { routes } from '../src/experience-spaces/index.js'
import { normalize } from '../src/experience-spaces/config.js'
import { assetHashes, referencedMaps } from '../src/experience-spaces/references.js'
import api from '../src/openapi.json' with { type:'json' }

const position = [0,0,0]
const point = { id:'a', name:'起点', verseId:1, trigger:{ type:'image', imageName:'entrance' },
  placement:{ position, eulerAngles:position }, exit:{ type:'next-trigger' } }
const voice = { ...point, id:'b', trigger:{ type:'voice', phrase:'开始', pinyin:' KAI  Shi ' } }
const slam = { ...point, id:'c', trigger:{ type:'slam', regionId:'大厅', pointId:'A' },
  exit:{ type:'leave-area', center:position, size:[1,2,3], delaySeconds:0.5 } }
const anchor = { pointId:'A', position, rotation:[0,0,0,1] }
const map = { regionId:'大厅', slamSpaceId:1, mapSha256:'a'.repeat(64), anchors:[anchor] }
const draft = { name:' 空间 ', points:[point,voice,slam], slamMaps:[map] }

test('space actions, allowed verbs, device authentication and OpenAPI agree', async () => {
  const registered = rules.filter(rule => rule.route.startsWith('v1/experience-space/') && !rule.route.endsWith('/options'))
  assert.equal(registered.length, 14)
  assert.deepEqual(registered.map(rule => rule.route).sort(), Object.keys(routes).sort())
  for (const { route, path, verbs } of registered) {
    const url = '/' + path.replace(/<id:[^>]+>/, '{id}')
    const target = url.replace('{id}', '5')
    assert.equal(match(verbs[0], target).route, route)
    assert.equal(match('OPTIONS', target).route, 'v1/experience-space/options')
    assert.equal(match('PATCH', target), undefined)
    const runtime = route.endsWith('/runtime')
    const op = api.paths[url][verbs[0].toLowerCase()]
    assert.deepEqual(op.security, runtime ? [{ SpaceToken:[] }] : [{ Bearer:[] }])
    const ctx = { route, req:{ headers:{} }, header() {}, error }
    if (runtime) await guard(ctx)
    else await assert.rejects(guard(ctx), { status:401 })
  }
  assert.equal(api.components.securitySchemes.SpaceToken.name, 'X-Space-Token')
  assert.equal(match('POST', '/v1/experience-spaces/1/runtime'), undefined)
  assert.equal(match('GET', '/v1/experience-spaces/1/credential'), undefined)
})

test('normalized points preserve priority, strip supplied programme ids and normalize pinyin', () => {
  const result = normalize({ ...draft, points:[{ ...point, programmeId:1234 },voice,slam] })
  assert.equal(result.name, '空间')
  assert.deepEqual(result.points.map(p => p.id), ['a','b','c'])
  assert.deepEqual(result.points[0], point)
  assert.equal(result.points[1].trigger.pinyin, 'kai shi')
  assert.deepEqual(result.points[2], slam)
  assert.deepEqual(result.slamMaps, [map])
})

test('invalid names, scene ids, conflicting triggers and invalid Unity values fail validation', () => {
  for (const name of ['', 'a\u0001x', 'a\u2028b', 'a'.repeat(121), '\ud800']) {
    assert.throws(() => normalize({ ...draft, name }), { status:422 })
  }
  for (const points of [
    [], Array(101).fill(point), [null], [point, point], [point, { ...point, id:'b' }],
    [voice, { ...voice, id:'x', trigger:{ ...voice.trigger, phrase:'开使' } }],
    [voice, { ...voice, id:'x', trigger:{ ...voice.trigger, pinyin:'kai si' } }],
    [slam, { ...slam, id:'x' }], [{ ...voice, trigger:{ ...voice.trigger, pinyin:'kai1 shi3' } }],
    [{ ...point, id:'a/b' }], [{ ...point, verseId:'1' }], [{ ...point, verseId:2147483648 }],
    [{ ...point, trigger:{ type:'other' } }], [{ ...point, exit:null }],
    [{ ...slam, exit:{ ...slam.exit, size:[1,0,1] } }], [{ ...slam, exit:{ ...slam.exit, delaySeconds:601 } }],
    ...[[1,2], [1,2,NaN], [1,2,3.5e38], ['1',2,3]].map(position => [{ ...point, placement:{ ...point.placement, position } }]),
  ]) assert.throws(() => normalize({ ...draft, points }), { status:422 })
})

test('SLAM calibration requires distinct regions, assets and single character anchors with unit rotations', async () => {
  for (const slamMaps of [
    [null], [map,map], [map,{ ...map, regionId:'other' }], [{ ...map, mapSha256:'A'.repeat(64) }],
    [{ ...map, anchors:[] }], [{ ...map, anchors:[anchor,anchor] }],
    ...[{ pointId:'ab' }, { pointId:' ' }, { rotation:[0,0,0,0] }, { rotation:[1,2,3] }]
      .map(change => [{ ...map, anchors:[{ ...anchor, ...change }] }]),
  ]) assert.throws(() => normalize({ ...draft, slamMaps }), { status:422 })
  const offline = { ...draft, slamMaps:[] }
  assert.deepEqual(await referencedMaps({}, offline, false), [])
  await assert.rejects(referencedMaps({}, offline, true), { status:422 })
  await assert.rejects(referencedMaps({}, { ...draft, slamMaps:[{ ...map, anchors:[{ ...anchor, pointId:'B' }] }] }, false), { status:422 })
})

test('legacy Immersal JSON strings and native JSON produce the same pinned asset digest', async () => {
  const data = { provider:'immersal', source:'ar-slam-localization', zipMd5:'archive' }
  const pinned = { 1:'14b6d505edfd2c5f4c70499b0914341252e06c6b1de2bf96b2de7994a8d06e40' }
  for (const value of [data,JSON.stringify(data),JSON.stringify(JSON.stringify(data))]) {
    const db = { query:async () => [{ id:1, mesh_id:11, file_id:12, meshHash:'mesh', mapHash:'map', data:value }] }
    assert.deepEqual(await assetHashes(db, 1, [map], pinned, true), pinned)
    await assert.rejects(assetHashes(db, 1, [map], {}, true), { status:422 })
  }
})
