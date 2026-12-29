export function textError(value, limit = 255) {
  if (typeof value !== 'string' || !value.isWellFormed()) return '必须是一条字符串。'
  if (value.length > limit && (value.length > 2 * limit || [...value].length > limit)) {
    return '只能包含至多' + limit + '个字符。'
  }
}

export async function columnTextError(db, table, field, value, limit = 255) {
  const issue = textError(value, limit)
  if (issue) return issue
  const supplementary = /[\u{10000}-\u{10ffff}]/u.test(value)
  if (!supplementary && value.length <= 255) return

  // Older names and descriptions use utf8mb3. Some installations have
  // upgraded individual columns or widened the optional description.
  const column = await db.one('SELECT CHARACTER_SET_NAME AS charset, CHARACTER_MAXIMUM_LENGTH AS capacity ' +
    'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
    [table, field])
  if (!column || !Number(column.capacity)) throw new Error('Unknown text column')
  const length = supplementary ? [...value].length : value.length
  if (length > column.capacity) return '只能包含至多' + column.capacity + '个字符。'
  if (supplementary && column.charset !== 'utf8mb4') return '包含当前数据库不支持的字符。'
}
