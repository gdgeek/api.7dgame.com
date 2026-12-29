import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { HttpError } from '../http.js'
import { storagePath } from './storage.js'

export class CampusStorageError extends HttpError {
  constructor() { super(500, '保存资源文件失败') }
}

// Keep large cross-volume copies outside the recipient transaction, in a
// non-public bucket. The HTTP request owns both temporary files.
export async function prepareCampusFile(ctx, source, key) {
  const target = await storagePath(ctx, 'store', key, true)
  if ((await stat(source)).dev !== (await stat(dirname(target))).dev) {
    const staged = await storagePath(ctx, 'temp', 'campus/' + randomUUID(), true)
    try { await copyFile(source, staged, constants.COPYFILE_EXCL) }
    catch { throw new CampusStorageError() }
    const cleanup = ctx.cleanup
    ctx.cleanup = async () => {
      try { await rm(staged, { force: true }) }
      finally { await cleanup?.() }
    }
    source = staged
  }

  // Publish once without overwriting a shared file. Some storage drivers
  // don't support hard links, so retain the exclusive-copy fallback.
  let published = false
  return async () => {
    if (published) return
    try {
      try { await link(source, target) }
      catch (err) {
        if (!['EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS'].includes(err.code)) throw err
        await copyFile(source, target, constants.COPYFILE_EXCL)
      }
    } catch (err) {
      if (err.code !== 'EEXIST') throw new CampusStorageError()
    }
    published = true
  }
}
