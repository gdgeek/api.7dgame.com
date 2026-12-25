import { clearCors } from './http.js'
import { randomUUID } from 'node:crypto'
import { access, constants, readFile } from 'node:fs/promises'
import { getHeapStatistics } from 'node:v8'
import { join } from 'node:path'
import swaggerUi from 'swagger-ui-dist'
import translations from './translations.json' with { type: 'json' }
import schema from './openapi.json' with { type: 'json' }
import { enabled, secretMatches, localDate, now } from './identity/common.js'
import { miniLoginEnabled } from './identity/mini-login.js'
import { wechatLoginEnabled } from './identity/wechat.js'
import { sharedWritePhase } from './identity/provider.js'
import { codeSettings, loginCodeClockError } from './identity/codes.js'
import { syncMetaResources, syncVerseMetas } from './scenes/models.js'

export function deployment({ env, header }) {
  header('Cache-Control', 'no-store')
  const local = /^(local|private)$/i.test(env.DEPLOYMENT_MODE)
  const driver = env.FILE_STORAGE_DRIVER?.toLowerCase()
  const features = {}
  for (const [key, flag] of Object.entries({
    cosStorage: 'COS_STORAGE', cosImageProcessing: 'COS_IMAGE_PROCESSING', ai3dGenerator: 'AI_3D_GENERATOR',
    wechatLogin: 'WECHAT_LOGIN', appleLogin: 'APPLE_LOGIN', geoIpLocale: 'GEO_IP_LOCALE',
    analytics: 'ANALYTICS', externalCdn: 'EXTERNAL_CDN',
  })) features[key] = key === 'wechatLogin' ? wechatLoginEnabled(env) : enabled(env['ENABLE_' + flag], !local)
  features.wechatMiniLogin = miniLoginEnabled(env)
  return {
    deploymentMode: local ? 'local' : 'cloud',
    storageDriver: ['cos', 'local'].includes(driver) ? driver : local ? 'local' : 'cos',
    storage: {
      publicBaseUrl: env.LOCAL_STORAGE_PUBLIC_BASE_URL || '/storage', publicBucket: env.LOCAL_STORAGE_PUBLIC_BUCKET || 'store',
      privateBucket: env.LOCAL_STORAGE_PRIVATE_BUCKET || 'raw', tempBucket: env.LOCAL_STORAGE_TEMP_BUCKET || 'temp',
    }, features,
  }
}

async function timed(fn) {
  const start = performance.now()
  try {
    await fn()
    return { status: 'up', responseTime: Math.round(performance.now() - start) }
  } catch {
    return { status: 'down', responseTime: Math.round(performance.now() - start), error: 'dependency_unavailable' }
  }
}

function redisInfo(text) {
  const values = {}
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i > 0 && !line.startsWith('#')) values[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  return values
}

export async function loginCodeHealth(ctx) {
  const { env, redis } = ctx
  const fail = error => ({ status: 'down', required: true, error })
  let settings
  try { settings = codeSettings(env) } catch { return fail('protocol_mismatch') }
  if (settings.write === 'database') return { status: 'skipped', required: false }
  try {
    const error = await loginCodeClockError(ctx, settings)
    if (error) return fail(error)
    const { used_memory: used, maxmemory: cap, maxmemory_policy: policy } = redisInfo(await redis.info('memory'))
    const { evicted_keys: evicted } = redisInfo(await redis.info('stats'))
    if (![used, cap, evicted].every(v => /^(0|[1-9]\d{0,18})$/.test(v) && BigInt(v) <= 9223372036854775807n) || +cap < 1) {
      return fail('redis_memory_configuration')
    }
    if (policy?.toLowerCase() !== 'noeviction') return fail('redis_eviction_policy')
    if (used / cap >= 0.8) return fail('redis_memory_threshold')
    if (+evicted) return fail('redis_evictions_detected')
    return {
      status: 'up', required: true, protocol: 'login-code-v1', protocol_fingerprint: settings.fingerprint,
      redis_database: Number(env.REDIS_DB || 0), active_window_seconds: 60, record_retention_seconds: 300,
      issue_window_seconds: 60, issue_limit: settings.limit,
      limiter: 'redis-zset-sliding-window', clock_sync: 'within_1s', memory_alert_threshold_percent: 80,
      memory_usage: 'below_threshold', maxmemory_policy: 'noeviction', eviction_alert: 'configured_zero',
    }
  } catch { return fail('dependency_unavailable') }
}

