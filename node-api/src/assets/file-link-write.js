const referenceId = value => ['number', 'string'].includes(typeof value) && /^\s*[+-]?\d+\s*$/.test(value) &&
  Number(value) >= -2147483648 && Number(value) <= 2147483647

// Resolve candidates outside the transaction so the first consistent read
// in the editor still follows its target lock. Inside, lock owners before
// objects and files. Account deletion holds the same user row exclusively.
export async function referenceWrite(ctx, { files = [], users = [] }, work, options) {
  const ids = [...new Set(files.filter(referenceId).map(Number))]
  const accounts = users.filter(referenceId).map(Number)
  // An outer group operation already protected the nested scene's cover.
  if ((!ids.length && !accounts.length) || ctx.fileOwners) {
    return ctx.db.transaction(db => work({ ...ctx, db }), options)
  }
  const candidates = ids.length ? await ctx.db.query('SELECT id,user_id FROM file WHERE id IN (?)', [ids]) : []
  // A principal and a cover owner can be the same account. Take all user
  // locks in one order, before locking the school or any of its files.
  const owners = [...new Set([...accounts, ...candidates.map(row => row.user_id)])].sort((a, b) => a - b)
  return ctx.db.transaction(async db => {
    const locked = owners.length ? await db.query('SELECT id FROM user WHERE id IN (?) ORDER BY id FOR SHARE', [owners]) : []
    const present = new Set(locked.map(row => row.id))
    const fileOwners = new Map(candidates.map(f => [f.id, present.has(f.user_id) ? f.user_id : null]))
    return work({ ...ctx, db, fileOwners, referencedUsers:present })
  }, options)
}

export const fileLinkWrite = (ctx, files, work, options) => referenceWrite(ctx, { files }, work, options)

// Preserve ordinary validation for a missing input. A link that disappeared
// while we waited is a conflict, never a successful save or a server fault.
export function currentFile(ctx, id, file) {
  if (!ctx.fileOwners?.has(+id)) return false
  const owner = ctx.fileOwners.get(+id)
  if (owner == null || !file || file.user_id !== owner) ctx.error(409, '关联文件已变更，请刷新后重新选择。')
  return true
}

export async function validFileLink(ctx, id) {
  const file = await ctx.db.one('SELECT id,user_id FROM file WHERE id=? FOR SHARE', [id])
  return currentFile(ctx, id, file)
}
