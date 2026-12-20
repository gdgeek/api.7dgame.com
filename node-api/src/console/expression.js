// Task51AppliedSchemaFingerprint accepts only the grammar used by the six
// immutable CHECKs and the two append-only SIGNAL actions.
export function expression(sql, trigger = false) {
  const reject = () => { throw new Error('Unexpected Task51 schema expression.') }
  if (typeof sql !== 'string' || !sql.length || Buffer.byteLength(sql) > 16384) reject()
  const token = /\s+|`[a-z_][a-z_0-9]*`|(?:_ascii|_utf8mb[34])\\'[^'\\]*\\'|(?:_ascii|_utf8mb[34])?'[^'\\]*'|[a-z_][a-z_0-9]*|\d+|>=|[=<(,)]/iy
  const list = []
  while (token.lastIndex < sql.length) {
    const value = token.exec(sql)?.[0]
    if (!value) reject()
    if (/^\s/.test(value)) continue
    const string = value.indexOf("'")
    if (string >= 0) {
      const text = value.slice(string + 1, value.endsWith("\\'") ? -2 : -1)
      if (/[^\x20-\x7e]/.test(text)) reject()
      list.push(['string', text])
    } else if (/^\d/.test(value)) list.push(['number', value])
    else if (/^`/.test(value)) list.push(['identifier', value.slice(1, -1).toLowerCase()])
    else if (/^[a-z_]/i.test(value) && !/^(and|or|in|is|not|null|regexp|signal|sqlstate|value|set)$/i.test(value)) {
      list.push(['identifier', value.toLowerCase()])
    } else list.push(value.toLowerCase())
  }
  let index = 0
  function accept(text) {
    if (list[index] !== text) return false
    index++
    return true
  }
  const expect = text => accept(text) || reject()
  function operand(type) {
    const value = list[index++]
    if (!Array.isArray(value) || (type && value[0] !== type)) reject()
    return value
  }
  function group(op, next) {
    const items = []
    do {
      const item = next()
      if (item[0] === op) items.push(...item.slice(1))
      else items.push(item)
    } while (accept(op))
    return items.length === 1 ? items[0] : [op, ...items]
  }
  const or = () => group('or', () => group('and', predicate))
  function predicate() {
    if (accept('(')) {
      const result = or()
      expect(')')
      return result
    }
    const lhs = operand()
    if (lhs[0] === 'identifier' && lhs[1] === 'regexp_like') {
      expect('(')
      const field = operand()
      expect(',')
      const pattern = operand()
      expect(')')
      return ['regexp', field, pattern]
    }
    const op = list[index++]
    if (op === 'is') {
      const negate = accept('not')
      expect('null')
      return ['is-null', negate, lhs]
    }
    if (op === 'in') {
      expect('(')
      const values = [operand()]
      while (accept(',')) values.push(operand())
      expect(')')
      return ['in', lhs, values]
    }
    if (op === 'regexp') return ['regexp', lhs, operand()]
    if (['=', '<', '>='].includes(op)) return ['compare', op, lhs, operand()]
    reject()
  }
  function signal() {
    expect('signal')
    expect('sqlstate')
    accept('value')
    const state = operand('string')[1]
    expect('set')
    if (operand('identifier')[1] !== 'message_text') reject()
    expect('=')
    return ['signal', state, 'message_text', operand('string')[1]]
  }
  const tree = trigger ? signal() : or()
  if (index !== list.length) reject()
  return JSON.stringify(tree)
}
