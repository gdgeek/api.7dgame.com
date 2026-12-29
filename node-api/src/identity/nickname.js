const limit = 255

// Validate the value as it will be stored. In permissive SQL mode MySQL
// can replace unsupported characters or truncate a value without throwing.
// Share one lookup within a batch, never across schemas or later requests.
export function nicknameValidator(db) {
  let supplementary
  return async value => {
    if (value == null) return true
    if (typeof value !== 'string' || value.length > 2 * limit || !value.isWellFormed() || [...value].length > limit) return false
    if (!/[\u{10000}-\u{10ffff}]/u.test(value)) return true
    if (supplementary === undefined) {
      const column = await db.one("SELECT CHARACTER_SET_NAME AS charset FROM information_schema.COLUMNS " +
        "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='user' AND COLUMN_NAME='nickname'")
      if (!['utf8', 'utf8mb3', 'utf8mb4'].includes(column?.charset)) throw new Error('Unknown nickname storage')
      supplementary = column.charset === 'utf8mb4'
    }
    return supplementary
  }
}

export const validNickname = (db, value) => nicknameValidator(db)(value)
