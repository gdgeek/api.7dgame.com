// MySQL JSON allows supplementary characters even on legacy tables.
// Its limits apply to container nesting and UTF-8 key bytes. Check numbers
// before transport as JSON.stringify would silently turn infinity into null.
export function isStorableJson(value, { integers = false } = {}) {
  return validValue(value, 100, 65535, integers)
}

// An object encoded as a single string uses the original json_encode
// nesting limit. Its property names are not keys in the MySQL document.
export function isEncodableJson(value, { depth = 512, integers = false } = {}) {
  return validValue(value, depth, Infinity, integers)
}

function validValue(value, remaining, keyBytes, integers) {
  if (typeof value === 'string') return value.isWellFormed()
  if (typeof value === 'number') return Number.isFinite(value)
  // Opt in only with a writer that preserves signed integer literals.
  if (typeof value === 'bigint') return integers && BigInt.asIntN(64, value) === value
  if (value === null || typeof value === 'boolean') return true
  if (typeof value !== 'object' || remaining <= 0) return false
  return Object.keys(value).every(key => key.isWellFormed() && Buffer.byteLength(key) <= keyBytes &&
    validValue(value[key], remaining - 1, keyBytes, integers))
}
