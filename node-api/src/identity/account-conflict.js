export const findUsername = (db, name) => db.one('SELECT id FROM user WHERE username=?', [name])

export class AccountConflict extends Error {
  constructor(field) {
    super('Account ' + field + ' already exists')
    this.field = field
  }
}

// Limit translation to the account row. Check the submitted fields using
// MySQL's own collation, without parsing or returning the duplicate value.
export async function writeAccountRow(db, { username, email, id }, sql, values) {
  try {
    return await db.query(sql, values)
  } catch (error) {
    if (error?.errno !== 1062) throw error
    if (username && await findUsername(db, username)) throw new AccountConflict('username')
    if (email) {
      const owner = await db.one('SELECT id FROM user WHERE email=?', [email])
      if (owner && owner.id !== id) throw new AccountConflict('email')
    }
    throw error
  }
}
