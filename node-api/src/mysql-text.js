export function textError(value, limit = 255) {
  if (typeof value !== 'string' || !value.isWellFormed()) return '必须是一条字符串。'
  if (value.length > limit && (value.length > 2 * limit || [...value].length > limit)) {
    return '只能包含至多' + limit + '个字符。'
  }
}

async function textColumn(db, table, field, columns) {
  const key = table + '.' + field
  if (columns?.has(key)) return columns.get(key)
  const column = await db.one('SELECT CHARACTER_SET_NAME AS charset, CHARACTER_MAXIMUM_LENGTH AS capacity, ' +
    'CHARACTER_OCTET_LENGTH AS bytes FROM information_schema.COLUMNS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?', [table, field])
  if (!column || !Number(column.capacity)) throw new Error('Unknown text column')
  columns?.set(key, column)
  return column
}

export async function columnTextError(db, table, field, value, { limit = 255, minCapacity = 255, columns } = {}) {
  const issue = textError(value, limit)
  if (issue) return issue
  const supplementary = /[\u{10000}-\u{10ffff}]/u.test(value)
  if (!supplementary && value.length <= minCapacity) return

  // Older names and descriptions use utf8mb3. Some installations have
  // upgraded individual columns or widened the optional description.
  const column = await textColumn(db, table, field, columns)
  const length = supplementary ? [...value].length : value.length
  if (length > column.capacity) return '只能包含至多' + column.capacity + '个字符。'
  if (supplementary && column.charset !== 'utf8mb4') return '包含当前数据库不支持的字符。'
}

// TEXT, MEDIUMTEXT and LONGTEXT limit the encoded bytes. Ordinary BMP
// scripts that fit the smallest of those types need no metadata query.
export async function fitsTextBytes(db, table, field, value, columns) {
  if (textError(value, Infinity)) return false
  const supplementary = /[\u{10000}-\u{10ffff}]/u.test(value)
  const length = Buffer.byteLength(value)
  if (!supplementary && length <= 65535) return true
  const column = await textColumn(db, table, field, columns)
  if (!Number(column.bytes)) throw new Error('Unknown text byte capacity')
  return (!supplementary || column.charset === 'utf8mb4') && length <= column.bytes
}
