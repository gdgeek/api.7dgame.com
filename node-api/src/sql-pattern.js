// For a bound MySQL LIKE parameter only. Callers decide whether to trim or
// omit the filter. The two surrounding wildcards express a substring search.
export function containsPattern(value) {
  return '%' + String(value).replace(/[\\%_]/g, '\\$&') + '%'
}
