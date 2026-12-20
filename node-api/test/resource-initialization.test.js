import test from 'node:test'
import assert from 'node:assert/strict'
import { error } from '../src/http.js'
import { crudRoutes } from '../src/assets/crud.js'
import { initialize, initializationProblem } from '../src/assets/initialization.js'
import { assignResource } from '../src/assets/campus-upload.js'
import { importScene } from '../src/assets/packages.js'
import { defaultPolygenInfo } from '../src/assets/models.js'
import { confirmResources, placementErrors, resourceCounts } from '../src/scenes/dependencies.js'
import { write } from '../src/scenes/writes.js'

const info = { size: { x: 640, y: 480 } }
const model = { size: { x: 0, y: 2, z: 3 }, center: { x: 1, y: -1, z: 0 } }
const node = resource => ({ type: 'Picture', parameters: { resource } })
const tree = (...ids) => ({ type: 'Entity', children: { entities: ids.map(node) } })
const scene = (...ids) => ({ children: { modules: ids.map(meta_id => ({ parameters: { meta_id } })) } })

test('resource measurements match develop for all five measured types', () => {
  for (const [type, data, reason] of [
    ['picture', null, 'info'], ['picture', JSON.stringify(JSON.stringify(info)), 'info'],
    ['picture', { size: { x: -1, y: 1 } }, 'size'], ['picture', { size: { x: 2147483648, y: 1 } }, 'size'],
    ['picture', { size: { x: 1, y: 1.1 } }, 'size'], ['video', info, 'duration'],
    ['video', { length: 1 }, 'size'], [' audio ', { length: '1' }, 'duration'],
    ['audio', [true], 'duration'], ['audio', { length: Infinity }, 'duration'],
    ['polygen', defaultPolygenInfo, 'bounds'], ['polygen', { ...JSON.parse(defaultPolygenInfo), extra: 42 }, 'bounds'],
    ['voxel', { ...model, size: { x: 0, y: 0, z: 0 } }, 'bounds'], ['voxel', { size: model.size }, 'bounds']
  ]) assert.equal(initializationProblem(type, data)?.reason, reason)
  for (const [type, data] of [
    ['picture', info], ['video', { ...info, length: 0.8 }], ['AUDIO', '{"length":1}'],
    ['polygen', model], ['voxel', model], ['file', null]
  ]) assert.equal(initializationProblem(type, data), null)
})

test('an existing resource can be renamed without measurements but replacement requires explicit info', () => {
  const previous = { type: 'picture', file_id: 8, info: null }
  assert.equal(initialize({ name: 'updated' }, previous), undefined)
  assert.equal(initialize({ file_id: '8' }, previous), undefined)
  assert.match(initialize({ info: null }, previous), /Initialize this resource/)
  assert.match(initialize({ file_id: 9 }, previous), /Initialize the new file/)
  assert.match(initialize({ type: 'audio' }, previous), /Initialize the new file/)
  const replacement = { file_id: 9, info: { ...info, title: '图/片' } }
  assert.equal(initialize(replacement, previous), undefined)
  assert.equal(replacement.info, '{"size":{"x":640,"y":480},"title":"\\u56fe\\/\\u7247"}')
  const tiny = { type: 'audio', info: { length: 1e-8 } }
  assert.equal(initialize(tiny), undefined)
  assert.equal(tiny.info, '{"length":1.0e-8}')
  const legacy = { type: 'file', info: { nested: {} } }
  initialize(legacy)
  assert.deepEqual(legacy.info, { nested: [] })
})

test('ownership checks precede invalid measurement responses and no mutations are issued', async () => {
  const record = { id: 11, author_id: 5, file_id: 21, type: 'picture', name: '旧图片', info: null }
  let status
  const db = {
    transaction: fn => fn(db),
    one: async () => record,
    query: async sql => {
      assert.match(sql, /^SELECT id,user_id,file.key FROM file/)
      return [{ id: 21, user_id: 5 }]
    }
  }
  const ctx = { db, params: { id: 11 }, error, user: { id: 5 }, status: s => { status = s }, body: { info: null } }
  const update = crudRoutes['v1/resource/update']
  await assert.rejects(update({ ...ctx, user: { id: 7 } }), { status: 403 })
  assert.deepEqual(await update(ctx), [{ field: 'info', message: 'Initialize this resource and provide its info.' }])
  assert.equal(status, 422)
  await assert.rejects(assignResource(db, 5, { type: 'picture', name: '未初始化', info: null }), { status: 422 })
  const payload = { verse: { name: 'Test', uuid: 'v', data: null, version: 1 },
    resourceFileMappings: [{ originalUuid: 'a', name: '旧图片', type: 'picture', fileId: 21 }] }
  await assert.rejects(importScene({ ...ctx, user: { id: 7 } }, payload), { status: 403 })
  db.one = async () => ({ user_id: 5 })
  await assert.rejects(importScene(ctx, payload), { status: 422, message: 'Resource 旧图片: Initialize this resource and provide its info.' })
})

