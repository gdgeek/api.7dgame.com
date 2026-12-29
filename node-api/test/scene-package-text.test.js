import assert from 'node:assert/strict'
import test from 'node:test'
import { error } from '../src/http.js'
import { importScene, validatePackage } from '../src/assets/packages.js'

const scene = () => ({ verse: { name: '场景', uuid: 'v', data: null, version: 1 } })
const mapping = () => ({ originalUuid: 'r', name: '课件', type: 'file', fileId: 21 })

function fixture() {
  const reads = [], writes = []
  let owner = 2
  const db = {
    transaction: work => work(db),
    async one(sql, args) {
      if (sql.includes('information_schema.COLUMNS')) {
        reads.push(args.join('.'))
        return { charset: args[1] === 'name' ? 'utf8mb4' : 'utf8mb3', capacity: 255, bytes: 65535 }
      }
      assert.match(sql, /FROM file WHERE id=\? FOR SHARE/)
      reads.push('owner')
      return { user_id: owner }
    },
    async query(sql, args) {
      writes.push([sql, args[0]])
      return { insertId: writes.length }
    }
  }
  return { ctx: { db, error, env: {}, user: { id: 2 } }, reads, writes, changeOwner: id => { owner = id } }
}

test('import rejects an empty base name and malformed scripts as input errors', async () => {
  for (const field of [{ name: '（副本 2026-07-01 12:10:45）' }, { name: '坏\ud800' },
    { verseCode: { js: '坏\udc00' } }, { verseCode: { lua: '𠮷' } }]) {
    const { ctx } = fixture(), data = scene()
    Object.assign(data.verse, field)
    await assert.rejects(importScene(ctx, data), { status: 400 })
  }
})

test('import checks the final name after timestamp reservation and ignores truncated characters', async () => {
  const { ctx, reads, writes } = fixture(), data = scene()
  data.verse.name = '课'.repeat(235) + '🌄'
  await importScene(ctx, data)
  assert.deepEqual(reads, [])
  assert.match(writes[0][1].name, /^课{235}_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d$/u)
})

test('import checks file ownership before storage capabilities and validates embedded covers', async () => {
  const { ctx, reads, changeOwner } = fixture(), data = scene()
  data.resourceFileMappings = [{ ...mapping(), image: { url: '/图片', filename: '🌄.png', key: 'test' } }]
  changeOwner(3)
  await assert.rejects(importScene(ctx, data), { status: 403 })
  assert.deepEqual(reads, ['owner'])
  changeOwner(2)
  await assert.rejects(importScene(ctx, data), { status: 400 })
  assert.deepEqual(reads, ['owner', 'owner', 'file.filename'])
})

test('a campus batch reuses column metadata but locks and rechecks ownership for every recipient', async () => {
  const { ctx, reads, writes, changeOwner } = fixture(), data = scene()
  data.resourceFileMappings = [{ ...mapping(), name: '🌄' }, { ...mapping(), name: '𠮷', originalUuid: 's' }]
  const apply = await validatePackage(ctx, data)
  const assign = id => apply({ ...ctx, user: { id } })
  await assign(4)
  await assign(6)
  changeOwner(4)
  await assert.rejects(assign(4), { status: 403 })
  assert.equal(reads.filter(x => x === 'owner').length, 7)
  assert.deepEqual(reads.filter(x => x !== 'owner'), ['resource.name'])
  assert.deepEqual(writes.filter(([s]) => s.startsWith('INSERT INTO resource')).map(([, r]) => r.author_id), [4, 4, 6, 6])
})
