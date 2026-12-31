import { parseIntegerJson } from './json-integers.js'
import { xml } from './format.js'
import { STATUS_CODES } from 'node:http'
import { isIP } from 'node:net'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import qs from 'qs'
import Busboy from 'busboy'
import contract from './routes.json' with { type: 'json' }

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const allowedHeaders = ['accept', 'authorization', 'content-type', 'x-requested-with', 'x-csrf-token', 'idempotency-key', 'if-match']
const exposed = ['X-Pagination-Total-Count', 'X-Pagination-Page-Count', 'X-Pagination-Current-Page', 'X-Pagination-Per-Page',
  'X-Identity-IAM-Role-Write', ...['Decision', 'Correlation', 'Route', 'Entry', 'Actor', 'Selector-Kind'].map(x => 'X-Identity-IAM-Role-Write-' + x),
  'X-Identity-IAM-AuthZ-Probe-Evidence']

export function origin(value) {
  const match = /^(https?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(value)
  if (!match) return
  const [, scheme, host, port] = match.map(v => v?.toLowerCase())
  if (port && (+port < 1 || +port > 65535)) return
  if (host.startsWith('[') && isIP(host.slice(1,-1)) !== 6) return
  if (scheme === 'http' && !['localhost', '127.0.0.1', '[::1]'].includes(host)) return
  if (!isIP(host.replace(/^\[|\]$/g, '')) && (/^[0-9.]+$/.test(host) || host.length > 253 ||
      host.split('.').some(p => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p)))) return
  return scheme + '://' + host + (port && +port !== (scheme === 'https' ? 443 : 80) ? ':' + Number(port) : '')
}

// Some legacy handlers exit directly, bypassing Yii's beforeSend CORS hook.
export function clearCors({ res }) {
  for (const name of res.getHeaderNames()) {
    if (name === 'vary' || name.startsWith('access-control-')) res.removeHeader(name)
  }
}

export function cors({ req, env, header, route }) {
  const preflight = req.method === 'OPTIONS' && req.headers['access-control-request-method']
  const negotiate = route && !route.startsWith('swagger/') &&
    !/^v1\/scene-package\/(?:import|export)-zip$/.test(route)
  header('Vary', preflight || !negotiate ? 'Origin' : 'Accept, Origin')
  const value = origin(req.headers.origin)
  if (!value || !(env.CORS_ALLOWED_ORIGINS || '').split(',').some(v => origin(v.trim()) === value)) return
  if (req.method === 'OPTIONS') {
    if (!methods.includes(req.headers['access-control-request-method']?.toUpperCase())) return
    header('Access-Control-Allow-Methods', methods.join(', '))
    header('Access-Control-Max-Age', '86400')
    const requested = (req.headers['access-control-request-headers'] || '').split(/[\s,]+/)
      .filter(name => allowedHeaders.includes(name.toLowerCase()) ||
        (route === 'v1/experience-space/options' && name.toLowerCase() === 'x-space-token'))
    if (requested.length) header('Access-Control-Allow-Headers', requested.join(', '))
  }
  header('Access-Control-Allow-Origin', value)
  header('Access-Control-Expose-Headers', exposed.join(', '))
}

export const rules = Object.entries(contract).map(([spec, route]) => {
  const [verbs, path] = spec.split(' ')
  // Yii leaves {verseId} literal in the group rule. Only angle-bracket
  // placeholders become captures here. Do not enable a new DELETE endpoint.
  const pattern = path.replace(/<(\w+)(?::([^>]+))?>/g,
    (_, key, expression) => '(?<' + key + '>' + (expression || '[^/]+') + ')')
  return { route, fallback: !verbs, verbs: (verbs || 'OPTIONS').split(','), path, regex: new RegExp('^/' + pattern + '$') }
})

export function match(method, path) {
  for (const rule of rules) {
    if (!rule.fallback && !rule.verbs.includes(method)) continue
    const result = rule.regex.exec(path)
    if (result) return { route: rule.route, params: { ...result.groups } }
  }
}

export class HttpError extends Error {
  constructor(status, message, extras) {
    super(message ?? STATUS_CODES[status])
    this.status = status
    this.extras = extras
  }
}
export function error(status, message, extras) { throw new HttpError(status, message, extras) }

export function respond(ctx, data) {
  const { res } = ctx
  if (res.headersSent || res.writableEnded) return
  if (res.statusCode === 204 && !res.hasHeader('Content-Type')) res.setHeader('Content-Type','text/html; charset=UTF-8')
  if (data === undefined || res.statusCode === 204 || res.statusCode === 304) return res.end()
  const raw = Buffer.isBuffer(data) || (typeof data === 'string' && res.hasHeader('Content-Type'))
  const asXml = ctx.format === 'xml' && !res.hasHeader('Content-Type') && !raw
  if (!res.hasHeader('Content-Type')) res.setHeader('Content-Type', (asXml ? 'application/xml' : 'application/json') + '; charset=UTF-8')
  // Yii REST HEAD responses have no entity length. Storage sets its own
  // download length independently before the raw response ends.
  if (ctx.req?.method === 'HEAD') return res.end()
  const body = raw ? data : asXml ? xml(data) : JSON.stringify(data)
  if (Buffer.isBuffer(body)) {
    res.setHeader('Content-Length', body.length)
    return res.end(body)
  }
  // Only file responses advertise an entity length in the reference.
  res.write(body)
  res.end()
}

