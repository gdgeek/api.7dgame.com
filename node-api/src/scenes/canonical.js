import { createHash } from 'node:crypto'
import { exactInteger } from '../json-integers.js'
import { isStorableJson } from '../mysql-json.js'

export const validUuid = value => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
export const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex')
export const hash = value => digest(canonical(value))
export const timestamp = () => Math.floor(Date.now() / 1000)

// Yii parses request arrays and native JSON columns with json_decode(..., true).
// Preserve distinctions required by JSON_PRESERVE_ZERO_FRACTION for revisions.
const numeric = Symbol('PHP number')
function finiteNumber(value) {
  if (!Number.isFinite(value)) throw new RangeError('Invalid number')
  return value
}

function phpNumber(value, source) {
  if (Number.isSafeInteger(value) && !/[.eE]/.test(source)) return value
  finiteNumber(value)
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

function decode(value, associate, number) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value, (key, v, context) => {
      if (typeof v === 'number') {
        const { source } = context
        if (exactInteger(v, source) !== undefined) return JSON.rawJSON(source)
        return number ? number(v, source) : v
      }
      return associate ? assocValue(v) : v
    })
  } catch (error) {
    if (error instanceof SyntaxError) return value
    throw error
  }
}

export function decoded(value, associate = false, keepNumbers = false) {
  return decode(value, associate, keepNumbers ? phpNumber : null)
}

// A legacy scene can hold a second JSON document inside a JSON string.
// Return the original text if decoding would replace a number with null.
export function legacySceneData(value) {
  try { return decode(value, false, finiteNumber) }
  catch (err) {
    if (err instanceof RangeError) return value
    throw err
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

const canonicalDepth = 512
export function canonical(value, limit = canonicalDepth) {
  if (limit < 0) throw new RangeError('JSON depth exceeded')
  if (typeof value === 'bigint') return String(value)
  if (value === null || typeof value !== 'object' || JSON.isRawJSON(value)) return quoted(value)
  if (numeric in value) return value[numeric]
  if (Array.isArray(value)) return '[' + value.map(v => canonical(v, limit - 1)).join(',') + ']'
  const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return '{' + keys.map(k => quoted(k) + ':' + canonical(value[k], limit - 1)).join(',') + '}'
}

// Encoded JSON in a scene field is unwrapped when deriving its revision.
// Reserve the same two levels for the revision object and its attributes.
export function isRevisionJson(input) {
  if (!isStorableJson(input)) return false
  if (typeof input !== 'string') return true
  try {
    const value = decoded(input, false, true)
    if (value !== input) canonical(value, canonicalDepth - 2)
    return true
  } catch (error) {
    if (error instanceof RangeError) return false
    throw error
  }
}

function storedRevision(row, code, recover) {
  const attributes = { ...row }
  const rawFields = []
  for (const name of ['data', 'events', 'info']) {
    if (typeof attributes[name] === 'string') {
      // MySQL returns its native JSON bytes. Some historical rows contain encoded JSON strings.
      const value = decoded(attributes[name], true, true)
      if (recover && typeof value === 'string' && !isRevisionJson(value)) {
        attributes[name] = value
        rawFields.push(name)
      } else attributes[name] = decoded(value, false, true)
    }
  }
  // Distinguish a failed decode from a valid document containing the same
  // literal text. Never change the fingerprint of a previously readable row.
  return hash({ attributes, code: code ?? null, ...(rawFields.length && { rawFields }) })
}

export function revision(row, code) {
  try { return storedRevision(row, code, false) }
  catch (err) {
    if (!(err instanceof RangeError)) throw err
    return storedRevision(row, code, true)
  }
}
