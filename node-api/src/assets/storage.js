import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, lstat, rename, unlink } from 'node:fs/promises'
import { resolve, basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import mime from 'mime-types'
import { requireManagement } from './access.js'
import { registeredUpload } from './upload-registration.js'
import readings from './transliteration.json' with { type: 'json' }

// Yii uses ICU Any-Latin; Latin-ASCII for the legacy filename parameter.
// Recreate the grouped character table with php test/assets.transliteration.php.
const ascii = new Map()
for (const [reading, characters] of Object.entries(readings)) {
  for (const character of characters) ascii.set(character, reading)
}

function asciiFilename(filename) {
  let result = ''
  let previous = ''
  for (const character of filename) {
    const han = /\p{Script=Han}/u.test(character)
    if ((han && /[\p{Letter}\p{Pe}\p{Pf}.,!?;:。，！？；：]/u.test(previous)) ||
        (/\p{Script=Han}/u.test(previous) && /[\p{Ps}\p{Pi}]/u.test(character))) result += ' '
    result += ascii.get(character) ?? character.normalize('NFKD').replace(/[^\x20-\x7e]/g, '')
    previous = character
  }
  return result.replace(/[%/\\]/g, '_').replaceAll('"', '\\"')
}

const buckets = ['raw', 'store', 'temp', 'derived']
const publicBuckets = ['store', 'derived']
const unsafe = value => /[\x00-\x1f\x7f\\]|\.\./.test(value) || value.split('/').includes('.')
const trimPath = value => String(value).replace(/^\/+|\/+$/g, '')
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const exists = path => lstat(path).catch(err => {
  if (err.code !== 'ENOENT') throw err
  return null
})

export function storageUrl(ctx, bucket, key) {
  if (!publicBuckets.includes(bucket)) return null
  const base = (ctx.env.LOCAL_STORAGE_PUBLIC_BASE_URL || '/storage').replace(/\/+$/, '')
  return [base, bucket, ...key.split('/').map(encode)].join('/')
}

export async function storagePath(ctx, bucket, key, write = false) {
  if (!buckets.includes(bucket)) ctx.error(400, '非法存储桶')
  key = trimPath(key)
  if (!key || unsafe(key)) ctx.error(400, '非法文件路径')
  const root = resolve(ctx.env.LOCAL_STORAGE_ROOT || 'storage')
  const path = join(root, bucket, key)
  // Refuse symlinks anywhere below the configured root, including the final file.
  if (write) await mkdir(root, { recursive: true })
  let parent = root
  for (const segment of [bucket, ...key.split('/').filter(Boolean)]) {
    parent = join(parent, segment)
    const info = await exists(parent)
    if (info?.isSymbolicLink()) ctx.error(400, '非法文件路径')
    if (parent !== path && write && !info) await mkdir(parent, { recursive: true })
  }
  return path
}

// Yii Response::sendFile and sendContentAsFile use the same inclusive ranges.
export function downloadRange(ctx, size) {
  let start = 0
  let end = size - 1
  const range = ctx.req.headers.range
  if (range != null && range !== '-') {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (match?.[1]) {
      start = Number(match[1])
      if (match[2]) end = Math.min(end, Number(match[2]))
    } else if (match?.[2]) {
      start = size - Number(match[2])
    } else {
      start = size
    }
    if (start < 0 || start > end) {
      ctx.header('Content-Range', 'bytes */' + size)
      ctx.status(416)
      return null
    }
    if (start !== 0 || end !== size - 1) {
      ctx.status(206)
      ctx.header('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
    }
  }
  // Yii sendFile() fills only missing headers. In particular, a private
  // subtitle must keep its original Cache-Control: private, no-store.
  if (!ctx.res?.hasHeader('Cache-Control')) ctx.header('Cache-Control', 'must-revalidate, post-check=0, pre-check=0')
  ctx.header('Pragma', 'public')
  ctx.header('Accept-Ranges', 'bytes')
  return { start, end }
}

// Keep passive MPEG downloads compatible with Yii. An extension alone does
// not establish the content type. Check the ID3 header and the actual bytes
// being sent, including partial responses. Ambiguous files stay sandboxed.
async function passiveAudio(handle, type, { start, end }) {
  // A range beginning in the payload is untrusted even when the file itself
  // has an ID3 signature. Require the binary version bytes in the response.
  if (type !== 'audio/mpeg' || start > 3 || end < 4) return false
  const header = Buffer.alloc(10)
  const { bytesRead } = await handle.read(header, 0, header.length, 0)
  if (bytesRead < 10 || header.toString('latin1', 0, 3) !== 'ID3' ||
      header[3] < 2 || header[3] > 4 || header[4] !== 0 ||
      header.subarray(6).some(value => value > 127)) return false
  const prefix = Buffer.alloc(Math.min(1024, end - start + 1))
  const read = await handle.read(prefix, 0, prefix.length, start)
  return read.bytesRead === prefix.length && prefix.includes(0) && !prefix.includes('<')
}

async function download(ctx) {
  const { bucket, key } = ctx.params
  if (!publicBuckets.includes(bucket)) ctx.error(403, '该存储桶不支持公开访问')
  const path = await storagePath(ctx, bucket, key)
  const stat = await exists(path)
  if (!stat?.isFile()) ctx.error(404, '文件不存在')
  const size = stat.size
  const range = downloadRange(ctx, size)
  if (!range) {
    // StorageController has switched the response to FORMAT_RAW at this point.
    ctx.header('Content-Type', 'text/html; charset=UTF-8')
    return 'Requested range unsatisfiable: '
  }
  const { start, end } = range
  const filename = basename(path)
  const fallback = asciiFilename(filename)
  const encoded = encode(filename.replace(/[%/\\]/g, ''))
  const type = mime.lookup(path) || 'application/octet-stream'
  ctx.header('Content-Type', type)
  ctx.header('Content-Disposition', 'inline; filename="' + fallback + '"' +
    (encoded === fallback ? '' : "; filename*=utf-8''" + encoded))
  ctx.header('Content-Length', String(end - start + 1))
  const handle = await open(path, 'r')
  try {
    if (!await passiveAudio(handle, type, range)) {
      ctx.header('X-Content-Type-Options', 'nosniff')
      ctx.header('Content-Security-Policy', 'sandbox')
    }
    if (!size || ctx.req.method === 'HEAD') {
      ctx.res.end()
      return
    }
    await pipeline(handle.createReadStream({ start, end }), ctx.res)
  } finally {
    await handle.close()
  }
}

const pending = new Map()

async function writePart(ctx, part, upload, offset, complete, size, digest, bucket, key) {
  const before = await exists(part)
  if (offset && (!before?.isFile() || before.size !== offset)) ctx.error(400, '上传分片偏移不匹配')
  const handle = await open(part, offset ? 'a' : 'w', 0o600)
  try {
    await pipeline(createReadStream(upload.path), handle.createWriteStream())
  } finally {
    await handle.close()
  }
  const actual = (await lstat(part)).size
  if (!complete) return { over: false, uploadedSize: actual }
  const hash = createHash('md5')
  for await (const chunk of createReadStream(part)) hash.update(chunk)
  if (actual !== size || digest !== hash.digest('hex')) {
    await unlink(part)
    ctx.error(400, '文件 MD5 校验失败')
  }
  const target = await storagePath(ctx, bucket, key, true)
  await rename(part, target)
  return { over: true, key, url: storageUrl(ctx, bucket, key), target: dirname(target) + '/' }
}

async function uploadFile(ctx) {
  const head = ctx.req.method === 'HEAD'
  const data = head ? ctx.query : ctx.body
  const filename = String(data.filename ?? '').trim()
  const directory = trimPath(data.directory ?? '')
  const md5 = String(data.md5 ?? '').toLowerCase()
  const validDigest = /^[0-9a-f]{32}$/.test(md5)
  const bucket = String(data.bucket ?? 'store')
  if (!filename || filename.includes('/') || unsafe(filename)) ctx.error(400, '非法文件名')
  if (unsafe(directory) || [directory.split('/')[0], filename].includes('.parts')) ctx.error(400, '非法目录')
  if (directory === 'subtitles' || directory.startsWith('subtitles/')) {
    await requireManagement(ctx)
    if (!['raw', 'store'].includes(bucket) || directory !== 'subtitles/' + ctx.user.id ||
        filename !== md5 + '.json' || !validDigest) ctx.error(403, 'Invalid subtitle upload scope.')
  }
  if (!buckets.includes(bucket)) ctx.error(400, '非法存储桶')
  const key = directory ? directory + '/' + filename : filename
  if (head) {
    const registered = validDigest && await registeredUpload(ctx, { bucket, key, filename, md5 })
    if (!registered || !(await exists(await storagePath(ctx, bucket, key)))?.isFile()) ctx.error(404, '')
    ctx.status(204)
    return null
  }
  const size = Number(data.size)
  const uploaded = Number(data.upload_size)
  const block = Number(data.block_size ?? 1048576)
  const skip = Number(data.skip ?? 0)
  if (![size, uploaded, block].every(n => Number.isSafeInteger(n) && n > 0) ||
      uploaded > size || !Number.isSafeInteger(skip * block) || !Number.isInteger(skip)) {
    ctx.error(400, '非法文件大小')
  }
  if (!validDigest) ctx.error(400, '非法 MD5')
  const upload = ctx.files.file
  // UploadController throws a base exception for an absent file.
  if (!upload) ctx.error(500, '服务器内部错误。')
  if (skip < 0) ctx.error(400, '上传分片偏移不匹配')
  // Keep partial data out of the public tree. Two owners uploading the same
  // content must not truncate one another's partial file.
  const part = await storagePath(ctx, 'temp', '.parts/' + ctx.user.id + '/' + md5 + '.part', true)
  const task = (pending.get(part) ?? Promise.resolve()).catch(() => {}).then(() =>
    writePart(ctx, part, upload, skip * block, size === uploaded, size, md5, bucket, key))
  pending.set(part, task)
  try {
    return { ...(await task), bucket, filename, size, md5, data }
  } finally {
    if (pending.get(part) === task) pending.delete(part)
  }
}

export const storageRoutes = {
  'storage/file': download,
  'v1/upload/file': uploadFile
}