function pagination(ctx, total, defaultSize = 20, maxSize = 50, fixedSize = false) {
  const integer = (v, fallback) => /^-?\d+$/.test(v) ? Number(v) : fallback
  const limit = fixedSize ? defaultSize : Math.min(maxSize, Math.max(1, integer(ctx.query['per-page'], defaultSize)))
  const pageCount = Math.ceil(total / limit)
  const page = Math.max(1, Math.min(pageCount, integer(ctx.query.page, 1)))
  for (const [key, value] of Object.entries({ 'Total-Count': total, 'Page-Count': pageCount, 'Current-Page': page, 'Per-Page': limit })) {
    ctx.header('X-Pagination-' + key, String(value))
  }
  const links = { self: page }
  if (pageCount > 0) Object.assign(links, { first: 1, last: pageCount })
  if (page > 1) links.prev = page - 1
  if (page < pageCount) links.next = page + 1
  ctx.header('Link', Object.entries(links).map(([rel, n]) => {
    const url = new URL(ctx.host + ctx.req.url)
    url.searchParams.set('page', n)
    if (limit !== defaultSize) url.searchParams.set('per-page', limit)
    else url.searchParams.delete('per-page')
    return '<' + url.href + '>; rel=' + rel
  }).join(', '))
  return { limit, offset: (page - 1) * limit, page, pageCount }
}

const parse = value => qs.parse(value, { plainObjects: true, depth: 12, duplicates: 'last', parameterLimit: 1000 })
export function context(req, res, services) {
  const index = req.url.indexOf('?')
  const rawPath = index < 0 ? req.url : req.url.slice(0, index)
  let path
  try { path = decodeURIComponent(rawPath) } catch { path = '' }
  // Preserve existing PATH_INFO clients.
  const routePath = path.startsWith('/index.php/') ? path.slice(10) : path
  const host = (req.socket.encrypted ? 'https://' : 'http://') + req.headers.host
  // The API owns the public socket. No forwarding header is authoritative,
  // including on loopback where a stale proxy setting used to enable one.
  const ip = req.socket.remoteAddress?.replace(/^::ffff:/, '')
  const ctx = {
    ...services, host, req, res, path, rawPath, ip,
    query: parse(index < 0 ? '' : req.url.slice(index + 1)), ...match(req.method, routePath),
    body: {}, rawBody: Buffer.alloc(0), files: Object.create(null), user: null,
    status: code => { res.statusCode = code }, header: (key, value) => { res.setHeader(key, value) },
    paginate: (...args) => pagination(ctx, ...args), error,
  }
  return ctx
}

async function multipart(ctx, limit) {
  const { req, files } = ctx
  const dir = await mkdtemp(join(tmpdir(), 'xrugc-body-'))
  ctx.cleanup = () => rm(dir, { recursive: true, force: true })
  const fields = new URLSearchParams()
  const writes = []
  let parser, exceeded = false, received = 0
  try {
    parser = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: { fields: 1000, files: 20, fileSize: limit, fieldSize: limit } })
  } catch { error(400, 'Invalid multipart body.') }
  parser.on('field', (key, value, info) => { fields.append(key, value); exceeded ||= info.valueTruncated })
  for (const event of ['filesLimit', 'fieldsLimit']) parser.on(event, () => { exceeded = true })
  parser.on('file', (key, stream, { filename: name, mimeType: type }) => {
    const path = join(dir, String(writes.length))
    const file = files[key] = { name, type, size: 0, path }
    stream.on('data', chunk => { file.size += chunk.length })
    stream.on('limit', () => { exceeded = true })
    writes.push(pipeline(stream, createWriteStream(path, { flags: 'wx', mode: 0o600 })).catch(e => { parser.destroy(e); return e }))
  })
  const counter = new Transform({ transform(chunk, _, cb) {
    received += chunk.length
    if (received > limit) exceeded = true
    cb(null, exceeded ? undefined : chunk)
  } })
  try {
    await pipeline(req, counter, parser)
  } catch {
    error(exceeded ? 413 : 400, 'Invalid multipart body.')
  } finally {
    if ((await Promise.all(writes)).some(Boolean)) error(400, 'Invalid upload.')
  }
  if (exceeded) error(413)
  ctx.body = parse(fields.toString())
}

// Only these writers can carry signed 64-bit numbers through serialization.
const integerRoutes = new Set(['v1/scene-package/import', 'v1/authoring-task/create', 'v1/authoring-task/checkpoint'])

export async function readBody(ctx) {
  const { req } = ctx
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return
  const control = ctx.route.startsWith('v1/task51-stage-b/')
  const mini = ctx.route.startsWith('v1/wechat/mini/')
  if (mini) ctx.header('Cache-Control', 'no-store, private')
  const miniLimit = ctx.route === 'v1/wechat/mini/bind-finish' ? 8192 : 2048
  const limit = mini ? miniLimit : control ? 16384 : 200 * 1024 * 1024
  if (+req.headers['content-length'] > limit) error(413)
  const type = req.headers['content-type']?.split(';')[0].toLowerCase().trim()
  if (mini && type !== 'application/json') error(415, 'Expected application/json.')
  if (!control && type === 'multipart/form-data') return multipart(ctx, limit)
  let length = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > limit) error(413)
    chunks.push(chunk)
  }
  ctx.rawBody = Buffer.concat(chunks)
  if (control || !length) return
  if (type === 'application/json') {
    const parseBody = integerRoutes.has(ctx.route) ? parseIntegerJson : JSON.parse
    try { ctx.body = parseBody(ctx.rawBody.toString()) ?? {} }
    catch { error(400, 'Invalid JSON data in request body: Syntax error.') }
  } else if (type === 'application/x-www-form-urlencoded') ctx.body = parse(ctx.rawBody.toString())
}
