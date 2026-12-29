// Use the writer's session for legacy date formats, rounding and offsets.
// TIMESTAMP has a narrower range than DATETIME.
export async function validMysqlTime(db, value, { timestamp = false } = {}) {
  if (!value.isWellFormed() || !value.trim()) return false
  const { normalized, seconds } = await db.one(timestamp
    ? 'SELECT normalized, UNIX_TIMESTAMP(normalized) AS seconds FROM (SELECT CAST(? AS DATETIME) AS normalized) AS parsed'
    : 'SELECT CAST(? AS DATETIME) AS normalized', [value])
  if (!normalized || /^\d{4}-(?:00-|\d{2}-00)/.test(normalized)) return false
  if (timestamp && !(seconds >= 1 && seconds <= 2147483647)) return false
  if (value === normalized) return true
  // CAST can keep a valid prefix and discard the rest. Read the diagnostics
  // immediately on the same transaction, allowing legacy separator warnings.
  const warnings = await db.query('SHOW WARNINGS')
  return !warnings.some(warning => Number(warning.Code) === 1292)
}
