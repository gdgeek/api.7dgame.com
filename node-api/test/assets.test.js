import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import AdmZip from 'adm-zip'
import { error, match } from '../src/http.js'
import { guard } from '../src/access.js'
import api from '../src/openapi.json' with { type: 'json' }
import { routes } from '../src/assets/index.js'
import { fillFileAttributes } from '../src/assets/crud.js'
import { compactData, file, resource } from '../src/assets/models.js'
import { tokenPolicy } from '../src/assets/cloud.js'
import { parseSrt, publicUrl, readSubtitle, signedDownloadUrl, subtitleJson } from '../src/assets/subtitles.js'
import { importName, parseZip, remap, validatePackage } from '../src/assets/packages.js'

function context(extra = {}) {
  return {
    req: { method: 'POST', headers: {} }, user: { id: 7, status: 10 }, error, params: {}, query: {}, body: {},
    env: { FILE_STORAGE_DRIVER: 'local', ENABLE_DEV_SUBTITLE_RESOURCES: '1' },
    status: () => {}, header: () => {}, ...extra
  }
}
async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'xrugc-assets-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('subtitle deletion requires a signed-in subtitle manager and a positive file version', async () => {
  const path = '/v1/subtitles/19'
  const { route, params } = match('DELETE', path)
  assert.equal(route, 'v1/subtitle/delete')
  assert.equal(match('OPTIONS', path).route, 'v1/subtitle/options')
  assert.equal(match('DELETE', '/v1/subtitles'), undefined)
  const op = api.paths['/v1/subtitles/{id}'].delete
  assert.deepEqual(op.security, [{ Bearer:[] }])
  assert.ok(op.parameters.some(p => p.in === 'query' && p.name === 'fileId' && p.required))
  const remove = routes[route]
  const ctx = context({ route, params, query:{ fileId:'7' }, req:{ method:'DELETE', headers:{} } })
  await assert.rejects(guard({ ...ctx, user:null }), { status:401 })
  await assert.rejects(remove({ ...ctx, env:{} }), { status:403 })
  await assert.rejects(remove({ ...ctx, authContext:{ auth_method:'device_sn' } }), { status:403 })
  await assert.rejects(remove({ ...ctx, db:{ one:async () => null } }), { status:403 })
  ctx.db = {
    one:async () => ({ role:'admin' }),
    transaction:work => work({ one:async sql => {
      assert.match(sql, /FROM user WHERE id=\? FOR UPDATE/)
      return { status:10 }
    } }),
  }
  for (const fileId of [undefined, null, '', '0', '-1', '1.0', '1e2', ' 7', '9007199254740993', ['7'], {}]) {
    await assert.rejects(remove({ ...ctx, query:{ fileId } }), { status:422 })
  }
})

test('subtitle deletion locks the owned version and refuses to cascade any media binding', async () => {
  const row = { id:19, file_id:7, author_id:7, type:'subtitle' }
  let bound = true, deletes = 0
  const tx = {
    async one(sql, args) {
      if (sql.includes('FROM user WHERE')) return { status:10 }
      assert.match(sql, / FOR UPDATE$/)
      if (sql.includes('FROM resource_subtitle')) {
        assert.match(sql, /WHERE subtitle_resource_id=\?/)
        assert.deepEqual(args, [19])
        return bound ? { media_resource_id:1 } : null
      }
      assert.match(sql, /FROM resource WHERE type='subtitle' AND author_id=\? AND id=\?/)
      assert.deepEqual(args, [7,'19'])
      return deletes ? null : row
    },
    async query(sql, args) {
      assert.equal(sql, 'DELETE FROM resource WHERE id=?')
      assert.deepEqual(args, [19])
      deletes++
      return { affectedRows:1 }
    },
  }
  const ctx = context({ params:{ id:'19' }, query:{ fileId:'7' },
    db:{ one:async () => ({ role:'admin' }), transaction:work => work(tx) } })
  const remove = routes['v1/subtitle/delete']
  await assert.rejects(remove({ ...ctx, query:{ fileId:'6' } }), { status:409, message:/版本/ })
  await assert.rejects(remove(ctx), { status:409, message:/先解除/ })
  assert.equal(deletes, 0)
  bound = false
  assert.deepEqual(await remove(ctx), { id:19 })
  await assert.rejects(remove(ctx), { status:404 })
  assert.equal(deletes, 1)
})

