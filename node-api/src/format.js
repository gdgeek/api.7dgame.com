// Yii REST ContentNegotiator gives _format precedence over the Accept header.
export function negotiate(ctx) {
  const { req, query, route, error } = ctx
  if (route.startsWith('swagger/') || /^v1\/scene-package\/(?:import|export)-zip$/.test(route)) return
  const format = query._format
  if (format !== undefined) {
    if (typeof format !== 'string') error(400, "Invalid data received for GET parameter '_format'.")
    if (format !== 'json' && format !== 'xml') return false
    ctx.format = format
    return
  }
  const accepted = (req.headers.accept || '*/*').split(',').map(part => {
    const [type, ...params] = part.trim().split(/\s*;\s*/)
    return { type, q: Number(params.find(p => p.startsWith('q='))?.slice(2) ?? 1) }
  }).sort((a, b) => b.q - a.q)
  for (const { type } of accepted) {
    if (type === 'application/json') return
    if (type === 'application/xml') {
      ctx.format = 'xml'
      return
    }
  }
  if (!accepted.some(({ type }) => type === '*/*')) error(406, 'None of your requested content types is supported.')
}

function element(key, value) {
  const tag = /^[\p{L}_][\p{L}\p{N}._-]*$/u.test(key) ? key : 'item'
  if (JSON.isRawJSON(value)) value = value.rawJSON
  if (value !== null && typeof value === 'object') {
    const children = Object.entries(value).map(([k, v]) => element(k, v)).join('')
    return children ? '<' + tag + '>' + children + '</' + tag + '>' : '<' + tag + '/>'
  }
  const text = String(value ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;')
  return '<' + tag + '>' + text + '</' + tag + '>'
}

export function xml(data) {
  return data == null ? '' : '<?xml version="1.0" encoding="UTF-8"?>\n' + element('response', data) + '\n'
}

// Legacy Yii fields that carry a JSON-encoded string inside the outer JSON.
export function phpJson(value, replacer) {
  return JSON.stringify(value, replacer).replaceAll('/', '\\/').replace(/[\u0080-\uffff]/g, c =>
    '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}
