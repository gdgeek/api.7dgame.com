// PHP keeps signed 64-bit integer literals exact. Fractions, exponents and
// values outside that range retain the normal JSON number semantics.
export function exactInteger(value, source) {
  if (Number.isSafeInteger(value) || source.length > 20 || /[.eE]/.test(source)) return
  const number = BigInt(source)
  if (number >= -9223372036854775808n && number <= 9223372036854775807n) return number
}

// Use cloneable BigInts internally and raw numeric literals in HTTP responses.
export function parseIntegerJson(text, { raw = false } = {}) {
  if (!/\d{16}/.test(text)) return JSON.parse(text)
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number') {
      const integer = exactInteger(value, context.source)
      if (integer !== undefined) return raw ? JSON.rawJSON(context.source) : integer
    }
    return value
  })
}

export function stringifyIntegerJson(value) {
  return JSON.stringify(value, (key, item) => typeof item === 'bigint' ? JSON.rawJSON(String(item)) : item)
}