test('generic resource writes cannot delete a subtitle or turn it into ordinary media', async () => {
  const db = { transaction:work => work(db), one:async () => ({ id:19, author_id:7, type:'subtitle' }) }
  for (const route of ['v1/resource/delete','v1/resource/update']) {
    const ctx = context({ route, db, params:{ id:'19' }, body:{ type:'audio' } })
    await assert.rejects(routes[route](ctx), { status:403, message:/字幕资源接口/ })
  }
})

test('direct deletion checks file access before reporting a live reference', async () => {
  const row = { id: 19, user_id: 8, key: 'poster.jpg' }
  let deletes = 0, status
  const db = {
    transaction: work => work(db),
    one: async sql => {
      assert.match(sql, /FROM file WHERE id=\? FOR UPDATE$/)
      return row
    },
    query: async (sql, args) => {
      assert.match(sql, /^DELETE FROM file WHERE user_id=\? AND id IN \(\?\) AND NOT EXISTS/)
      assert.deepEqual(args, [7, [19]])
      deletes++
      return { affectedRows: 0 }
    }
  }
  const ctx = context({ db, params: { id: '19' }, status: n => { status = n },
    env: { DEPLOYMENT_MODE: 'local', LEGACY_RATE_LIMIT_STORAGE: 'yii-request' } })
  const remove = routes['v1/file/delete']
  await assert.rejects(remove(ctx), { status: 403 })
  row.user_id = 7
  row.key = 'subtitles/7/test.json'
  await assert.rejects(remove(ctx), { status: 403 })
  assert.equal(deletes, 0)
  row.key = 'poster.jpg'
  await assert.rejects(remove(ctx), { status: 409, message: '文件仍在使用，请先解除关联。' })
  assert.equal(deletes, 1)
  assert.equal(status, undefined)
})

test('file and resource fields preserve Yii visibility and nested selection', async () => {
  const original = { id: 2, user_id: 11, url: 'http://[ip]/file', created_at: 'now', key: 'test' }
  const ctx = context({ req: { headers: { host: '127.0.0.1:8081' } }, db: { one: async () => original } })
  assert.deepEqual(file(ctx, original), { id: 2, url: 'http://127.0.0.1/file', key: 'test' })
  assert.equal(file(ctx, { url: null }).url, '')
  assert.equal(file(context({ req: { headers: { host: 'localhost:8081' } } }), { url: null }).url, null)
  const model = { name: 'mesh', type: 'polygen', file_id: 2, info: '{}' }
  const out = await resource(ctx, model)
  assert.equal(JSON.parse(out.info).size.z, 1)
  assert.equal(out.image, null)
  assert.deepEqual(await resource(ctx, model, { fields: 'name,file.id' }), { name: 'mesh', file: { id: 2 } })
})

test('AR SLAM data supports old JSON wrappers and omits transient assets', () => {
  const model = { source: 'ar-slam-localization', provider: 'test', zipMd5: 'x', payload: 'omitted', zipName: null }
  const data = JSON.stringify(JSON.stringify(JSON.stringify(model)))
  assert.deepEqual(compactData(data, 8), { source: model.source, provider: 'test', zipMd5: 'x', thumbnailFileId: 8 })
  assert.equal(compactData('plain-text'), 'plain-text')
})

test('space writes match the develop JSON scalar and remain readable after a rename', async () => {
  const data = { source: 'ar-slam-localization', provider: '定位/模型', ignored: true }
  const compact = { source: data.source, provider: data.provider }
  let row
  const db = {
    transaction: fn => fn(db),
    one: async () => row,
    query: async (sql, [values]) => {
      if (sql.startsWith('SELECT id,user_id')) return [{ id: 42, user_id: 7 }]
      if (sql === 'SELECT id FROM user WHERE id IN (?) ORDER BY id FOR SHARE') {
        assert.deepEqual(values, [7])
        return [{ id:7 }]
      }
      assert.match(sql, /^(INSERT INTO|UPDATE) space SET /)
      row = { ...row, ...values, id: 1 }
      return { insertId: row.id }
    }
  }
  const ctx = context({ db, body: { name: 'Room', mesh_id: 42, data } })
  assert.deepEqual((await routes['v1/space/create'](ctx)).data, compact)
  const stored = JSON.stringify(JSON.stringify(compact))
  assert.equal(row.data, stored)
  ctx.params.id = row.id
  ctx.body = { name: 'Room 2' }
  assert.deepEqual((await routes['v1/space/update'](ctx)).data, compact)
  assert.equal(row.data, stored)
  assert.deepEqual((await routes['v1/space/view'](ctx)).data, compact)
  row.data = JSON.stringify(compact)
  assert.deepEqual((await routes['v1/space/view'](ctx)).data, compact)
  ctx.body = { data: { legacy: {} } }
  assert.deepEqual((await routes['v1/space/update'](ctx)).data, { legacy: [] })
  assert.equal(row.data, JSON.stringify('{"legacy":[]}'))
})

