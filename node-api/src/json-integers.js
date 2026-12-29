// PHP keeps signed 64-bit integer literals exact. Fractions, exponents and
// values outside that range retain the normal JSON number semantics.
export function exactInteger(value, source) {
  if (Number.isSafeInteger(value) || source.length > 20 || /[.eE]/.test(source)) return
  const number = BigInt(source)
  if (number >= -9223372036854775808n && number <= 9223372036854775807n) return number
}

// Imports clone and remap identifiers, so use cloneable BigInts internally.
// Only convert them back to JSON numbers at the serialization boundary.
export function parseIntegerJson(text) {
  if (!/\d{16}/.test(text)) return JSON.parse(text)
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number') return exactInteger(value, context.source) ?? value
    return value
  })
}

export function stringifyIntegerJson(value) {
  return JSON.stringify(value, (key, item) => typeof item === 'bigint' ? JSON.rawJSON(String(item)) : item)
}
