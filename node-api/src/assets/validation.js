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
