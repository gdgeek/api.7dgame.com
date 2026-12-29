import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, open, rename, truncate, unlink } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { error } from '../http.js'

const pending = new Map()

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
async function writePart({ part, source, offset, uploaded, size, md5, destination }) {
  const before = await lstat(part).catch(err => {
    if (err.code !== 'ENOENT') throw err
    return null
  })
  if (offset && (!before?.isFile() || before.size !== offset)) error(400, '上传分片偏移不匹配')
  const complete = uploaded === size
  const invalidLength = () => error(400, complete ? '文件 MD5 校验失败' : '上传分片偏移不匹配')
  if (uploaded <= offset || (source.size != null && source.size !== uploaded - offset)) invalidLength()
  const path = offset ? part : part + '.' + randomUUID()
  const handle = await open(path, offset ? 'r+' : 'wx', 0o600)
  let target
  try {
    await copyChunk(handle, source.path, offset)
    if ((await lstat(path)).size !== uploaded) invalidLength()
    if (!complete) {
      if (!offset) await rename(path, part)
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
  const { part } = options
  const task = (pending.get(part) ?? Promise.resolve()).catch(() => {}).then(() => writePart(options))
  pending.set(part, task)
  try { return await task }
  finally { if (pending.get(part) === task) pending.delete(part) }
}