export async function health(ctx) {
  const { env, db, redis } = ctx
  const checks = {
    database: await timed(() => db.query('SELECT 1')),
    redis: await timed(async () => { if (await redis.ping() !== 'PONG') throw new Error() }),
  }
  const loginCode = await loginCodeHealth(ctx)
  if (loginCode.required) checks.login_code = loginCode
  const down = Object.values(checks).some(c => c.status === 'down')
  if (down) ctx.status(503)
  const timestamp = new Date(Date.now() + 28800000).toISOString().slice(0, 19) + '+08:00'
  const phase = sharedWritePhase(env)
  return { status: down ? 'unhealthy' : 'healthy', timestamp, checks, runtime: 'nodejs', gitCommit: env.GIT_COMMIT, version: env.BUILD_TIME,
    ...(phase === 'off' ? {} : { sharedWritePhase: phase }) }
}

// PHP parse_url preserves spelling, accepts protocol-relative URLs and
// treats a bare name as a path. WHATWG URL would lowercase and punycode it.
function domainName(url) {
  const authority = /^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#]+)/i.exec(url)?.[1]
  if (!authority) return url
  const host = authority.slice(authority.lastIndexOf('@')+1)
  const parts = /^(\[[^\]]+\]|[^:]+)(?::(\d{0,5}))?$/.exec(host)
  if (!parts || +parts[2] > 65535) return url
  return parts[1].split('.').slice(-2).join('.')
}

// Like the per-installation Yii file cache, keep keys separate by database
// and locale. Limit the number retained when clients provide arbitrary URLs.
const domainCaches = new WeakMap()
async function domain({ req, db, host, query }) {
  const { origin, referer } = req.headers
  const name = domainName(String(query.url ?? (origin || referer || host)))
  const requested = query.lang || req.headers['accept-language']?.split(/[,;]/)[0]
  const lang = requested && /^[a-z0-9_-]+$/i.test(requested) ? requested : 'zh-CN'
  const key = JSON.stringify([name,lang])
  let cache = domainCaches.get(db)
  if (!cache) domainCaches.set(db,cache=new Map())
  const item = cache.get(key)
  if (item && item.expires > Date.now()) return item.info
  const locale = Object.keys(translations).find(v => v.toLowerCase() === lang.toLowerCase())
  const t = s => translations[locale]?.[s] || s
  const row = await db.one('SELECT * FROM domain WHERE domain=? LIMIT 1', [name])
  const links = typeof row?.links === 'string' ? JSON.parse(row.links) : row?.links
  const info = {
    domain: row?.domain || name, title: t(row?.title && row.title !== '0' ? row.title : '不加班AR创作平台'),
    description: t(row?.description && row.description !== '0' ? row.description : '让每个人都可以快乐的创造世界。'),
    keywords: t(row?.keywords && row.keywords !== '0' ? row.keywords : 'AR, User-Generated Content, Education, Teaching, No Overtime'),
    author: t(row?.author && row.author !== '0' ? row.author : '上海不加班网络科技有限公司'),
    links: (links?.length ? links : [
      { name: '沪ICP备15039333号', url: 'https://beian.miit.gov.cn/' },
      { name: '上海不加班网络科技有限公司', url: 'https://www.bujiaban.com' },
    ]).map(link => ({ name: t(link.name), url: link.url })),
  }
  cache.delete(key)
  if (cache.size >= 512) cache.delete(cache.keys().next().value)
  cache.set(key,{info, expires:Date.now() + 3600_000})
  return info
}