test('downloads preserve UTF-8 names and Yii ASCII fallback for older clients', async t => {
  const root = await scratch(t)
  await mkdir(join(root, 'store'))
  const headers = {}
  const ctx = context({
    env: { LOCAL_STORAGE_ROOT: root },
    req: { method: 'HEAD', headers: {} },
    res: { hasHeader: () => false, end() {} },
    header: (name, value) => { headers[name] = value }
  })
  for (const [key, fallback] of [
    ['图A片(1)项目.jpg', 'tuA pian (1) xiang mu.jpg'],
    ['法语 café 20%.ogg', 'fa yu cafe 20_.ogg'],
    ['测试 "图片".jpg', 'ce shi \\"tu pian\\".jpg'],
    ['plain.txt', 'plain.txt']
  ]) {
    await writeFile(join(root, 'store', key), 'bytes')
    ctx.params = { bucket: 'store', key }
    await routes['storage/file'](ctx)
    const encoded = encodeURIComponent(key.replaceAll('%', '')).replaceAll('(', '%28').replaceAll(')', '%29')
    assert.equal(headers['Content-Disposition'], 'inline; filename="' + fallback + '"' +
      (encoded === fallback ? '' : "; filename*=utf-8''" + encoded))
  }
})

test('storage sandboxes active or ambiguous bytes even with a media extension', async t => {
  const root = await scratch(t)
  await mkdir(join(root, 'store'))
  const id3 = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00')
  for (const [key, bytes, range] of [
    ['text.mp3', '<!doctype html><title>text</title>'],
    ['plain.mp3', 'console.log("text")'],
    ['tag.mp3', Buffer.concat([id3, Buffer.from('<html>text</html>')])],
    ['clip.mp3', Buffer.concat([id3, Buffer.from('plain text')]), 'bytes=10-'],
    ['active.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>']
  ]) {
    await writeFile(join(root, 'store', key), bytes)
    const headers = {}
    await routes['storage/file'](context({
      env: { LOCAL_STORAGE_ROOT: root }, params: { bucket: 'store', key },
      req: { method: 'HEAD', headers: { range } }, res: { hasHeader: () => false, end() {} },
      header: (name, value) => { headers[name] = value }
    }))
    assert.equal(headers['X-Content-Type-Options'], 'nosniff')
    assert.equal(headers['Content-Security-Policy'], 'sandbox')
  }
})

test('storage rejects traversal and symlinks, resumes by offset and verifies digest', async t => {
  const root = await scratch(t)
  const ctx = context()
  ctx.env.LOCAL_STORAGE_ROOT = root
  const md5 = createHash('md5').update('foobar').digest('hex')
  const upload = routes['v1/upload/file']
  const path = join(root, 'upload')
  ctx.files = { file: { path } }
  ctx.body = { filename: '片段 1.txt', md5, size: 6, upload_size: 3, block_size: 3, directory: 'test' }
  await writeFile(path, 'foo')
  assert.equal((await upload(ctx)).uploadedSize, 3)
  await writeFile(path, 'bar')
  ctx.body.upload_size = 6
  ctx.body.skip = 2
  await assert.rejects(upload(ctx), { status: 400, message: '上传分片偏移不匹配' })
  ctx.body.skip = 1
  const output = await upload(ctx)
  assert.equal(output.url, '/storage/store/test/%E7%89%87%E6%AE%B5%201.txt')
  assert.equal(await readFile(join(root, 'store', output.key), 'utf8'), 'foobar')
  ctx.params = { bucket: 'store', key: 'test/link' }
  await symlink(path, join(root, 'store/test/link'))
  await assert.rejects(routes['storage/file'](ctx), { status: 400 })
  ctx.params.key = '../upload'
  await assert.rejects(routes['storage/file'](ctx), { status: 400 })
  ctx.params.bucket = 'raw'
  await assert.rejects(routes['storage/file'](ctx), { status: 403 })
  ctx.req.method = 'HEAD'
  ctx.query = ctx.body
  const registrations = []
  ctx.db = { query: async (sql, args) => {
    assert.match(sql, /FROM file WHERE user_id=\? AND CAST\(file.key AS BINARY\) IN \(\?\) AND md5=\?/)
    assert.deepEqual(args.slice(0, 4), [7, [output.key, output.filename], output.md5, 0])
    return registrations
  } }
  await assert.rejects(upload(ctx), { status: 404 })
  registrations.push({ key: output.key, md5, url: output.url })
  assert.equal(await upload(ctx), null)
})

