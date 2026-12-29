import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { error } from '../src/http.js'
import { campusUpload, assignResource } from '../src/assets/campus-upload.js'

const md5 = 'a'.repeat(32)
const file = { key: 'file/' + md5 + '.txt', filename: '讲义.txt', md5, size: 4, url: '/store/test' }
const prepare = (body, db) => campusUpload({ error, files: {}, body: { file, ...body }, db })

test('campus titles and MIME types keep complete UTF-8 characters including a literal replacement character', async () => {
  const prefix = 'a'.repeat(252)
  const upload = await prepare({ name: prefix + '�课', file: { ...file, mime_type: 'Text/�' } })
  assert.equal(upload.name, prefix + '�')
  assert.equal(upload.file.type, 'text/�')
  assert.equal((await prepare({ name: prefix + '𠮷' })).name, prefix)
  assert.equal((await prepare({ name: '字'.repeat(86) })).name, '字'.repeat(85))
})

test('campus validation rejects broken strings before byte truncation or storage', async t => {
  for (const key of ['filename', 'mime_type']) {
    await assert.rejects(prepare({ file: { ...file, [key]: 'bad\ud800.txt' } }), { status: 400 })
  }
  const root = await mkdtemp(join(tmpdir(), 'campus-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'incoming')
  await writeFile(path, 'test')
  const ctx = {
    error, env: { LOCAL_STORAGE_ROOT: root }, body: { name: '课件\udc00' },
    files: { file: { path, name: file.filename, type: 'text/plain', size: 4 } }
  }
  await assert.rejects(campusUpload(ctx), { status: 400 })
  assert.deepEqual(await readdir(root), ['incoming'])
})

test('campus descriptions use the legacy encoding depth and byte limits regardless of MySQL JSON depth', async () => {
  const nested = n => Array.from({ length: n }).reduce(value => [value], 1)
  for (const info of [Infinity, { values: [-Infinity] }, '\ud800', { key: '\udc00' }, { ['\ud800']: 0 }, nested(513)]) {
    await assert.rejects(prepare({ info }), { status: 400, message: '资源说明格式不合法' })
  }
  assert.equal((await prepare({ info: nested(512) })).info, JSON.stringify(nested(512)))
  assert.equal((await prepare({ info: { word: '字/�' } })).info, '{"word":"字\\/�"}')
  assert.equal((await prepare({ info: '字'.repeat(5461) + 'a' })).info.length, 5462)
  await assert.rejects(prepare({ info: '字'.repeat(5462) }), { status: 400, message: '资源说明过长' })
})

test('campus assignment validates column support only for fields that would be used', async () => {
  const writes = [], columns = []
  const db = {
    async one(sql, args) {
      if (sql.includes('information_schema.COLUMNS')) {
        columns.push(args)
        return { charset: args[1] === 'url' ? 'utf8mb4' : 'utf8mb3', capacity: 255 }
      }
      assert.match(sql, /SELECT id FROM file/)
      return args[0] === 4 ? { id: 8 } : null
    },
    async query(sql) { writes.push(sql); return { insertId: writes.length } }
  }
  const upload = await prepare({ name: '讲义', file: { ...file, filename: '🌄.txt' } }, db)
  assert.equal((await assignResource(db, 4, upload)).file_id, 8)
  for (const id of [6, 7]) await assert.rejects(assignResource(db, id, upload), { status: 422 })
  assert.deepEqual(columns, [['file', 'filename']])
  for (const body of [{ name: '书𠮷' }, { file: { ...file, key: '📁/' + file.key } }]) {
    await assert.rejects(assignResource(db, 4, await prepare(body, db)), { status: 422 })
  }
  assert.deepEqual(writes, ['INSERT INTO resource SET ?'])
  await assignResource(db, 6, await prepare({ file: { ...file, url: '/🌄' } }, db))
  assert.equal(writes.length, 3)
})

test('multipart data becomes public only on assignment and leaves existing shared files alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'campus-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'incoming')
  await writeFile(path, 'test')
  const ctx = {
    error, env: { LOCAL_STORAGE_ROOT: root }, body: {},
    files: { file: { path, name: file.filename, type: 'text/plain', size: 4 } }
  }
  const upload = await campusUpload(ctx)
  const destination = join(root, 'store', upload.file.key)
  const db = {
    one: async () => null,
    async query(sql) {
      if (sql.startsWith('INSERT INTO resource')) throw new Error('write failed')
      return { insertId: 1 }
    }
  }
  await assert.rejects(assignResource(db, 4, upload), /write failed/)
  await assert.rejects(readFile(destination), { code: 'ENOENT' })
  db.query = async () => ({ insertId: 2 })
  await assignResource(db, 6, upload)
  assert.equal(await readFile(destination, 'utf8'), 'test')
  await ctx.cleanup?.()
  await writeFile(path, 'test')
  const repeated = await campusUpload(ctx)
  await rm(destination)
  await writeFile(destination, 'shared')
  await assignResource(db, 7, repeated)
  await ctx.cleanup?.()
  assert.equal(await readFile(destination, 'utf8'), 'shared')
})
