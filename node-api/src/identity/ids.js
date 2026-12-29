export const isId = value => ['number', 'string'].includes(typeof value) && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(+value)

export function sortedIds(input) {
  if (!Array.isArray(input) || !input.every(isId)) return undefined
  return [...new Set(input.map(Number))].sort((a, b) => a - b)
}