test('rejected upload attempts preserve the acknowledged prefix and the published file for a retry', async t => {
  const root = await scratch(t)
  await mkdir(join(root, 'store'))
  const target = join(root, 'store', 'movie.txt')
  await writeFile(target, 'published')
  const ctx = context()
  ctx.env.LOCAL_STORAGE_ROOT = root
  const md5 = createHash('md5').update('abcdefghijkl').digest('hex')
  const parts = join(root, 'temp/.parts/7')
  const path = join(root, 'incoming')
  ctx.files = { file: { path } }
  const send = async (chunk, skip, progress) => {
    await writeFile(path, chunk)
    ctx.body = { filename: 'movie.txt', md5, size: 12, block_size: 4, skip, upload_size: progress }
    return routes['v1/upload/file'](ctx)
  }
  assert.equal((await send('abcd', 0, 4)).uploadedSize, 4)
  const [name] = await readdir(parts)
  const part = join(parts, name)
  for (const [chunk, skip, progress] of [
    ['efg', 1, 8], ['efghi', 1, 8], ['', 1, 4], ['efgh', 1, 3], ['bad', 0, 4], ['baddefghijkl', 0, 12]
  ]) {
    await assert.rejects(send(chunk, skip, progress), { status: 400 })
    assert.equal(await readFile(part, 'utf8'), 'abcd')
  }
  assert.equal((await send('efgh', 1, 8)).uploadedSize, 8)
  for (const chunk of ['ijk', 'iJKL']) {
    await assert.rejects(send(chunk, 2, 12), { status: 400, message: '文件 MD5 校验失败' })
    assert.equal(await readFile(part, 'utf8'), 'abcdefgh')
    assert.equal(await readFile(target, 'utf8'), 'published')
  }
  assert.equal((await send('ijkl', 2, 12)).over, true)
  assert.equal(await readFile(target, 'utf8'), 'abcdefghijkl')
  await assert.rejects(readFile(part), { code: 'ENOENT' })
})

test('upload progress is isolated by bucket and key even for identical content from one account', async t => {
  const root = await scratch(t)
  const ctx = context()
  ctx.env.LOCAL_STORAGE_ROOT = root
  const md5 = createHash('md5').update('abcdef').digest('hex')
  const targets = [
    ['store', 'a', 'clip.txt'], ['store', 'b', 'clip.txt'],
    ['raw', 'a', 'clip.txt'], ['store', 'a', 'other.txt']
  ]
  const send = async ([bucket, directory, filename], skip) => {
    const path = join(root, 'incoming-' + skip)
    const body = { bucket, directory, filename, md5, size: 6, block_size: 3, skip, upload_size: (skip + 1) * 3 }
    return routes['v1/upload/file']({ ...ctx, body, files: { file: { path } } })
  }
  await writeFile(join(root, 'incoming-0'), 'abc')
  await writeFile(join(root, 'incoming-1'), 'def')
  await send(targets[0], 0)
  await assert.rejects(send(targets[1], 1), { status: 400 })
  await Promise.all(targets.slice(1).map(target => send(target, 0)))
  const finished = await Promise.all(targets.map(target => send(target, 1)))
  assert.ok(finished.every(result => result.over))
  for (const target of targets) assert.equal(await readFile(join(root, ...target), 'utf8'), 'abcdef')
  assert.deepEqual(await readdir(join(root, 'temp/.parts/7')), [])
})

