import { pick } from '../assets/models.js'

const labels = {
  name:'名字', description:'描述', info:'Info', image_id:'Image ID', user_id:'User ID',
  principal_id:'Principal ID', group_id:'Group ID', class_id:'Class ID', school_id:'School ID', verse_id:'Verse ID'
}
export const references = Object.freeze({
  image_id:'file', class_id:'edu-class', user_id:'user', principal_id:'user',
  group_id:'group', school_id:'edu-school', verse_id:'verse'
})

const empty = v => v == null || typeof v === 'string' && !v.trim() || Array.isArray(v) && !v.length

// MySQL JSON supports supplementary characters even on legacy tables.
// Reject malformed keys and values before stringify escapes lone surrogates.
function validInfo(value, depth = 0) {
  if (typeof value === 'string') return value.isWellFormed()
  if (value == null || typeof value !== 'object') return true
  if (depth >= 100) return false
  return Object.keys(value).every(key => key.isWellFormed() && Buffer.byteLength(key) <= 65535 &&
    validInfo(value[key], depth + 1))
}

async function textError(db, type, field, value) {
  if (typeof value !== 'string' || !value.isWellFormed()) return '必须是一条字符串。'
  const supplementary = /[\u{10000}-\u{10ffff}]/u.test(value)
  const length = supplementary ? [...value].length : value.length
  if (field === 'name' && length > 255) return '只能包含至多255个字符。'
  if (!supplementary && length <= 255) return

  // Older names and descriptions use utf8mb3. Some installations have
  // upgraded individual columns or widened the optional description.
  const column = await db.one('SELECT CHARACTER_SET_NAME AS charset, CHARACTER_MAXIMUM_LENGTH AS capacity ' +
    'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
    [type.replace('-', '_'), field])
  if (!column || !Number(column.capacity)) throw new Error('Unknown education text column')
  if (length > column.capacity) return '只能包含至多' + column.capacity + '个字符。'
  if (supplementary && column.charset !== 'utf8mb4') return '包含当前数据库不支持的字符。'
}

export async function educationFields(db, type, config, existing, body) {
  const fields = pick(body, config.fields)
  const errors = []
  const invalid = (field, message) => errors.push({ field, message:labels[field] + message })
  for (const field of config.required ?? []) {
    if (empty((Object.hasOwn(fields,field) ? fields : existing)?.[field])) invalid(field,'不能为空。')
  }
  for (const field of config.fields) {
    const value = fields[field]
    if (value == null || errors.some(e => e.field === field)) continue
    if (field === 'info') {
      if (validInfo(value)) fields.info = JSON.stringify(value)
      else invalid(field,'必须是有效的 JSON。')
    } else if (Object.hasOwn(references,field)) {
      if (!['string','number'].includes(typeof value) || !/^\s*[+-]?\d+\s*$/.test(value)) invalid(field,'必须是整数。')
    } else {
      const message = await textError(db, type, field, value)
      if (message) invalid(field, message)
    }
  }
  return { fields, errors, invalid }
}
