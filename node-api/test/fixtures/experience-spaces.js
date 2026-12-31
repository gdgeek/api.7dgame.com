import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SignJWT } from 'jose'
import { application } from '../../src/app.js'

export async function exerciseSpaces(t, db, directory) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve:'P-256' })
  const JWT_PUB_KEY = join(directory, 'space-public.pem')
  writeFileSync(JWT_PUB_KEY, publicKey.export({ format:'pem', type:'spki' }))
  const origin = 'https://client.example'
  const server = application({ db, env:{ JWT_PUB_KEY, CORS_ALLOWED_ORIGINS:origin } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port + '/v1/experience-spaces'
  const preflight = await fetch(base + '/1/runtime', { method:'OPTIONS', headers:{
    origin, 'Access-Control-Request-Method':'GET', 'Access-Control-Request-Headers':'X-Space-Token',
  } })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'X-Space-Token')
  const sign = uid => new SignJWT({ uid }).setProtectedHeader({ alg:'ES256' }).setExpirationTime('5m').sign(privateKey)
  const [author, other, unassigned] = await Promise.all([901, 902, 903].map(sign))
  async function call(method, path, body, status = 200, jwt = author, token) {
    const headers = { 'Content-Type':'application/json' }
    if (jwt) headers.Authorization = 'Bearer ' + jwt
    if (token) headers['X-Space-Token'] = token
    const res = await fetch(base + path, { method, headers, body:JSON.stringify(body) })
    const data = status === 204 && res.status === 204 ? null : await res.json()
    assert.equal(res.status, status, method + ' ' + path + ' ' + (data?.message ?? res.status))
    assert.equal(res.headers.get('cache-control'), 'private, no-store')
    if (path.endsWith('/manifest') && status === 200) {
      assert.equal(res.headers.get('content-disposition'), 'attachment; filename="space-' + data.spaceId + '.json"')
    }
    return data
  }
  const get = (path, status, jwt) => call('GET', path, undefined, status, jwt)
  const runtime = (path, token, status) => call('GET', path + '/runtime', undefined, status, null, token)
  await db.query("INSERT INTO user(id,username) VALUES (901,'author'),(902,'other_space_user'),(903,'no_space_role')")
  await db.query("INSERT INTO auth_assignment(item_name,user_id) VALUES ('user','901'),('user','902')")
  await db.query(`INSERT INTO verse(id,name,author_id) VALUES (901,'gate',901),(902,'poster',902),
    (903,'private',902),(904,'unpublished',901),(905,'shared',902)`)
  await db.query('INSERT INTO snapshot(id,verse_id) VALUES (1001,901),(1002,902),(1003,903),(1005,905)')
  await db.query("INSERT INTO property(id,property.key) VALUES (901,'public')")
  await db.query('INSERT INTO verse_property(verse_id,property_id) VALUES (902,901)')
  await db.query('INSERT INTO `group`(id,user_id,created_at,updated_at) VALUES (901,902,NOW(),NOW())')
  await db.query('INSERT INTO group_verse(group_id,verse_id) VALUES (901,905)')
  await db.query('INSERT INTO group_user(group_id,user_id) VALUES (901,901)')
  await get('', 401, null)
  await get('', 403, unassigned)
  const scenes = '/published-scenes'
  const first = await get(scenes + '?per-page=2')
  assert.equal(first.total, 3)
  assert.deepEqual(first.items.map(row => row.id), [905,902])
  assert.deepEqual((await get(scenes + '?per-page=2&page=2')).items, [{ id:901, name:'gate' }])
  assert.equal((await get(scenes + '?search=902')).total, 1)
  assert.equal((await get(scenes + '?search=%25')).total, 0)
  await db.query("INSERT INTO organization(id,name,title,created_at,updated_at) VALUES(901,'space_org','tour',1,1)")
  await db.query('INSERT INTO user_organization VALUES (901,901),(902,901)')
  await db.query("INSERT INTO auth_assignment(item_name,user_id) VALUES ('manager','901')")
  assert.equal((await get(scenes)).total, 4)
  await db.query("DELETE FROM auth_assignment WHERE item_name='manager' AND user_id='901'")

  const point = { id:'a', name:'入口', verseId:901, trigger:{ type:'image', imageName:'gate' },
    placement:{ position:[1,2,3], eulerAngles:[0,0,0] }, exit:{ type:'next-trigger' } }
  const input = { name:'南门', points:[point] }
  for (const verseId of [903,904]) await call('POST', '', { ...input, points:[{ ...point, verseId }] }, 422)
  assert.equal((await get('')).total, 0)
  const draft = await call('POST', '', input, 201)
  const path = '/' + draft.id
  assert.equal(draft.revision, 1)
  assert.equal(draft.hasCredential, false)
  assert.deepEqual(await get(path), draft)
  await get(path, 404, other)
  for (const suffix of ['/publish','/rollback','/credential','/unpublish']) {
    await call('POST', path + suffix, {}, 404, other)
  }
  await call('DELETE', path, undefined, 404, other)
  const issue = async () => (await call('POST', path + '/credential')).token
  const revoked = await issue()
  const token = await issue()
  assert.match(token, /^[a-f0-9]{64}$/)
  const second = await call('POST', '', input, 201)
  await runtime('/' + second.id, token, 401)
  await call('DELETE', '/' + second.id, undefined, 204)
  await runtime(path, revoked, 401)
  await runtime(path, token, 410)
  await call('GET', path, undefined, 401, null, token)
  const publish = revision => call('POST', path + '/publish', { revision })
  assert.equal((await publish(1)).publishedVersion, 1)
  const active = await runtime(path, token)
  assert.equal(active.points[0].programmeId, 1001)
  assert.equal(active.version, 1)
  assert.equal((await get(path)).hasCredential, true)
  assert.ok(!JSON.stringify(await get(path)).includes(token))
  await call('DELETE', path, undefined, 409)
  const edit = { name:'北门', points:[{ ...point, verseId:902 }], revision:1 }
  const edits = await Promise.all([0,1].map(() => fetch(base + path, {
    method:'PUT', headers:{ Authorization:'Bearer ' + author, 'Content-Type':'application/json' }, body:JSON.stringify(edit),
  }).then(async res => {
    await res.json()
    return res.status
  })))
  assert.deepEqual(edits.sort(), [200,409])
  await call('POST', path + '/publish', { revision:1 }, 409)
  assert.deepEqual(await runtime(path, token), active)
  assert.equal((await publish(2)).publishedVersion, 2)
  await db.query('DELETE FROM verse_property WHERE verse_id=902')
  await runtime(path, token, 422)
  await get(path + '/manifest', 422)
  const restored = await call('POST', path + '/rollback', { version:1 })
  assert.equal(restored.name, '北门')
  assert.equal(restored.publishedRevision, 1)
  assert.deepEqual(await runtime(path, token), { ...active, version:3 })
  await call('POST', path + '/rollback', { version:2 }, 422)
  assert.deepEqual((await get(path + '/versions')).items.map(row => row.version), [3,2,1])
  await db.query('INSERT INTO snapshot(id,verse_id) VALUES (1010,901)')
  await runtime(path, token, 422)
  await call('POST', path + '/unpublish')
  await runtime(path, token, 410)
  await call('DELETE', path + '/credential', undefined, 204)
  await runtime(path, token, 401)
  await call('DELETE', path, undefined, 204)
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM experience_space_version WHERE space_id=?', [draft.id])).n, 0)

  const slam = { ...point, trigger:{ type:'slam', regionId:'room', pointId:'A' } }
  const offline = { name:'展馆', points:[slam] }
  const space = await call('POST', '', offline, 201)
  const room = '/' + space.id
  await db.query('UPDATE experience_space SET points=JSON_QUOTE(CAST(points AS CHAR)) WHERE id=?', [space.id])
  assert.deepEqual((await get(room)).points, [slam])
  assert.equal((await call('PUT', room, offline)).revision, 2)
  assert.equal((await get(room + '/manifest')).points[0].programmeId, 1010)
  await call('POST', room + '/publish', { revision:2 }, 422)
  await db.query("INSERT INTO file(id,user_id,md5) VALUES(901,901,'mesh'),(902,901,'map')")
  const metadata = JSON.stringify({ source:'ar-slam-localization', provider:'immersal', zipMd5:'archive' })
  await db.query(`INSERT INTO space(id,user_id,name,mesh_id,file_id,data) VALUES
    (901,901,'scan',901,902,?),(902,901,'other',901,902,?),(903,902,'hidden',901,902,?)`,
    [JSON.stringify(metadata), metadata, metadata])
  const map = { slamSpaceId:901, regionId:'room', mapSha256:'a'.repeat(64),
    anchors:[{ pointId:'A', position:[1,2,3], rotation:[0,0,0,1] }] }
  const unused = { ...map, regionId:'unused', slamSpaceId:902 }
  const update = (slamMaps, status) => call('PUT', room, { ...offline, slamMaps, revision:2 }, status)
  await update([{ ...map, slamSpaceId:903 }], 422)
  await db.query('INSERT INTO verse_space(verse_id,space_id) VALUES (901,903)')
  await update([map], 422)
  await db.query('DELETE FROM verse_space WHERE verse_id=901')
  assert.equal((await update([map, unused])).revision, 3)
  await call('PUT', room, offline, 409)
  const roomToken = (await call('POST', room + '/credential')).token
  await runtime(room, token, 401)
  const releases = await Promise.all([1,2].map(() => call('POST', room + '/publish', { revision:3 })))
  assert.deepEqual(releases.map(row => row.publishedVersion).sort(), [1,2])
  assert.deepEqual((await runtime(room, roomToken)).slamMaps, [map])
  await db.query("UPDATE space SET data=JSON_OBJECT('provider','other') WHERE id=902")
  assert.deepEqual((await runtime(room, roomToken)).slamMaps, [map])
  await db.query("UPDATE file SET md5='changed' WHERE id=901")
  await runtime(room, roomToken, 422)
  await call('POST', room + '/publish', { revision:3 }, 422)
  await call('POST', room + '/rollback', { version:1 }, 422)
  assert.equal((await get(room + '/versions')).total, 2)
}
