import { createHash } from 'node:crypto'

export const validUuid = value => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
export const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex')
export const hash = value => digest(canonical(value))
export const timestamp = () => Math.floor(Date.now() / 1000)

// Yii parses request arrays and native JSON columns with json_decode(..., true).
// Preserve distinctions required by JSON_PRESERVE_ZERO_FRACTION for revisions.
const numeric = Symbol('PHP number')
function phpNumber(value, source) {
  if (Number.isSafeInteger(value) && !/[.eE]/.test(source)) return value
  if (!Number.isFinite(value)) throw new RangeError('Invalid number')
  if (Object.is(value, -0)) return { [numeric]: '-0.0' }
  if (value !== 0 && (Math.abs(value) < 1e-4 || Math.abs(value) >= 1e17)) {
    return { [numeric]: value.toExponential().replace(/^(-?\d)e/, '$1.0e') }
  }
  return Number.isInteger(value) ? { [numeric]: value + '.0' } : value
}

function assocValue(value) {
  if (value && typeof value === 'object' && !Array.isArray(value) && !(numeric in value)) {
    const keys = Object.keys(value)
    if (keys.every((k, i) => k === String(i))) return Object.values(value)
  }
  return value
}

export function decoded(value, associate = false, keepNumbers = false) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value, (key, v, context) => {
      if (typeof v === 'number') {
        const { source } = context
        // Keep PHP's 64-bit integer literals exact across reads, saves and snapshots.
        // Never wrap ordinary numbers used by validation and database bindings.
        if (!Number.isSafeInteger(v) && source.length <= 20 && !/[.eE]/.test(source)) {
          const n = BigInt(source)
          if (n >= -9223372036854775808n && n <= 9223372036854775807n) return JSON.rawJSON(source)
        }
        return keepNumbers ? phpNumber(v, source) : v
      }
      return associate ? assocValue(v) : v
    })
  } catch (error) {
    if (error instanceof SyntaxError) return value
    throw error
  }
}

export function requestData(ctx) {
  if (ctx.rawBody?.length && ctx.req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json') {
    const parsed = decoded(ctx.rawBody.toString(), true, true)
    if (parsed && typeof parsed === 'object') return parsed
  }
  return decoded(JSON.stringify(ctx.body ?? {}), true)
}

// MySQL JSON values use ordinary JSON encoding. The fraction markers are
// specific to PHP revision hashes and must never be saved as empty objects.
export function columnJSON(value) {
  return JSON.stringify(value, (_, v) => v && typeof v === 'object' && numeric in v ? Number(v[numeric]) : v)
}

function quoted(v) {
  return JSON.stringify(v).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
}

export function canonical(value, limit = 512) {
  if (limit < 0) throw new RangeError('JSON depth exceeded')
  if (value === null || typeof value !== 'object' || JSON.isRawJSON(value)) return quoted(value)
  if (numeric in value) return value[numeric]
  if (Array.isArray(value)) return '[' + value.map(v => canonical(v, limit - 1)).join(',') + ']'
  const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return '{' + keys.map(k => quoted(k) + ':' + canonical(value[k], limit - 1)).join(',') + '}'
}

export function revision(row, code) {
  const attributes = { ...row }
  for (const name of ['data', 'events', 'info']) {
    if (typeof attributes[name] === 'string') {
      // MySQL returns its native JSON bytes. Some historical rows contain encoded JSON strings.
      const value = decoded(attributes[name], true, true)
      attributes[name] = decoded(value, false, true)
    }
  }
  return hash({ attributes, code: code ?? null })
}