test('upload HEAD matches the object path across full keys and older filename registrations', async t => {
  const root = await scratch(t)
  const filename = '图 1+.txt', md5 = createHash('md5').update('sample').digest('hex')
  const key = 'docs/' + filename
  const registrations = []
  const ctx = context({
    env: { LOCAL_STORAGE_ROOT: root, LOCAL_STORAGE_PUBLIC_BASE_URL: 'https://cdn.invalid/assets/' },
    req: { method: 'HEAD' }, query: { filename, md5, directory: 'docs' },
    db: { query: async () => registrations }, status: n => assert.equal(n, 204)
  })
  await mkdir(join(root, 'store/docs'), { recursive: true })
  await writeFile(join(root, 'store', key), 'sample')
  const head = () => routes['v1/upload/file'](ctx)
  const path = 'docs/' + encodeURIComponent(filename)
  for (const [registered, url] of [
    [filename, '/storage/store/other/' + filename],
    [filename, '/storage/raw/' + path],
    [key, 'https://cdn.invalid/assets/derived/' + path],
    [filename, '/api/storage/store/docs/invalid%'],
    [filename.toUpperCase(), '/storage/store/' + path]
  ]) {
    registrations.push({ key: registered, url, md5 })
  }
  await assert.rejects(head(), { status: 404 })
  for (const url of ['/storage/store/' + path, 'http://[ip]/api/storage/store/' + path,
    'https://cdn.invalid/assets/store/' + path + '?v=1#image']) {
    registrations.push({ key: filename, url, md5: md5.toUpperCase() })
    assert.equal(await head(), null)
    registrations.pop()
  }
  ctx.env.LOCAL_STORAGE_PUBLIC_BASE_URL = '/storage/media'
  registrations.length = 0
  registrations.push({ key, md5, url: '/storage/media/store/' + path })
  assert.equal(await head(), null)
  registrations.pop()
  registrations.push({ key, md5, url: null })
  assert.equal(await head(), null)
  ctx.db = { query: assert.fail }
  for (const invalid of ['', 'bad', '🌈']) {
    ctx.query.md5 = invalid
    await assert.rejects(head(), { status: 404 })
  }
})

test('subtitle SRT normalization preserves PHP bytes and detects changed files', async t => {
  const ctx = context()
  const srt = '\uFEFF2\r\n00:00:02.001 --> 00:00:03.002\r\nB\r\n\r\n1\r\n00:00:01,000 --> 00:00:03,000\r\n你好🌍\r\nA/B'
  const json = subtitleJson(parseSrt(ctx, srt))
  assert.equal(json, '{"version":1,"cues":[{"startMs":1000,"endMs":3000,"text":"你好🌍\\nA\\/B"},{"startMs":2001,"endMs":3002,"text":"B"}]}')
  for (const invalid of ['', '\ud800', '1\n00:00:00,100 --> 00:00:00,100\nA', 'a'.repeat(1048577)]) {
    assert.throws(() => parseSrt(ctx, invalid), { status: 422 })
  }
  const root = await scratch(t)
  ctx.env.LOCAL_STORAGE_ROOT = root
  ctx.files = { file: { path: join(root, 'incoming') } }
  ctx.db = { one: async () => ({}) }
  await writeFile(ctx.files.file.path, json)
  const md5 = createHash('md5').update(json).digest('hex')
  const filename = md5 + '.json'
  ctx.body = { directory: 'subtitles/7', md5, filename, size: Buffer.byteLength(json), upload_size: Buffer.byteLength(json) }
  const result = await routes['v1/upload/file'](ctx)
  const row = { key: filename, md5, url: result.url }
  assert.equal(await readSubtitle(ctx, 7, row, true), json)
  await assert.rejects(readSubtitle(ctx, 8, row), { status: 422 })
  await writeFile(join(root, 'store', result.key), 'changed')
  await assert.rejects(readSubtitle(ctx, 7, row), { status: 422 })
})

