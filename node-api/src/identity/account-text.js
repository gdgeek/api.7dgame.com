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

// A clear is null. A supplied value that cannot represent text is invalid.
export function optionalAccountText(value) {
  if (value == null) return null
  if (typeof value === 'string') return value.trim() || null
}

export async function managedContacts(accepts, body, current) {
  const fields = {}
  for (const key of ['nickname', 'email']) {
    if (current && !Object.hasOwn(body, key)) continue
    const value = optionalAccountText(body[key])
    const error = key === 'email' ? '邮箱无效' : '昵称无效'
    if (value === undefined) return { error }
    if (current && value === current[key]) continue
    // Keep the stored address and its verification on a normalized match.
    if (current && key === 'email' && value && value === optionalAccountText(current.email)) continue
    if (!await accepts[key](value)) return { error }
    fields[key] = value
  }
  return { fields }
}
