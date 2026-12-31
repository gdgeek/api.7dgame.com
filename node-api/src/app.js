import { negotiate } from './format.js'
import { routes as education } from './education.js'
import { routes as management } from './management.js'
import { createServer, STATUS_CODES } from 'node:http'
import { context, clearCors, cors, HttpError, readBody, respond, rules } from './http.js'
import { guard } from './access.js'
import { routes as identity } from './identity/index.js'
import { routes as scenes } from './scenes/index.js'
import { routes as experienceSpaces } from './experience-spaces/index.js'
import { routes as assets } from './assets/index.js'
import { routes as devices } from './devices.js'
import { routes as organizations } from './organizations.js'
import { routes as platform, staticFile } from './platform.js'

export const routes = { ...education, ...management, ...platform, ...identity, ...scenes, ...experienceSpaces, ...assets, ...devices, ...organizations }

function rejectControlPlane(ctx) {
  const { env, path, rawPath } = ctx
  const control = /^\/(?:index\.php\/)?v1\/task51\/stage-b(?:\/|$)/.test(path)
  // Apply to streamed requests too, including failures before the handler.
  if (control) ctx.header('Cache-Control','no-store, private, max-age=0')
  if (control && Number(ctx.req.headers['content-length']) > 16384) {
    ctx.status(413)
    return true
  }
  const flag = env.TASK51_STAGE_B_COORDINATOR_ENABLED || ''
  const sensitive = !/^(0|false|off|no|)$/i.test(flag.trim()) || env.TASK51_STAGE_B_INTERNAL_TOKEN ||
    env.TASK51_STAGE_B_COORDINATOR_PUBLIC_ORIGIN || env.TASK51_STAGE_B_COORDINATOR_SERVER_PUBLISH_SHA
  if (!control && !sensitive) return false
  if ((control && (path !== rawPath || path.startsWith('/index.php/'))) ||
      !/^(0|false|off|no|)$/i.test(env.YII_DEBUG || '') || (env.YII_ENV || 'prod') !== 'prod') {
    ctx.header('Cache-Control','no-store, private, max-age=0')
    ctx.status(404)
    return true
  }
  return false
}

async function dispatch(ctx) {
  const { req, route } = ctx
  // The retired admin virtual host must never fall through to API handlers,
  // static assets, or a successful preflight.
  const host = req.headers.host
  if (req.headersDistinct.host?.length !== 1 || !/^(?:[\w.-]+|\[[\da-f:.]+\])(?::\d{1,5})?$/i.test(host)) {
    ctx.status(400)
    return { statusCode: 400 }
  }
  if (/^app(?:[.:]|$)/i.test(host)) {
    ctx.header('Cache-Control','no-store')
    ctx.status(410)
    return { statusCode: 410 }
  }
  if (rejectControlPlane(ctx)) return
  cors(ctx)
  if (route?.startsWith('v1/experience-space/')) {
    ctx.header('Cache-Control', 'private, no-store')
    if (req.method === 'OPTIONS') {
      ctx.status(204)
      return
    }
  }
  if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
    ctx.header('Content-Type', 'text/html; charset=UTF-8')
    return
  }
  if (!route) {
    if (['GET','HEAD'].includes(req.method)) {
      const asset = await staticFile(ctx)
      if (asset !== undefined) return asset
    }
    ctx.status(404)
    return { statusCode: 404 }
  }
  // Yii's error handler cannot render a format that has no formatter.
  // This failure precedes authentication and must not dispatch a write.
  if (negotiate(ctx) === false) {
    clearCors(ctx)
    ctx.header('Content-Type', 'text/html; charset=UTF-8')
    ctx.status(500)
    return 'An internal server error occurred.'
  }
  if (route.endsWith('/options')) {
    if (!['v1/subtitle/options', 'v1/plugin-sn/options'].includes(route)) ctx.error(403, '需要登录')
    ctx.header('Allow', ctx.params.id ? 'GET, PUT, PATCH, DELETE, HEAD, OPTIONS' : route === 'v1/subtitle/options' ? 'GET, POST, PUT, OPTIONS' : 'GET, POST, HEAD, OPTIONS')
    return null
  }
  if ((req.method === 'HEAD' && /^v1\/plugin-sn\/(accounts|index|view)$/.test(route)) ||
      (route === 'v1/organization/update' && req.method !== 'POST')) {
    const allowed = req.method === 'HEAD' ? 'GET' : 'POST'
    ctx.header('Allow',allowed)
    ctx.error(405,'Method Not Allowed. This URL can only handle the following request methods: ' + allowed + '.')
  }
  await readBody(ctx)
  await guard(ctx)
  if (route === 'v1/scene-package/import-zip') ctx.format = 'json'
  if (req.method === 'HEAD' && /^v1\/authoring-task\/(index|view)$/.test(route)) {
    ctx.header('Allow','GET')
    ctx.error(405,'Method Not Allowed. This URL can only handle the following request methods: GET.')
  }
  if (/^v1\/(organization|plugin-user|plugin-ar-slam-localization|experience-space)\//.test(route)) ctx.format = 'json'
  return routes[route](ctx)
}

export function application(services) {
  for (const { route } of rules) {
    if (!route.endsWith('/options') && typeof routes[route] !== 'function') throw new Error('Missing handler for ' + route)
  }
  return createServer(async (req, res) => {
    const ctx = context(req, res, services)
    if (services.env.API_ACCESS_LOG === '1') {
      // Only route IDs from the fixed contract. Raw URLs, credentials, request
      // bodies and addresses never enter the access log.
      const start = performance.now()
      res.once('finish', () => console.log(JSON.stringify({
        method: req.method, route: ctx.route ?? null, status: res.statusCode,
        durationMs: Math.round(performance.now() - start),
      })))
    }
    try {
      respond(ctx, await dispatch(ctx))
    } catch (err) {
      if (res.headersSent) return res.destroy()
      const known = err instanceof HttpError
      const status = known ? err.status : 500
      if (!known) {
        // Route IDs and error classes only. Bodies, query strings, keys, SQL and stack traces are private.
        console.error(JSON.stringify({ route: ctx.route, error: err?.name, errno: Number(err?.errno) || undefined }))
      }
      res.statusCode = status
      res.removeHeader('Content-Disposition')
      res.removeHeader('Content-Type')
      // ZIP actions skip REST negotiation. Only the import action itself
      // switches to JSON, after authentication and access checks.
      if (ctx.route === 'v1/scene-package/export-zip' ||
          (ctx.route === 'v1/scene-package/import-zip' && !ctx.format)) {
        ctx.header('Vary','Accept, Origin')
        return respond(ctx, { statusCode: status })
      }
      if (status === 422 && err.extras?.code === 'resource_info_confirmation_required') {
        return respond(ctx, { code: err.extras.code, message: err.message, confirmationKey: err.extras.confirmationKey, warnings: err.extras.warnings })
      }
      respond(ctx, { name: status === 422 ? 'Unprocessable entity' : STATUS_CODES[status], message: known ? err.message : '服务器内部错误。', code: 0, status, ...(known && err.extras) })
    } finally {
      if (ctx.cleanup) await ctx.cleanup().catch(() => console.warn('Upload cleanup failed'))
    }
  })
}
