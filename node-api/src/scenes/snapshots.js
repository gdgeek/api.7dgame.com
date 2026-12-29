export const snapshotJson = value => JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')

// The status endpoint defines the latest id as current. Legacy databases
// can contain several snapshots per scene. Read, update and serve files from
// the same one without deleting history or loading the full runtime.
export function currentSnapshot(db, verseId, { resources = false } = {}) {
  const fields = resources ? 'resources' : 'id,uuid'
  return db.one('SELECT ' + fields + ' FROM snapshot WHERE verse_id=? ORDER BY id DESC LIMIT 1', [verseId])
}

export async function saveSnapshot(ctx, scene, runtime) {
  const old = await currentSnapshot(ctx.db, scene.id)
  const fields = { ...runtime, verse_id: scene.id, created_by: ctx.user.id }
  const column = await ctx.db.one("SELECT DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='snapshot' AND COLUMN_NAME='data'")
  // Yii stores the runtime's serialized data string as a JSON scalar on native JSON schemas.
  if (column?.DATA_TYPE === 'json') fields.data = snapshotJson(runtime.data)
  for (const key of ['metas', 'resources', 'managers', 'space']) if (fields[key] != null) fields[key] = snapshotJson(fields[key])
  if (!old) return (await ctx.db.query('INSERT INTO snapshot SET ?,created_at=NOW()', [fields])).insertId
  await ctx.db.query('UPDATE snapshot SET ? WHERE id=?', [fields, old.id])
  return old.id
}
