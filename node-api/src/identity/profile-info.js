import { isStorableJson } from '../mysql-json.js'

function parse(text) {
  try { return JSON.parse(text) } catch { return undefined }
}

// Only a literal null clears the field. Single quotes are a fallback for
// older clients. Replacing them in valid JSON can split a value in two.
export function decodeProfileInfo(value) {
  if (value === null) return null
  if (typeof value === 'string') {
    const text = value
    value = parse(text)
    if (value === undefined && text.includes("'")) value = parse(text.replaceAll("'", '"'))
  }
  return value !== null && typeof value === 'object' && isStorableJson(value) ? value : undefined
}
