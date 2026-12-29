import test from 'node:test'
import assert from 'node:assert/strict'
import { error } from '../src/http.js'
import { validateBindings } from '../src/database.js'
import { publish, publication, verifyArchive } from '../src/scenes/publication.js'
import { subtitleRoutes } from '../src/assets/subtitles.js'

const scene = { id:1, uuid:'new', name:'Scene', author_id:7, image_id:3,
  data:JSON.stringify({ children:{ modules:[1,2].map(meta_id => ({ parameters:{ meta_id } })) } }) }
const media = { id:1, uuid:'track', name:'Sound', type:'audio', author_id:7, file_id:1,
  image_id:3, info:'{"length":4}', created_at:'2026-01-01' }
const subtitle = { ...media, id:2, type:'subtitle', name:'Text', file_id:3, image_id:null, info:null }
const md5 = 'a'.repeat(32)
const key = 'subtitles/7/7211f118-5c64-44df-9154-000000000001.json'
const asset = { id:3, md5, key, user_id:7, url:null }
const sound = { id:1, md5:'clip', key:'sound', url:'https://example.invalid/audio' }

function fixture(files = [sound,asset], info = media.info) {
  const calls = [], history = []
  const snapshots = [
    { id:11, uuid:'earlier', resources:'[]' },
    { id:12, uuid:'current', resources:JSON.stringify([{ type:'subtitle', file:{ ...asset, key:md5 + '.json' } }]) },
  ]
  const db = {
    async one(sql, args) { return (await this.query(sql, args))[0] ?? null },
    async query(sql, args = []) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      if (sql.includes('FROM snapshot WHERE')) return [/ORDER BY id DESC LIMIT 1/.test(sql) ? snapshots[1] : snapshots[0]]
      if (sql.startsWith('UPDATE snapshot SET')) {
        Object.assign(snapshots.find(s => s.id === args[1]), args[0])
        return { affectedRows:1 }
      }
      if (sql.includes('information_schema.COLUMNS')) return [{ DATA_TYPE:'json' }]
      if (sql.startsWith('INSERT INTO scene_publication_revision')) return history.push(args[0])
      if (sql.includes('FROM scene_publication_revision')) return sql.includes('SUM(') ? [{ bytes:500 }] : []
      if (sql.includes('FROM verse_code') || sql.includes('FROM manager')) return []
      if (sql.includes('FROM verse WHERE')) return sql.startsWith('SELECT 1 ') ? [] : [scene]
      if (sql.includes('FROM meta WHERE')) return [1,2].map(id => ({
        id, uuid:'entity' + id, title:'Title', prefab:0, data:'{"type":"Sound","parameters":{"resource":1}}', events:'[]',
      }))
      if (sql.includes('FROM meta_code')) return [args[0]].flat().map(meta_id => ({ meta_id, code_id:meta_id }))
      if (sql.includes('FROM code WHERE')) return [args[0]].flat().map(id => ({ id, lua:'lua' + id, js:'js' + id }))
      if (sql.includes('FROM resource r JOIN')) return [{ ...media, info }]
      if (sql.includes('FROM resource_subtitle')) return [{ ...subtitle, media_resource_id:1 }]
      if (sql.includes('FROM file WHERE')) return files.filter(f => [args[0]].flat().map(Number).includes(f.id))
      if (sql.includes('FROM space s')) return [{ id:3, file_id:3, mesh_id:1, data:'{"provider":"local"}' }]
      assert.fail('Unexpected query ' + sql)
    },
  }
  const ctx = { db, error, user:{ id:7 }, req:{ headers:{ host:'localhost' } }, host:'http://localhost',
    query:{ cl:'js' }, params:{ id:1 }, env:{ ENABLE_DEV_SUBTITLE_RESOURCES:'1', FILE_STORAGE_DRIVER:'local' } }
  return { ctx, calls, snapshots, history }
}

test('publication updates the current snapshot without touching an older row for the same scene', async () => {
  const { ctx, snapshots, history } = fixture()
  const current = await publication(ctx, 'publication')
  const result = await publish(ctx, scene, null)
  assert.equal(result.snapshotId, current.snapshotId)
  assert.equal(history[0].snapshot_id, current.snapshotId)
  assert.equal((await publication(ctx, 'publication')).snapshotUuid, scene.uuid)
  assert.equal(snapshots[0].uuid, 'earlier')
  assert.equal(snapshots[0].resources, '[]')
})

test('subtitle lookup inspects the current snapshot only', async () => {
  const { ctx } = fixture([{ ...asset, key:md5 + '.json', url:'/storage/store/subtitles/7/' + md5 + '.json' }])
  const headers = {}
  let status
  await subtitleRoutes['v1/subtitle/snapshot-file']({
    ...ctx, params:{ verseId:'1', fileId:'3' }, status:s => { status = s }, header:(k,v) => { headers[k] = v },
  })
  assert.equal(status, 302)
  assert.equal(headers.Location, 'http://localhost/storage/store/subtitles/7/' + md5 + '.json')
})

test('subtitle snapshots use the current public base for both legacy and configured storage URLs', async () => {
  const path = '/store/subtitles/7/' + md5 + '.json'
  for (const [base, registered] of [
    ['/api/storage', '/api/storage'], ['/storage/store', '/storage'],
    ['/storage/store', '/storage/store'], ['https://cdn.invalid/media', '/api/storage']
  ]) {
    const { ctx } = fixture([{ ...asset, key:md5 + '.json', url:registered + path }])
    ctx.env.LOCAL_STORAGE_PUBLIC_BASE_URL = base
    const headers = {}
    await subtitleRoutes['v1/subtitle/snapshot-file']({
      ...ctx, params:{ verseId:'1', fileId:'3' }, status:s => assert.equal(s,302), header:(k,v) => { headers[k] = v },
    })
    assert.equal(headers.Location, (base.startsWith('/') ? 'http://localhost' : '') + base + path)
    assert.equal(headers['Cache-Control'], 'private, no-store')
  }
})

test('publication batches scripts and files and keeps subtitle URL overrides out of shared images and archives', async () => {
  const { ctx, calls, history } = fixture()
  const result = await publish(ctx, scene, null)
  assert.deepEqual(result.metas.map(m => m.code), ['js1','js2'])
  assert.equal(result.resources[1].file.key, md5 + '.json')
  assert.equal(result.resources[1].file.url, 'http://localhost/v1/verses/1/snapshot/subtitles/3')
  for (const image of [result.image, result.resources[0].image, result.space.file]) {
    assert.equal(image.key, key)
    assert.equal(image.url, null)
  }
  const archive = verifyArchive(ctx, history[0])
  assert.equal(archive.contentHash, result.contentHash)
  assert.ok(!archive.canonicalBody.includes('"url":'))
  for (const table of ['meta_code','code','file']) {
    assert.equal(calls.filter(c => c.sql.includes('FROM ' + table + ' WHERE')).length, 1, table)
  }
})

test('missing referenced files abort publication before a snapshot or archive write', async () => {
  const { ctx, calls } = fixture([sound])
  await assert.rejects(publish(ctx, scene, null), { status:400, message:/referenced file is missing/ })
  assert.ok(!calls.some(c => /^(INSERT|UPDATE)/.test(c.sql)))
})

test('an invalid integer in place of a media info object gives a bad request before subtitle enrichment', async () => {
  for (const info of ['3', '9007199254740993', '"-9223372036854775808"']) {
    const { ctx, history } = fixture(undefined, info)
    await assert.rejects(publish(ctx, scene, null), { status:400, message:'Invalid info for media resource 1' })
    assert.deepEqual(history, [])
  }
})