test('configured storage URLs preserve subtitle ownership, private buckets and file access checks', async t => {
  const root = await scratch(t)
  const json = '{"version":1,"cues":[]}'
  const md5 = createHash('md5').update(json).digest('hex')
  const key = md5 + '.json', path = 'subtitles/7/' + key
  const ctx = context({ req: { headers: { host: 'localhost' } } })
  ctx.env.LOCAL_STORAGE_ROOT = root
  ctx.env.DEPLOYMENT_MODE = 'local'
  ctx.env.LEGACY_RATE_LIMIT_STORAGE = 'yii-request'
  const db = {
    transaction: work => work(db),
    one: async sql => {
      assert.match(sql, /FROM auth_assignment/)
      return null
    },
    query: assert.fail
  }
  ctx.db = db
  for (const bucket of ['store', 'raw']) {
    await mkdir(join(root, bucket, 'subtitles/7'), { recursive: true })
    await writeFile(join(root, bucket, path), json)
  }
  for (const base of ['/storage', '/api/storage', '/storage/media', 'https://cdn.invalid/static']) {
    ctx.env.LOCAL_STORAGE_PUBLIC_BASE_URL = base + '/'
    const url = base + '/store/' + path
    const row = { key, md5, url: url + '?ts=1' }
    assert.equal(await readSubtitle(ctx, 7, row, true), json)
    assert.equal(publicUrl(ctx, 7, row), base.startsWith('/') ? 'http://localhost' + url : url)
    await assert.rejects(readSubtitle(ctx, 8, row), { status: 422 })
    const privateRow = { ...row, url: base + '/raw/' + path }
    assert.equal(publicUrl(ctx, 7, privateRow), null)
    assert.equal(await readSubtitle(ctx, 7, privateRow), json)
    await assert.rejects(readSubtitle(ctx, 7, privateRow, true), { status: 422 })
    assert.equal((await fillFileAttributes(ctx, { ...row })).size, Buffer.byteLength(json))
    ctx.body = { ...row, filename: key }
    await assert.rejects(routes['v1/file/create'](ctx), { status: 403 })
  }
})

test('local storage disables STS, cloud requests are scoped by bucket and subtitle owner', async () => {
  const ctx = context({ db: { one: async () => ({}) } })
  assert.equal((await routes['v1/tencent-cloud/token'](ctx)).code, 'FEATURE_DISABLED')
  ctx.env.FILE_STORAGE_DRIVER = 'cos'
  const config = { bucket: 'demo-1250000000', region: 'ap-nanjing' }
  const policy = await tokenPolicy(ctx, config, true)
  assert.deepEqual(policy.statement[1].action, ['name/cos:*'])
  assert.equal(policy.statement[1].effect, 'deny')
  ctx.query.key = 'subtitles/7/' + 'a'.repeat(32) + '.json'
  const scoped = await tokenPolicy(ctx, config, false)
  assert.ok(scoped.statement[0].resource[0].endsWith('/demo/' + ctx.query.key))
  ctx.user.authContext = { auth_method: 'device_sn', device_sn_id: 3 }
  await assert.rejects(tokenPolicy(ctx, config, false), { status: 403 })
  ctx.user = { id: 8, status: 10 }
  await assert.rejects(tokenPolicy(ctx, config, false), { status: 403 })
  ctx.query.bucket = 'unconfigured-0000001'
  await assert.rejects(routes['v1/tencent-cloud/token'](ctx), { status: 400 })
})

test('legacy COS subtitle links have a five-minute scope and do not expose private objects as public', async () => {
  const ctx = context()
  Object.assign(ctx.env, {
    SECRET_ID: 'synthetic', SECRET_KEY: 'test-only',
    COS_BUCKETS_PRIVATE_BUCKET: 'fixture-1250000000', COS_BUCKETS_PRIVATE_REGION: 'ap-nanjing'
  })
  const md5 = 'a'.repeat(32)
  const row = { md5, key: md5 + '.json', url: 'https://fixture-1250000000.cos.ap-nanjing.myqcloud.com/subtitles/7/' + md5 + '.json' }
  assert.equal(publicUrl(ctx, 7, row), null)
  const url = new URL(await signedDownloadUrl(ctx, 7, row))
  const params = url.searchParams
  const signing = params.has('sign') ? new URLSearchParams(params.get('sign')) : params
  const [start, expiry] = signing.get('q-sign-time').split(';').map(Number)
  assert.equal(expiry - start, 300)
  assert.equal(params.get('response-cache-control'), 'private, no-store')
  await assert.rejects(signedDownloadUrl(ctx, 8, row), { status: 422 })
})

test('scene copy names normalize valid historical suffixes and respect Unicode length', () => {
  const ts = '_2026-12-20_10-10-10'
  assert.equal(importName('  组件 - Copy_2026-06-30_11-00-05 - 副本（副本 2026-09-11 15:15:26） - コピー  ', ts), '组件' + ts)
  assert.equal(importName('组件_2026-02-29_11-00-05', ts), '组件_2026-02-29_11-00-05' + ts)
  assert.equal(importName('x_2024-02-29_11-00-05（副本 2026-09-11 15:15:26）'), 'x_2024-02-29_11-00-05')
  assert.equal(importName('🧱'.repeat(260), ts), '🧱'.repeat(235) + ts)
  assert.throws(() => importName('（副本 2026-09-11 15:15:26）', ts))
  const data = { meta_id: '5', nested: [{ resource: 8 }, { resource: '8' }] }
  assert.deepEqual(remap(data, new Map([['8', 3]]), new Map([['5', 9]])), { meta_id: 9, nested: [{ resource: 3 }, { resource: '8' }] })
})

