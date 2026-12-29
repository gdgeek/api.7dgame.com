import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { basename, extname } from 'node:path'
import { initializationProblem } from './initialization.js'
import { error } from '../http.js'
import { isEncodableJson } from '../mysql-json.js'
import { columnTextError } from '../mysql-text.js'
import { prepareCampusFile } from './campus-storage.js'
import { storageUrl } from './storage.js'
import { assertFields } from './validation.js'

const extensions = {
  polygen: ['glb', 'gltf', 'fbx', 'obj', 'stl'], voxel: ['vox'], picture: ['jpg', 'jpeg', 'png', 'gif', 'webp'],
  video: ['mp4', 'webm', 'mov'], audio: ['mp3', 'wav', 'ogg', 'm4a'], particle: ['json'],
  file: ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'txt', 'md', 'csv', 'zip', 'rar', '7z']
}
const dangerous = new Set(('app apk asp aspx bat bash cgi cmd com css deb dll dmg dylib exe fish htm html ipa jar js jsp ' +
  'jspx mjs msi phar php phtml pl pkg ps1 py rb rpm scr sh so svg swf vbs xhtml xml zsh').split(' '))
const forbiddenTypes = new Set([
  'application/ecmascript', 'application/javascript', 'application/x-httpd-php', 'application/x-msdownload',
  'application/x-php', 'application/x-sh', 'application/xhtml+xml', 'image/svg+xml',
  'text/css', 'text/html', 'text/javascript', 'text/xml'
])

const extension = name => extname(name).slice(1).toLowerCase()

// Like mb_strcut, Buffer.write stops before the first incomplete character.
function limit(ctx, value, message) {
  if (!value.isWellFormed()) ctx.error(400, message)
  if (Buffer.byteLength(value) <= 255) return value
  const bytes = Buffer.alloc(255)
  const end = bytes.write(value)
  return bytes.toString('utf8', 0, end)
}

function filename(ctx, value) {
  const result = String(value ?? '').trim()
  if (!result || /[\x00-\x1f\x7f/\\]|\.\./.test(result)) ctx.error(400, '非法文件名')
  return limit(ctx, result, '非法文件名')
}

function kind(ctx, name, upload) {
  const ext = extension(name)
  const explicit = String(ctx.body.type ?? '').trim().toLowerCase()
  if (explicit) {
    if (!Object.hasOwn(extensions, explicit)) ctx.error(400, '非法资源类型')
    return explicit
  }
  if (upload) {
    const mime = String(upload.type).toLowerCase().split('/')[0]
    if (mime === 'image') return 'picture'
    if (mime === 'audio' || mime === 'video') return mime
    if (ext === 'vox') return 'voxel'
    return extensions.polygen.includes(ext) ? 'polygen' : 'file'
  }
  return Object.keys(extensions).find(type => extensions[type].includes(ext)) || 'file'
}

function check(ctx, name, type, size, key, md5) {
  if (!Number.isSafeInteger(size) || size <= 0) ctx.error(400, '非法文件大小')
  if (size > 209715200) ctx.error(400, '资源文件不能超过 200MB')
  if (key && !/^[a-f0-9]{32}$/.test(md5)) ctx.error(400, '非法 MD5')
  if (basename(name, extname(name)).includes('.')) ctx.error(400, '资源文件不允许使用多重扩展名')
  const ext = extension(name)
  if (!ext || (key && !extension(key))) ctx.error(400, '资源文件必须包含扩展名')
  if (key && extension(key) !== ext) ctx.error(400, '资源文件扩展名与存储 key 不一致')
  if (key && basename(key) !== md5 + '.' + ext) ctx.error(400, '资源存储 key 必须使用 md5 和扩展名')
  if (dangerous.has(ext)) ctx.error(400, '不支持的资源文件类型')
  if (!extensions[type].includes(ext)) ctx.error(400, '资源文件类型与资源分类不匹配')
}

function mime(ctx, value) {
  const type = String(value ?? '').trim().toLowerCase()
  if (forbiddenTypes.has(type)) ctx.error(400, '不支持的资源文件类型')
  return limit(ctx, type || 'application/octet-stream', '不支持的资源文件类型')
}

