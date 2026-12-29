// MySQL JSON allows supplementary characters even on legacy tables.
// Its limits apply to container nesting and UTF-8 key bytes. Check numbers
// before transport as JSON.stringify would silently turn infinity into null.
export function isStorableJson(value, depth = 0) {
  if (typeof value === 'string') return value.isWellFormed()
  if (typeof value === 'number') return Number.isFinite(value)
  if (value === null || typeof value === 'boolean') return true
  if (typeof value !== 'object' || depth >= 100) return false
  return Object.keys(value).every(key => key.isWellFormed() && Buffer.byteLength(key) <= 65535 &&
    isStorableJson(value[key], depth + 1))
}