test('scene-package reads only scene.json and checks version before any database writes', async t => {
  const path = join(await scratch(t), 'archive')
  const ctx = context({ files: { file: { path } } })
  const zip = new AdmZip()
  zip.addFile('bad.json', Buffer.from('{}'))
  await writeFile(path, zip.toBuffer())
  await assert.rejects(parseZip(ctx), { status: 400, message: 'ZIP file does not contain scene.json' })
  const data = { verse: { name: 'test', uuid: 'uuid', data: null, version: 9 } }
  zip.addFile('scene.json', Buffer.from(JSON.stringify(data)))
  await writeFile(path, zip.toBuffer())
  assert.deepEqual(await parseZip(ctx), data)
  await assert.rejects(routes['v1/scene-package/import-zip'](ctx), { status: 400, message: /Version mismatch/ })
})

test('campus role matrix, organization boundaries, batch filtering and clear confirmation', async () => {
  const ctx = context()
  const actor = { id: 42, roles: ['manager'] }
  ctx.user = actor
  ctx.body = { organization_id: 8 }
  const preview = routes['v1/plugin-campus/clear-content-preview']
  const clear = routes['v1/plugin-campus/clear-content']
  ctx.db = { one: async sql => sql.includes('user_organization') ? null : {} }
  assert.equal((await preview(ctx)).message, '不能管理非本组织账号')
  ctx.db.one = async () => ({})
  const users = [{ id: 4, username: 'student' }, { id: 5, username: 'manager' }, { id: 6, username: 'root' }]
  const roles = [{ user_id: '4', name: 'user' }, { user_id: '5', name: 'manager' }, { user_id: '6', name: 'root' }]
  ctx.db.query = async sql => {
    if (sql.includes('auth_assignment')) return roles
    return sql.startsWith('SELECT DISTINCT') ? users : []
  }
  const batch = (await preview(ctx)).data
  assert.equal(batch.user_count, 1)
  assert.equal(batch.targets[0].user_id, 4)
  assert.equal(batch.skipped_count, 1)
  assert.equal(batch.skipped_targets[0].user_id, 5)
  assert.equal((await clear(ctx)).message, '清空资源和场景必须传入 confirm=true')
  ctx.body.user_ids = '[6]'
  assert.equal((await clear(ctx)).code, 2003)
  ctx.body.user_ids = '4,5'
  ctx.body.operation_scope = 'single'
  assert.equal((await preview(ctx)).data.user_count, 1)
  ctx.body.user_ids = [5]
  assert.equal((await preview(ctx)).data.targets[0].user_id, 5)
})

test('campus listing paginates manageable users and returns their primary role and full role list', async () => {
  const users = [{ id: 1, username: 'A' }, { id: 3, username: 'B' }, { id: 2, username: 'C' }]
  const roles = [
    { user_id: 1, name: 'root' }, { user_id: 3, name: 'user' },
    { user_id: 2, name: 'user' }, { user_id: 2, name: 'manager' }
  ]
  const counts = { verse_count: 1, resource_count: 2, meta_count: 3 }
  const ctx = context({
    user: { id: 7, roles: ['admin'] }, query: { organization_id: 8, page: '2', 'per-page': '1' },
    db: {
      one: async () => ({}),
      query: async sql => {
        if (sql.includes('auth_assignment')) return roles
        if (sql.startsWith('SELECT DISTINCT')) return users
        if (sql.includes('FROM organization o')) return [{ user_id: 2, id: 8, name: 'school', title: 'School' }]
        return Object.entries(counts).map(([metric, amount]) => ({ author_id: 2, metric, amount }))
      }
    }
  })
  assert.deepEqual(await routes['v1/plugin-campus/users'](ctx), {
    code: 0, message: 'ok', pagination: { total: 2, page: 2, pageSize: 1 },
    data: [{ ...users[2], roles: ['user', 'manager'], primary_role: 'manager', organizations: [{ id: 8, name: 'school', title: 'School' }], content_counts: counts }]
  })
})

