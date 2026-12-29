import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, open, rename, truncate, unlink } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { error } from '../http.js'

const pending = new Map()

export function uploadPartName(md5, bucket, key) {
  // Bound the filename even when the destination has long or nested names.
  const target = createHash('sha256').update(bucket + '/' + key.replace(/\/+/g, '/')).digest('hex')
  return md5 + '.' + target + '.part'
}

async function existing(path) {
  try { return await lstat(path) }
  catch (err) {
    if (err.code !== 'ENOENT') throw err
    return null
  }
}

async function digest(path) {
  const hash = createHash('md5')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function copyChunk(handle, source, offset) {
  try {
    await pipeline(createReadStream(source), handle.createWriteStream({ start: offset }))
  } finally {
    await handle.close()
  }
}

// A failed restart must not truncate a previous upload. Stage it separately.
// For a continuation only the suffix changes, so rollback never copies the
// acknowledged prefix, even for a large file.
async function writePart({ part, legacy, source, offset, uploaded, size, md5, destination }) {
  let path = part
  let before = await existing(part)
  // A pre-upgrade prefix has no destination information. Only attempt to
  // resume it if this destination has no progress, never on a new upload.
  if (offset && !before && legacy) {
    path = legacy
    before = await existing(legacy)
  }
  if (offset && (!before?.isFile() || before.size !== offset)) error(400, '上传分片偏移不匹配')
  const complete = uploaded === size
  const invalidLength = () => error(400, complete ? '文件 MD5 校验失败' : '上传分片偏移不匹配')
  if (uploaded <= offset || (source.size != null && source.size !== uploaded - offset)) invalidLength()
  if (!offset) path = part + '.' + randomUUID()
  const handle = await open(path, offset ? 'r+' : 'wx', 0o600)
  let target
  try {
    await copyChunk(handle, source.path, offset)
    if ((await lstat(path)).size !== uploaded) invalidLength()
    if (!complete) {
      if (path !== part) await rename(path, part)
      return null
    }
    if (await digest(path) !== md5) error(400, '文件 MD5 校验失败')
    target = await destination()
    await rename(path, target)
  } catch (err) {
    if (offset) await truncate(path, offset)
    else await unlink(path)
    throw err
  }
  if (!offset && before?.isFile()) await unlink(part)
  return target
}

export async function storeUploadPart(options) {
  // Serialize claims to an older prefix as well as writes to the new path.
  const lock = options.legacy ?? options.part
  const task = (pending.get(lock) ?? Promise.resolve()).catch(() => {}).then(() => writePart(options))
  pending.set(lock, task)
  try { return await task }
  finally { if (pending.get(lock) === task) pending.delete(lock) }
}
