import { isStorableJson } from '../mysql-json.js'
import { canReviseEncodedJson } from '../scenes/canonical.js'
import { measuredResource } from './initialization.js'

// Import and campus inserts bypass CRUD. Apply the same Yii scalar rules before
// MySQL can silently coerce a value in NO_ENGINE_SUBSTITUTION mode.
export const fileRules = {
  required: ['url', 'filename', 'key'],
  text: ['md5', 'type', 'url', 'filename', 'key'],
  numbers: ['size']
}

export function validateFields(row, { required = [], text = [], numbers = [] }, invalid) {
  for (const key of required) {
    const value = row[key]
    if (value == null || (typeof value === 'string' && !value.trim())) invalid(key, '不能为空。')
  }
  for (const key of numbers) {
    const value = row[key]
    if (value == null || value === '') continue
    const max = key === 'prefab' ? 127 : 2147483647
    if (!['string', 'number'].includes(typeof value) || !/^\s*[+-]?\d+\s*$/.test(value) ||
        Number(value) < -max - 1 || Number(value) > max) invalid(key, '必须是整数。')
  }
  for (const key of text) {
    const value = row[key]
    if (value == null) continue
    if (typeof value !== 'string') invalid(key, '必须是一条字符串。')
    else if (value.length > 510 || [...value].length > 255) invalid(key, '只能包含至多255个字符。')
  }
}

export function assertFields(ctx, path, row, rules = fileRules) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) ctx.error(400, 'Invalid ' + path)
  validateFields(row, rules, (key, message) => ctx.error(400, path + '.' + key + message))
}

// Space data and measured info are encoded as strings inside MySQL JSON.
// Their inner keys and nesting don't count toward the native JSON limits,
// but serializing non-finite numbers would still silently change them to null.
function finiteNumbers(value) {
  const pending = [value]
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === 'number' && !Number.isFinite(item)) return false
    if (item && typeof item === 'object') {
      for (const child of Object.values(item)) pending.push(child)
    }
  }
  return true
}

export function validateAssetJson({ table, json = [] }, row, values, invalid) {
  for (const key of json) {
    const value = values[key]
    if (value == null) continue
    const encoded = typeof value === 'object' && (
      (table === 'space' && key === 'data') ||
      (table === 'resource' && key === 'info' && measuredResource(row.type))
    )
    const valid = encoded ? finiteNumbers(value) : isStorableJson(value)
    if (!valid || (table === 'meta' && typeof value === 'string' && !canReviseEncodedJson(value))) {
      invalid(key, '必须是有效的 JSON。')
    }
  }
}