test('placement counts duplicate nodes, legacy fields, addons and both MySQL JSON encodings', async () => {
  const root = tree(1, '1', '01', ' +1 ')
  root.children.entities.push({ type: 'Sound', parameters: { sound: 2 } })
  root.children.addons = [{ type: 'ImageTarget', parameters: { resource: {}, picture: 3 } }]
  assert.deepEqual([...resourceCounts(root)], [[1, 3], [2, 1], [3, 1]])
  const db = { query: async (sql, [ids]) => {
    const rows = sql.includes('FROM meta')
      ? [{ id: 10, data: JSON.stringify(tree(1)) }, { id: 11, data: JSON.stringify(JSON.stringify(tree(2))) }]
      : [{ id: 1, type: 'picture', info: null }, { id: 2, type: 'picture', info: JSON.stringify(JSON.stringify(info)) }]
    return rows.filter(row => ids.includes(row.id))
  } }
  assert.deepEqual(await placementErrors(db, 'meta', tree(1, 2), tree(1)), [])
  assert.deepEqual(await placementErrors(db, 'meta', tree(), tree(1)), [])
  assert.deepEqual(await placementErrors(db, 'meta', tree(3)), ['Resource #3: Select an existing resource.'])
  assert.match((await placementErrors(db, 'meta', tree(1, 1), tree(1)))[0], /^Resource #1:/)
  assert.match((await placementErrors(db, 'verse', scene(10, 10), scene(10)))[0], /^Entity #10, Resource #1:/)
  assert.deepEqual(await placementErrors(db, 'verse', scene(10, 11), scene(10)), [])
})

test('confirmation keys match PHP ContentRevision and expire on scene, file or metadata change', () => {
  const metas = [{ id: 2, data: JSON.stringify({ type: 'sound', parameters: { resource: 803 } }) }]
  const audio = { id: 803, name: 'click02.mp3', type: 'audio', info: '{"size":{"x":800,"y":800}}', file: { id: 10 } }
  // Computed by 1469a701 PublicationPayload::assertResourceInitialization.
  const key = 'sha256:081202cdd43080ba07d7fc51e68dfd02a1f7a0521ac6784a311cddf60de99873'
  const publish = (confirmation, resources = [audio], id = 1) =>
    confirmResources({ error, body: { confirmResourceInfo: confirmation } }, id, metas, resources)
  assert.throws(() => publish(), { status: 422, extras: {
    confirmationKey: key, code: 'resource_info_confirmation_required',
    warnings: [{ resourceId: 803, entityId: 2, name: 'click02.mp3', type: 'audio', reason: 'duration' }]
  } })
  publish(key)
  publish(undefined, [{ ...audio, info: '{"length":0.8}' }])
  const stale = err => err.status === 422 && err.extras?.confirmationKey !== key
  assert.throws(() => publish(key, [audio], 2), stale)
  assert.throws(() => publish(key, [{ ...audio, file: { id: 11 } }]), stale)
  assert.throws(() => publish(key, [{ ...audio, file: { id: 10, md5: 'modified' } }]), stale)
  assert.throws(() => publish(key, [{ ...audio, info: null }]), stale)
  assert.throws(() => publish(key, []), { status: 422, extras: undefined })
  assert.throws(() => publish(key, [{ ...audio, file: null }]), { status: 400 })
  assert.throws(() => publish(key, [{ ...audio, image_id: 20 }]), { status: 400 })
})

test('a confirmation parameter never bypasses scene write access or revision preconditions', async () => {
  const db = {
    transaction: fn => fn(db),
    query: async (sql, [tables]) => {
      assert.match(sql, /information_schema.TABLES/)
      return tables.map(TABLE_NAME => ({ TABLE_NAME, ENGINE: 'InnoDB' }))
    },
    one: async sql => sql.startsWith('SELECT * FROM verse WHERE') ? { id: 2, author_id: 5 } : null
  }
  const ctx = { db, params: { id: 2 }, env: {}, query: {}, req: { headers: {} }, user: { id: 7 }, error, body: {} }
  const publish = () => write(ctx, 'verse', 'publish')
  ctx.body.confirmResourceInfo = true
  await assert.rejects(publish(), { status: 400 })
  ctx.body.confirmResourceInfo = 'sha256:' + '0'.repeat(64)
  await assert.rejects(publish(), { status: 403 })
  ctx.user.id = 5
  ctx.req.headers = { 'idempotency-key': '7211f118-5c64-44df-9154-000000000031', 'if-match': '"sha256:' + 'f'.repeat(64) + '"' }
  await assert.rejects(publish(), { status: 409 })
})
