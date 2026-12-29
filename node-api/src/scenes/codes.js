// An explicit empty script is an override. Only rows with both languages
// absent still use the original code table.
function needsLegacy(row) {
  return row.lua == null && row.js == null && row.code_id
}

export async function codeRow(ctx, type, id) {
  const row = await ctx.db.one(`SELECT * FROM ${type}_code WHERE ${type}_id=?`, [id])
  if (row && needsLegacy(row)) {
    const legacy = await ctx.db.one('SELECT lua,js FROM code WHERE id=?', [row.code_id])
    if (legacy) Object.assign(row, legacy)
  }
  return row
}

export async function codesById(db, type, ids) {
  const codes = new Map()
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100)
    const rows = await db.query(`SELECT * FROM ${type}_code WHERE ${type}_id IN (?)`, [batch])
    const old = rows.filter(needsLegacy)
    if (old.length) {
      const scripts = await db.query('SELECT id,lua,js FROM code WHERE id IN (?)', [old.map(row => row.code_id)])
      const legacy = new Map(scripts.map(({ id, lua, js }) => [id, { lua, js }]))
      for (const row of old) Object.assign(row, legacy.get(row.code_id))
    }
    for (const row of rows) codes.set(row[type + '_id'], row)
  }
  return codes
}