function metadata(ctx, input, thumbnail = false) {
  const key = String(input.key ?? '').trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^\//, '')
  if (/[\x00-\x1f\x7f]/.test(key) || key.split('/').some(k => !k || k === '.' || k === '..')) ctx.error(400, '非法资源存储 key')
  if (Buffer.byteLength(key) > 255) ctx.error(400, '资源存储 key 过长')
  const name = filename(ctx, input.filename ?? basename(key))
  const md5 = String(input.md5 ?? '').trim().toLowerCase()
  if (!['string', 'number'].includes(typeof input.size) || !/^\d+$/.test(input.size) || +input.size < 1) {
    ctx.error(400, thumbnail ? '非法缩略图大小' : '非法文件大小')
  }
  const type = thumbnail ? 'picture' : kind(ctx, name)
  check(ctx, name, type, Number(input.size), key, md5)
  const url = typeof input.url === 'string' ? input.url.trim() : ''
  if (!url || /[\x00-\x1f\x7f]/.test(url)) ctx.error(400, '缺少资源文件 URL')
  const contentType = mime(ctx, input.mime_type ?? (thumbnail ? 'image/png' : input.type_mime))
  const file = { key, url, filename: name, size: +input.size, md5, type: contentType }
  assertFields(ctx, thumbnail ? 'image' : 'file', file)
  return { file, type }
}

function picture(bytes) {
  return bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ||
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ||
    ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString()) ||
    (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP')
}

async function multipart(ctx, upload) {
  const name = filename(ctx, ctx.body.filename ?? upload.name)
  const type = kind(ctx, name, upload)
  check(ctx, name, type, upload.size)
  const contentType = mime(ctx, upload.type)
  if (type === 'picture' && upload.type && !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(contentType)) {
    ctx.error(400, '图片文件类型不合法')
  }
  const hash = createHash('md5')
  let first
  for await (const chunk of createReadStream(upload.path)) {
    first ??= chunk
    hash.update(chunk)
  }
  if (type === 'picture' && !picture(first ?? Buffer.alloc(0))) ctx.error(400, '图片内容与文件类型不匹配')
  const md5 = hash.digest('hex')
  const key = type + '/' + md5 + '.' + extension(name)
  const file = { key, url: storageUrl(ctx, 'store', key), filename: name, size: upload.size, md5, type: contentType }
  assertFields(ctx, 'file', file)
  return { type, file, publish: await prepareCampusFile(ctx, upload.path, key) }
}

export async function campusUpload(ctx) {
  let info = ctx.body.info
  if (info === '' || info == null) info = null
  else {
    if (!isEncodableJson(info)) ctx.error(400, '资源说明格式不合法')
    info = typeof info === 'object' ? JSON.stringify(info).replaceAll('/', '\\/') : String(info)
    if (Buffer.byteLength(info) > 16384) ctx.error(400, '资源说明过长')
  }
  const input = { ...ctx.body, ...(typeof ctx.body.file === 'object' && ctx.body.file) }
  const title = ctx.body.name == null ? null : limit(ctx, String(ctx.body.name).trim() || '未命名资源', '非法资源名')
  const { type, file, publish } = ctx.files.file ? await multipart(ctx, ctx.files.file) : metadata(ctx, input)
  const name = title ?? (basename(file.filename, extname(file.filename)).trim() || '未命名资源')
  let image
  if (!ctx.files.file && input.image && !(typeof input.image === 'object' && !Object.keys(input.image).length)) {
    if (typeof input.image !== 'object') ctx.error(400, '缩略图信息格式不合法')
    image = metadata(ctx, input.image, true).file
  }
  return { type, name, file, image, info, publish, checks: new Map() }
}

export async function assignResource(db, id, upload) {
  const { type, name, file, image, info, checks = new Map() } = upload
  const problem = initializationProblem(type, info)
  if (problem) error(422, '创建资源记录失败: ' + JSON.stringify({ info: [problem.message] }))
  // The batch shares immutable metadata, but each recipient may already own
  // a file. Check newly inserted fields only after the per-owner lookup.
  async function validate(path, row, fields) {
    const table = path === 'image' ? 'file' : path
    for (const field of fields) {
      const key = path + '.' + field
      if (!checks.has(key)) checks.set(key, await columnTextError(db, table, field, row[field]))
      if (checks.get(key)) error(422, key + checks.get(key))
    }
  }
  async function ensure(row) {
    const path = row === image ? 'image' : 'file'
    await validate(path, row, ['key'])
    const previous = await db.one('SELECT id FROM file WHERE user_id=? AND file.key=? ORDER BY id DESC LIMIT 1', [id, row.key])
    if (previous) return previous.id
    await validate(path, row, ['filename', 'type', 'url'])
    return (await db.query('INSERT INTO file SET ?', [{ ...row, user_id: id }])).insertId
  }
  await validate('resource', upload, ['name'])
  const file_id = await ensure(file)
  const image_id = image ? await ensure(image) : ['picture', 'video'].includes(type) ? file_id : null
  const { insertId } = await db.query('INSERT INTO resource SET ?', [{
    type, name, file_id, image_id, author_id: id, updater_id: id, uuid: randomUUID(), info: info == null ? null : JSON.stringify(info)
  }])
  await upload.publish?.()
  return { file_id, image_id, resource_id: insertId, resource_name: name, resource_type: type }
}
