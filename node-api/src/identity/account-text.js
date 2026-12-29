import { columnTextError } from '../mysql-text.js'

// Single creation can exceed the batch limit of 64 characters. Check
// longer names against the actual column, which varies by installation.
// Cache each column independently for one command, including a batch.
export function accountTextValidator(db) {
  const columns = new Map()
  const accepts = (field, minCapacity) => async value => value == null ||
    !await columnTextError(db, 'user', field, value, { minCapacity, columns })
  return {
    username: accepts('username', 64),
    nickname: accepts('nickname'),
    email: accepts('email')
  }
}

export const validNickname = (db, value) => accountTextValidator(db).nickname(value)