test('campus selection rejects an absent target before validating confirmation or writing', async () => {
  const statuses = []
  const ctx = context({
    user: { id: 7, roles: ['root'] }, status: value => statuses.push(value),
    body: { organization_id: '02', user_ids: '4,3,9' },
    db: {
      one: async () => ({}),
      query: async sql => sql.includes('auth_assignment') ? [{ user_id: 4, name: 'manager' }] : [{ id: 4 }]
    }
  })
  const clear = routes['v1/plugin-campus/clear-content']
  assert.deepEqual(await clear(ctx), { code: 2003, message: '存在不可管理的目标账号', data: { user_id: 3 } })
  Object.assign(ctx.body, { user_ids: ['04', 4], operation_scope: ' BULK ' })
  assert.deepEqual(await clear(ctx), { code: 4221, message: '统一操作没有可操作的普通用户' })
  assert.deepEqual(statuses, [403, 422])
})

test('campus batch rechecks the actor and target roles inside each account transaction', async () => {
  const ctx = context({
    user: { id: 7, roles: ['admin'] }, body: { organization_id: 2, user_ids: [4, 5], confirm: true }
  })
  const users = [{ id: 4, username: 'alice' }, { id: 5, username: 'bob' }]
  const locked = []
  const reads = []
  ctx.db = {
    one: async () => ({}),
    query: async sql => sql.includes('auth_assignment') ? users.map(({ id }) => ({ user_id: id, name: 'user' })) : users,
    transaction: async run => {
      let target
      return run({
        one: async (sql, [id]) => {
          target = id
          locked.push([id, sql.endsWith('FOR UPDATE')])
          return { id }
        },
        query: async (sql, [id]) => {
          reads.push(id)
          // The first target was promoted. The actor lost their role before the second update.
          return [{ item_name: target === 4 ? (id === '7' ? 'admin' : 'manager') : 'user' }]
        }
      })
    }
  }
  const { data } = await routes['v1/plugin-campus/clear-content'](ctx)
  assert.deepEqual(locked, [[4, true], [5, true]])
  assert.deepEqual(reads, ['4', '7', '5', '7'])
  assert.deepEqual(data.results, users.map(({ id, username }) =>
    ({ user_id: id, username, success: false, message: '清空失败', error: '清空失败' })))
})

test('campus upload enforces metadata and actual picture contents before writing', async t => {
  const { campusUpload } = await import('../src/assets/campus-upload.js')
  const md5 = 'a'.repeat(32)
  const file = { key: 'picture/' + md5 + '.png', filename: 'test.png', md5, size: 10, url: '/storage/test' }
  const ctx = context({ files: {}, body: { file } })
  assert.equal((await campusUpload(ctx)).type, 'picture')
  file.filename = 'test.html.png'
  await assert.rejects(campusUpload(ctx), { status: 400, message: '资源文件不允许使用多重扩展名' })
  file.filename = 'test.mp4'
  await assert.rejects(campusUpload(ctx), { status: 400, message: '资源文件扩展名与存储 key 不一致' })
  const path = join(await scratch(t), 'incoming')
  await writeFile(path, 'not an image')
  ctx.files.file = { path, name: 'picture.png', type: 'image/png', size: 12 }
  await assert.rejects(campusUpload(ctx), { status: 400, message: '图片内容与文件类型不匹配' })
})

test('scene package rejects oversized file metadata before issuing any SQL', async () => {
  const ctx = context({ db: {
    one: () => assert.fail('unexpected SQL'), query: () => assert.fail('unexpected SQL'),
  } })
  const verse = { name: '示例', uuid: 'old-verse-id', data: {}, version: 1 }
  const file = { filename:'图.png', key:'image.png', url:'/storage/store/image.png', size:230 }
  for (const [field, value] of [['filename','图'.repeat(256)], ['key','a'.repeat(256)], ['size','1.5'], ['url','/'.repeat(256)]]) {
    const data = { verse, resources: [{ name:'图片', type:'picture', file:{ ...file, [field]:value } }] }
    await assert.rejects(validatePackage(ctx, data), e => e.status === 400 && e.message.includes('file.' + field))
  }
  await assert.rejects(validatePackage(ctx, { verse:{...verse, description:'a'.repeat(256)} }),
    e => e.status === 400 && e.message.includes('verse.description'))
})
