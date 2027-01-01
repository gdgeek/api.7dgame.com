import { createHash, randomUUID } from 'node:crypto'
import { stat, readFile } from 'node:fs/promises'
import { containsPattern } from '../sql-pattern.js'
import { decoded } from './models.js'
import { requireManagement, subtitlesEnabled } from './access.js'
import { downloadRange, storagePath, storageUrl } from './storage.js'
import { storageAddress } from './storage-address.js'
import { buckets, credentials } from './cloud.js'
import { currentSnapshot } from '../scenes/snapshots.js'
import { viewable } from '../scenes/models.js'

const digest = value => createHash('md5').update(value).digest('hex')
const timestamp = '(\\d{2,3}):([0-5]\\d):([0-5]\\d)[,.](\\d{3})'
const timecode = new RegExp('^' + timestamp + '[ \\t]*-->[ \\t]*' + timestamp + '$')
const ms = (parts, i) => (Number(parts[i]) * 3600 + Number(parts[i + 1]) * 60 + Number(parts[i + 2])) * 1000 + Number(parts[i + 3])
const trim = value => value.replace(/^[ \t\r\n\v\0]+|[ \t\r\n\v\0]+$/g, '')

export function parseSrt(ctx, srt) {
  if (typeof srt !== 'string' || !srt.isWellFormed() || Buffer.byteLength(srt) > 1048576) {
    ctx.error(422, '请选择 1 MiB 以内的 UTF-8 SRT 文件。')
  }
  const blocks = trim(srt.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')).split(/\n(?:[ \t]*\n)+/, 10001)
  if (blocks.length > 10000) ctx.error(422, '字幕最多支持 10,000 条。')
  return blocks.map((block, i) => {
    const lines = block.split('\n')
    const index = /^\d+$/.test(trim(lines[0])) ? 1 : 0
    const text = trim(lines.slice(index + 1).join('\n'))
    const parts = timecode.exec(trim(lines[index] ?? ''))
    if (!parts || !text) ctx.error(422, '第 ' + (i + 1) + ' 条字幕缺少有效时间码或正文。')
    const startMs = ms(parts, 1)
    const endMs = ms(parts, 5)
    if (endMs <= startMs) ctx.error(422, '第 ' + (i + 1) + ' 条字幕的结束时间必须晚于开始时间。')
    return { startMs, endMs, text }
  }).sort((a, b) => a.startMs - b.startMs)
}

// Match PHP JSON_UNESCAPED_UNICODE byte-for-byte for content-addressed files.
export const subtitleJson = cues => JSON.stringify({ version: 1, cues })
  .replaceAll('/', '\\/').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')

const cosHost = config => config.bucket + '.cos.' + config.region + '.myqcloud.com'
function location(ctx, owner, file) {
  const prefix = 'subtitles/' + owner + '/'
  if (!/^[a-f0-9]{32}$/.test(file.md5)) ctx.error(422, '字幕文件记录与 JSON 内容不匹配。')
  if (!file.url && file.key.startsWith(prefix) && /^[a-f0-9-]{36}\.json$/.test(file.key.slice(prefix.length))) {
    return { bucket: 'raw', key: file.key }
  }
  if (file.key !== file.md5 + '.json') ctx.error(422, '字幕文件记录与 JSON 内容不匹配。')
  const key = prefix + file.key
  const { url, bucket: localBucket, key: localKey, malformed } = storageAddress(ctx.env, file.url)
  if (!malformed && ['store', 'raw'].includes(localBucket) && localKey === key) return { bucket: localBucket, key }
  for (const [bucket, config] of Object.entries(buckets(ctx.env))) {
    if (config.bucket && config.region && url?.hostname === cosHost(config) && url.pathname === '/' + key) {
      return { bucket, key, config }
    }
  }
  ctx.error(422, '字幕文件必须来自素材库的字幕上传目录。')
}

export function publicUrl(ctx, owner, file) {
  const { bucket, key, config } = location(ctx, owner, file)
  if (bucket === 'public') return 'https://' + cosHost(config) + '/' + key
  if (bucket !== 'store') return null
  const url = storageUrl(ctx, bucket, key)
  if (!url.startsWith('/')) return url
  const protocol = ctx.req.socket?.encrypted || ctx.req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'
  return protocol + '://' + ctx.req.headers.host + url
}

async function cos(ctx, { config, key }, method, options) {
  const { secretId, secretKey } = credentials(ctx)
  const { default: COS } = await import('cos-nodejs-sdk-v5')
  const client = new COS({ SecretId: secretId, SecretKey: secretKey, Protocol: 'https:' })
  return new Promise((resolve, reject) => {
    client[method]({ Bucket: config.bucket, Region: config.region, Key: key, ...options },
      (err, result) => err ? reject(err) : resolve(result))
  })
}

export async function signedDownloadUrl(ctx, owner, file) {
  const target = location(ctx, owner, file)
  if (target.bucket !== 'private') return null
  const result = await cos(ctx, target, 'getObjectUrl', {
    Method: 'GET', Sign: true, Expires: 300, Query: { 'response-cache-control': 'private, no-store' }
  })
  return result.Url
}

export async function readSubtitle(ctx, owner, file, requirePublic = false) {
  const target = location(ctx, owner, file)
  if (requirePublic && !['store', 'public'].includes(target.bucket)) ctx.error(422, '请将字幕文件上传至公共素材桶。')
  let bytes
  if (target.config) {
    bytes = (await cos(ctx, target, 'getObject', { Range: 'bytes=0-4194304' })).Body
  } else {
    const path = await storagePath(ctx, target.bucket, target.key)
    const info = await stat(path, { throwIfNoEntry: false })
    if (info?.isFile() && info.size <= 4194304) bytes = await readFile(path)
  }
  if (!bytes || bytes.length > 4194304 || digest(bytes) !== file.md5) ctx.error(422, '字幕文件不存在或内容校验失败。')
  return bytes.toString('utf8')
}

async function snapshotFile(ctx) {
  const { verseId, fileId } = ctx.params
  ctx.header('Cache-Control', 'private, no-store')
  if (!subtitlesEnabled(ctx.env)) ctx.error(404, '')
  const snapshot = await currentSnapshot(ctx.db, verseId, { resources:true })
  if (!snapshot || !await viewable(ctx, await ctx.db.one('SELECT * FROM verse WHERE id=?', [verseId]))) ctx.error(404, '')
  const resources = decoded(snapshot.resources, 2)
  const captured = Object.values(resources ?? {}).find(r =>
    r?.type === 'subtitle' && Number(r.file?.id) === Number(fileId))?.file
  if (!captured) ctx.error(404, '')
  const file = await ctx.db.one('SELECT * FROM file WHERE id=?', [fileId])
  if (!file || file.md5 !== captured.md5 || ![file.key, file.md5 + '.json'].includes(captured.key)) ctx.error(404, '')
  const url = publicUrl(ctx, file.user_id, file) ?? await signedDownloadUrl(ctx, file.user_id, file)
  if (url) {
    ctx.status(302)
    ctx.header('Location', url)
    return null
  }
  const json = Buffer.from(await readSubtitle(ctx, file.user_id, file))
  const range = downloadRange(ctx, json.length)
  if (!range) ctx.error(416, '', { name: 'Requested range unsatisfiable' })
  ctx.header('Content-Disposition', 'inline; filename="' + file.md5 + '.json"')
  ctx.header('Content-Type', 'application/json')
  return json.subarray(range.start, range.end + 1)
}

const summary = row => ({
  id: Number(row.id), fileId: Number(row.file_id), name: row.name,
  createdAt: row.created_at, info: decoded(row.info, 2)
})

async function owned(ctx, id, lock = false) {
  const sql = "SELECT * FROM resource WHERE type='subtitle' AND author_id=? AND id=?"
  const row = await ctx.db.one(sql + (lock ? ' FOR UPDATE' : ''), [ctx.user.id, id])
  if (!row) ctx.error(404, '字幕资源不存在。')
  return row
}

async function ownedFile(ctx, id) {
  const file = await ctx.db.one('SELECT file.key,md5,url FROM file WHERE user_id=? AND id=?', [ctx.user.id, id])
  if (!file) ctx.error(422, '请选择已上传的本人字幕文件。')
  return file
}

async function listing(ctx) {
  const page = Math.max(1, Math.min(100000000, parseInt(ctx.query.page, 10) || 1))
  const search = String(ctx.query.search ?? '').trim()
  const where = " FROM resource WHERE type='subtitle' AND author_id=?" + (search ? ' AND name LIKE ?' : '')
  const args = [ctx.user.id]
  if (search) args.push(containsPattern(search))
  const { total } = await ctx.db.one('SELECT COUNT(*) AS total' + where, args)
  const rows = await ctx.db.query('SELECT *' + where + ' ORDER BY id DESC LIMIT 20 OFFSET ?', [...args, (page - 1) * 20])
  return { items: rows.map(summary), total: Number(total) }
}

async function view(ctx) {
  const row = await owned(ctx, ctx.params.id)
  const file = await ownedFile(ctx, row.file_id)
  const { cues } = JSON.parse(await readSubtitle(ctx, ctx.user.id, file))
  return { ...summary(row), cues }
}

function bindingId(ctx, field) {
  const value = ctx.body[field]
  if (value !== null && (!Number.isSafeInteger(value) || value < 1)) ctx.error(422, field + ' 必须是正整数或 null。')
  return value
}

async function save(ctx, id) {
  const { db, body, user } = ctx
  const row = id ? await owned(ctx, id) : null
  if (row && body.fileId !== Number(row.file_id)) ctx.error(409, '字幕已被其他窗口修改。请保留草稿，重新打开最新版本后再保存。')
  const name = typeof body.name === 'string' ? trim(body.name) : ''
  if (!name || name.length > 255 || /[\x00-\x1f\uD800-\uDFFF]/.test(name)) {
    ctx.error(422, '请输入 1 至 255 字的素材名称，名称暂不支持表情符号或控制字符。')
  }
  const cues = parseSrt(ctx, body.srt)
  const fileId = bindingId(ctx, 'uploadedFileId')
  if (!fileId) ctx.error(422, '请先上传字幕 JSON 文件。')
  const file = await ownedFile(ctx, fileId)
  const json = subtitleJson(cues)
  if (file.key !== digest(json) + '.json' || await readSubtitle(ctx, user.id, file, true) !== json) {
    ctx.error(422, '已上传文件与字幕内容不匹配。')
  }
  const info = JSON.stringify({ cueCount: cues.length, durationMs: Math.max(...cues.map(c => c.endMs)) })
  if (row) {
    const result = await db.query("UPDATE resource SET name=?,file_id=?,updater_id=?,info=? WHERE id=? AND type='subtitle' AND author_id=? AND file_id=?",
      [name, fileId, user.id, info, id, user.id, row.file_id])
    if (!result.affectedRows && (fileId !== Number(row.file_id) || row.name !== name)) ctx.error(409, '字幕版本已更新，请重新打开。')
  } else {
    const result = await db.query("INSERT INTO resource (name,file_id,updater_id,info,type,author_id,uuid) VALUES (?,?,?,?,'subtitle',?,?)",
      [name, fileId, user.id, info, user.id, randomUUID()])
    id = result.insertId
    ctx.status(201)
  }
  return { ...summary(await owned(ctx, id)), cues }
}

async function remove(ctx) {
  const { db, query: { fileId } } = ctx
  if (typeof fileId !== 'string' || !/^[1-9]\d*$/.test(fileId) || !Number.isSafeInteger(Number(fileId))) {
    ctx.error(422, 'fileId 必须是正整数。')
  }
  // Lock the FK parent before checking for links. A concurrent bind must
  // either be visible to this locking read or wait for deletion to finish.
  const row = await owned(ctx, ctx.params.id, true)
  if (Number(fileId) !== Number(row.file_id)) ctx.error(409, '字幕版本已更新，请刷新后再删除。')
  if (await db.one('SELECT 1 FROM resource_subtitle WHERE subtitle_resource_id=? LIMIT 1 FOR UPDATE', [row.id])) {
    ctx.error(409, '字幕仍绑定音频或视频，请先解除所有绑定再删除。')
  }
  // Published snapshots can still refer to the file after unbinding.
  await db.query('DELETE FROM resource WHERE id=?', [row.id])
  return { id: Number(row.id) }
}

async function binding(ctx, action) {
  const { db, params: { id }, user } = ctx
  const sql = "SELECT id FROM resource WHERE id=? AND author_id=? AND type IN ('audio','video')"
  if (!await db.one(sql + (action === 'binding' ? '' : ' FOR UPDATE'), [id, user.id])) ctx.error(404, '音频或视频素材不存在。')
  const target = action === 'set-binding' ? bindingId(ctx, 'subtitleResourceId') : null
  const previous = action === 'binding' ? null : bindingId(ctx, 'previousSubtitleResourceId')
  const current = await db.one("SELECT r.id,r.name FROM resource r JOIN resource_subtitle s ON s.subtitle_resource_id=r.id WHERE s.media_resource_id=? AND r.type='subtitle' AND r.author_id=?",
    [id, user.id]) ?? null
  const currentId = current?.id ?? null
  if (action === 'binding' || (action === 'set-binding' && currentId === target)) return { subtitle: current }
  if (currentId !== previous) ctx.error(409, '字幕绑定已被其他窗口修改，请查看最新绑定后再操作。')
  if (action === 'set-binding' && !target) {
    await db.query('DELETE FROM resource_subtitle WHERE media_resource_id=?', [id])
    return { subtitle: null }
  }
  const asset = action === 'upload-bound' ? await save(ctx, null) : await owned(ctx, target, true)
  await db.query('INSERT INTO resource_subtitle (media_resource_id,subtitle_resource_id) VALUES (?,?) ON DUPLICATE KEY UPDATE subtitle_resource_id=?',
    [id, asset.id, asset.id])
  return { subtitle: { id: asset.id, name: asset.name } }
}

const actions = {
  prepare: ctx => ({ json: subtitleJson(parseSrt(ctx, ctx.body.srt)), directory: 'subtitles/' + ctx.user.id }),
  index: listing, view, create: ctx => save(ctx, null), update: ctx => save(ctx, ctx.params.id), delete: remove,
  binding, 'set-binding': binding, 'upload-bound': binding
}

export const subtitleRoutes = { 'v1/subtitle/snapshot-file': snapshotFile }
for (const [action, handler] of Object.entries(actions)) {
  subtitleRoutes['v1/subtitle/' + action] = async ctx => {
    ctx.header('Cache-Control', 'private, no-store')
    await requireManagement(ctx)
    return ctx.db.transaction(async db => {
      const account = await db.one('SELECT status FROM user WHERE id=? FOR UPDATE', [ctx.user.id])
      if (Number(account?.status) !== 10) ctx.error(403, '当前账号无法管理字幕资源。')
      return handler({ ...ctx, db }, action)
    })
  }
}