function swagger(ctx) {
  const { env, req, header } = ctx
  if (env.SWAGGER_ENABLED === 'false') {
    // The non-REST controller throws before its action. Yii formats the
    // failure through the same error action as an unmatched URL.
    header('Vary', 'Accept, Origin')
    ctx.status(404)
    return { statusCode: 404 }
  }
  const provided = req.headers.authorization?.match(/^Basic (.+)$/i)?.[1] || ''
  if (!env.SWAGGER_USERNAME || !env.SWAGGER_PASSWORD ||
      !secretMatches(Buffer.from(provided, 'base64').toString(), env.SWAGGER_USERNAME + ':' + env.SWAGGER_PASSWORD)) {
    clearCors(ctx)
    ctx.status(401)
    header('WWW-Authenticate', 'Basic realm="Swagger API Documentation"')
    header('Content-Type', 'text/html; charset=UTF-8')
    return '需要认证才能访问 API 文档'
  }
  if (ctx.route.endsWith('/json-schema')) return schema
  header('Content-Type', 'text/html; charset=UTF-8')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>API 文档 - Swagger UI</title>
    <link rel="stylesheet" href="/swagger-ui/swagger-ui.css">
    <style>
        body { margin: 0; padding: 0; }
        .swagger-ui .topbar { display: none; }
    </style>
</head>
<body>
    <div id="swagger-ui"></div>
    <script src="/swagger-ui/swagger-ui-bundle.js"></script>
    <script>
        window.onload = function() {
            SwaggerUIBundle({
                url: "/swagger/json-schema",
                dom_id: '#swagger-ui',
                deepLinking: true,
                presets: [
                    SwaggerUIBundle.presets.apis,
                    SwaggerUIBundle.SwaggerUIStandalonePreset
                ],
                layout: "BaseLayout"
            });
        };
    </script>
</body>
</html>`
}

const publicFiles = new Map([
  ['/robots.txt', 'text/plain; charset=UTF-8'],
  ['/.well-known/apple-app-site-association', 'application/json'],
  ['/apple-app-site-association', 'application/json'],
  ['/favicon.ico', 'image/x-icon'],
  ['/css/site.css', 'text/css; charset=UTF-8'],
  ['/Toolbar.js', 'application/javascript; charset=UTF-8'],
])

export async function staticFile({ path, rawPath, header }) {
  if (rawPath === path && publicFiles.has(path)) {
    const data = await readFile(new URL('./static' + path, import.meta.url))
    header('Content-Type', publicFiles.get(path))
    header('Content-Length', data.length)
    return data
  }
  const mime = { '/swagger-ui/swagger-ui.css': 'text/css', '/swagger-ui/swagger-ui-bundle.js': 'application/javascript' }
  if (Object.hasOwn(mime, path)) {
    header('Content-Type', mime[path])
    return readFile(join(swaggerUi.getAbsoluteFSPath(), path.split('/').pop()))
  }
}

const required = ['version', 'meta', 'verse', 'meta_code', 'verse_code', 'tags', 'property', 'verse_property', 'verse_tags']
async function systemTest({ db, env }) {
  const tables = await db.query('SHOW TABLES')
  const names = new Set(tables.map(row => Object.values(row)[0]))
  const path = env.API_LOG_DIRECTORY || env.YII_LOG_DIRECTORY || join(process.cwd(),'runtime/logs')
  const exists = await access(path).then(()=>true,()=>false)
  const writable = exists && await access(path,constants.W_OK).then(()=>true,()=>false)
  const checks = {
    database_connection: { status: 'ok', message: '数据库连接正常', driver: 'mysql' },
    database_tables: {},
    runtime: { name: process.release.name, version: process.versions.node, heapLimitBytes: getHeapStatistics().heap_size_limit },
    dependencies: {},
    log_directory: { path, exists, writable, status: writable ? 'ok' : 'error' },
    database_permissions: { status: 'ok', message: '数据库查询权限正常' }, data_statistics: {},
  }
  for (const table of required) {
    const exists = names.has(table)
    checks.database_tables[table] = { exists, status: exists ? 'ok' : 'missing' }
    if (exists && ['version','verse','meta'].includes(table)) {
      checks.data_statistics[table + '_count'] = (await db.one('SELECT COUNT(*) n FROM ' + table)).n
    }
  }
  for (const [name, helper] of Object.entries({ randomUUID, syncMetaResources, syncVerseMetas })) {
    const exists = typeof helper === 'function'
    checks.dependencies[name] = { available: exists, status: exists ? 'ok' : 'missing' }
  }
  const passed = writable && required.every(name => names.has(name)) &&
    Object.values(checks.dependencies).every(check => check.available)
  return {
    status: passed ? 'ok' : 'error', message: passed ? '所有检查通过' : '部分检查失败，请查看详情',
    timestamp: localDate(now()), environment: env.NODE_ENV || env.YII_ENV || 'production', debug: enabled(env.YII_DEBUG), checks,
  }
}

async function upgrade(ctx) {
  const { db } = ctx
  const result = { version: { status: 'success' }, tags: {
    public: { status: 'skipped', message: 'Public visibility is controlled only by property.key=public.' },
    checkin: { status: 'skipped', key: 'checkin', message: 'Tag with key "checkin" not found' },
  } }
  if (!await db.one('SELECT id FROM version WHERE number=1')) {
    await db.query("INSERT INTO version (name, number, created_at, info) VALUES ('Initial Version',1,?,JSON_QUOTE('The first version of the system.')) ON DUPLICATE KEY UPDATE number=1", [localDate(now())])
  }
  await db.transaction(async tx => {
    const tag = await tx.one("SELECT * FROM tags WHERE `key`='checkin' FOR UPDATE")
    if (!tag) return
    const existing = await tx.one("SELECT id FROM property WHERE `key`='checkin'")
    const property = existing?.id ?? (await tx.query("INSERT INTO property (`key`, info) VALUES ('checkin', JSON_QUOTE(?))", [tag.name])).insertId
    const verses = await tx.query('SELECT v.id,v.name FROM verse v JOIN verse_tags vt ON vt.verse_id=v.id WHERE vt.tags_id=?',[tag.id])
    // The original schema has no unique index on (verse_id, property_id).
    // The tag row lock and anti-join make a second upgrade a no-op.
    const links = await tx.query(`INSERT INTO verse_property (verse_id,property_id)
      SELECT DISTINCT vt.verse_id, ? FROM verse_tags vt WHERE vt.tags_id=?
      AND NOT EXISTS (SELECT 1 FROM verse_property vp WHERE vp.verse_id=vt.verse_id AND vp.property_id=?)`,[property,tag.id,property])
    result.tags.checkin = { status:'success',key:'checkin',property_created:!existing,count:verses.length,verse_properties_created:links.affectedRows,verses,errors:[] }
  })
  for (const type of ['meta', 'verse']) {
    const stats = result[type] = { total: 0, success: 0, fail: 0, errors: [] }
    let cursor = 0
    for (;;) {
      const rows = await db.query('SELECT id FROM ' + type + ' WHERE id>? ORDER BY id LIMIT 100', [cursor])
      if (!rows.length) break
      for (const { id } of rows) {
        cursor = id
        stats.total++
        try {
          await db.transaction(async tx => {
            const row = await tx.one('SELECT * FROM ' + type + ' WHERE id=? FOR UPDATE', [id])
            if (!row.uuid) await tx.query('UPDATE ' + type + ' SET uuid=? WHERE id=?', [randomUUID(), id])
            await (type === 'meta' ? syncMetaResources : syncVerseMetas)({ ...ctx, db: tx }, row)
            // afterFind() hydrates both-null legacy fields in memory.
            // Yii only persists an update for a partially populated code row.
            await tx.query(`UPDATE ${type}_code x JOIN code c ON c.id=x.code_id
              SET x.lua=IF(c.lua IS NULL OR BINARY c.lua IN ('','0'),x.lua,c.lua),
                  x.js=IF(c.js IS NULL OR BINARY c.js IN ('','0'),x.js,c.js)
              WHERE x.${type}_id=? AND (x.lua IS NOT NULL OR x.js IS NOT NULL)`,[id])
          })
          stats.success++
        } catch { stats.fail++; stats.errors.push({ id, message: 'Upgrade failed' }) }
      }
    }
  }
  return result
}

export const routes = {
  'health/index': health, 'v1/domain/info': domain,
  'swagger/index': swagger, 'swagger/json-schema': swagger,
  'v1/system/deployment': deployment, 'v1/system/test': systemTest, 'v1/system/upgrade': upgrade,
}
