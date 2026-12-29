import { error } from '../http.js'
import { parseIntegerJson } from '../json-integers.js'
import { isStorableJson } from '../mysql-json.js'
import { isRevisionJson } from '../scenes/canonical.js'
import { initialize } from './initialization.js'
import { validateAssetJson } from './validation.js'

const integerJson = { integers: true }

export function packageResourceInfo(ctx, name, source) {
  validateAssetJson({ table: 'resource', json: ['info'] }, source, source,
    (key, message) => ctx.error(400, 'resource.' + key + message), integerJson)
  let issue
  try { issue = initialize(source) }
  catch (err) {
    if (!(err instanceof RangeError)) throw err
    ctx.error(400, 'Invalid resource.info')
  }
  if (issue) ctx.error(422, 'Resource ' + name + ': ' + issue)
  return source.info
}

// IdRemapper treats numeric strings and UUIDs as eligible only for meta_id.
// A string-valued resource may be a URL or an external key and is left intact.
export function remap(input, resources, metas, field = 'data') {
  let parsed = input
  if (typeof input === 'string') {
    try { parsed = parseIntegerJson(input) }
    catch (err) {
      if (err instanceof RangeError) error(400, 'Invalid ' + field)
      if (!(err instanceof SyntaxError)) throw err
    }
  }
  // A decoded container becomes native JSON. Other inputs keep their original
  // representation, including text that is decoded again for a revision.
  const container = parsed && typeof parsed === 'object'
  const value = container ? parsed : input
  if (value == null) return value
  const valid = typeof value === 'string' ? isRevisionJson(value) : isStorableJson(value, integerJson)
  if (!valid) error(400, 'Invalid ' + field)
  if (!container) return value
  const result = structuredClone(parsed)
  const queue = [result]
  while (queue.length) {
    const current = queue.pop()
    for (const [key, value] of Object.entries(current)) {
      const numeric = typeof value === 'bigint' || Number.isInteger(value)
      if (value && typeof value === 'object') queue.push(value)
      else if (key === 'resource' && numeric) current[key] = resources.get(String(value)) ?? value
      else if (key === 'meta_id' && metas && (numeric || typeof value === 'string')) {
        current[key] = metas.get(String(value)) ?? value
      }
    }
  }
  return result
}
