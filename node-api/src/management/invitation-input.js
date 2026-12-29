// Yii accepted decimal numbers (including exponents), then cast to int.
// Neither a numeric prefix nor JavaScript's coercion of arrays is a number.
// PHP accepts only ASCII whitespace around numeric strings.
const decimal = /^[ \t-\r]*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[ \t-\r]*$/

function positiveInteger(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && decimal.test(value))) return 0
  const count = Math.trunc(Number(value))
  return Number.isSafeInteger(count) && count > 0 ? count : 0
}

// A new invitation stores its quota in the signed INT remaining column.
export function invitationQuota(value) {
  const quota = positiveInteger(value)
  return quota <= 2_147_483_647 ? quota : 0
}

export function invitationTtl(value, createdAt) {
  // Validate before HSET. Redis does not undo earlier writes if EXPIRE fails.
  const seconds = positiveInteger(value)
  return seconds && Number.isSafeInteger(createdAt + seconds) ? seconds : 7 * 24 * 60 * 60
}
