import { randomUUID } from 'node:crypto'
import { canonical, decoded, digest, revision, timestamp, validUuid } from './canonical.js'
import { assertEditable, codeRow, metaIds, verseResources } from './models.js'
import { compactData, defaultPolygenInfo, emptyInfo, fileById } from '../assets/models.js'
import { publicUrl } from '../assets/subtitles.js'
import { subtitlesEnabled } from '../assets/access.js'
import { positive } from './listing.js'
import { confirmResources } from './dependencies.js'

const maxBodyBytes = 8 * 1024 ** 2
const sceneBudgetBytes = 512 * 1024 ** 2
const columns = ['publication_version_id', 'scene_id', 'snapshot_id', 'actor_id', 'operation_id',
  'source_server_revision', 'schema_version', 'language', 'content_hash', 'byte_length', 'created_at']
const metadata = row => Object.fromEntries(columns.map(k => [k.replace(/_(.)/g, (_, c) => c.toUpperCase()), row[k]]))
const json = value => JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')

export function retained(ctx) {
  const value = ctx.env.WEBMCP_PUBLICATION_RETAINED_VERSIONS || '20'
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 64) ctx.error(503, 'publication_retention_configuration_invalid')
  return Number(value)
}

export async function checkStorage(ctx) {
  const tables = ['verse', 'verse_code', 'code', 'meta', 'meta_code', 'verse_meta', 'meta_resource', 'resource',
    'file', 'manager', 'verse_space', 'space', 'snapshot', 'webmcp_operation', 'scene_publication_revision']
  if (subtitlesEnabled(ctx.env)) tables.push('resource_subtitle')
  const rows = await ctx.db.query('SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?)', [tables])
  const engines = new Map(rows.map(row => [row.TABLE_NAME, row.ENGINE?.toLowerCase()]))
  if (tables.some(name => engines.get(name) !== 'innodb')) ctx.error(503, 'publication_storage_not_ready')
}

async function snapshotFile(ctx, id) {
  if (!id) return null
  const file = await fileById(ctx, id)
  if (!file) ctx.error(400, 'A referenced file is missing; review resources before publishing')
  return file
}

function reference(file) {
  if (!file) return null
  const { url, ...ref } = file
  return ref
}

async function snapshotResource(ctx, row) {
  const { id, name, uuid, type, created_at, image_id } = row
  let info = decoded(row.info)
  if (type === 'polygen' && emptyInfo(info)) info = defaultPolygenInfo
  return { id, name, uuid, type, created_at, image_id, info: info == null || typeof info === 'string' ? info : json(info),
    file: await snapshotFile(ctx, row.file_id), image: await snapshotFile(ctx, image_id) }
}

async function attachSubtitles(ctx, sceneId, resources) {
  if (!subtitlesEnabled(ctx.env)) return
  const mediaIds = resources.filter(r => ['audio', 'video'].includes(r.type)).map(r => r.id)
  if (!mediaIds.length) return
  const bindings = await ctx.db.query(`SELECT s.*, b.media_resource_id FROM resource_subtitle b
    JOIN resource m ON m.id=b.media_resource_id JOIN resource s ON s.id=b.subtitle_resource_id AND s.author_id=m.author_id
    WHERE b.media_resource_id IN (?) AND s.type='subtitle' ORDER BY s.id,b.media_resource_id`, [mediaIds])
  const positions = new Map(resources.map((r, i) => [r.id, i]))
  const captured = new Set()
  for (const row of bindings) {
    const media = resources[positions.get(row.media_resource_id)]
    let info = decoded(decoded(media.info))
    if (info == null || info === '' || (Array.isArray(info) && !info.length)) info = {}
    if (typeof info !== 'object' || Array.isArray(info)) ctx.error(400, 'Invalid info for media resource ' + row.media_resource_id)
    info.subtitleResourceId = row.id
    media.info = json(info)
    if (captured.has(row.id)) continue
    const entry = await snapshotResource(ctx, row)
    entry.file.url = publicUrl(ctx, row.author_id, entry.file) ?? `${ctx.host}/v1/verses/${sceneId}/snapshot/subtitles/${row.file_id}`
    entry.file.key = entry.file.md5 + '.json'
    resources[positions.get(row.id) ?? resources.length] = entry
    captured.add(row.id)
  }
}

function script(ctx, type, code) {
  const prefix = ctx.query.cl ? '' : type === 'verse' ? 'local verse = {}\n local is_playing = false\n' : "local meta = {}\nlocal index = ''\n"
  const value = code?.[ctx.query.cl ?? 'lua'] ?? ''
  return value.includes(prefix) ? value : prefix + value
}

async function capture(ctx, scene, code) {
  const { db } = ctx
  const data = decoded(decoded(scene.data, true))
  const modules = data?.children?.modules
  if (!Array.isArray(modules) || !modules.length) ctx.error(400, 'The scene is empty. Add at least one entity before publishing.')
  const ids = metaIds(data)
  const rows = ids.length ? await db.query('SELECT * FROM meta WHERE id IN (?) ORDER BY id', [ids]) : []
  if (rows.length !== ids.length) ctx.error(400, 'A scene entity is missing; review dependencies before publishing')
  const metas = []
  for (const row of rows) {
    const { id, uuid, title, prefab } = row
    metas.push({ id, uuid, title, prefab, type: prefab === 0 ? 'entity' : 'prefab', data: json(decoded(row.data)),
      events: json(decoded(row.events)), code: script(ctx, 'meta', await codeRow(ctx, 'meta', id)) })
  }
  const resources = []
  for (const row of await db.query(verseResources + ' ORDER BY r.id', [scene.id])) resources.push(await snapshotResource(ctx, row))
  // The warning key describes the stored measurements before subtitle enrichment.
  const originals = resources.map(row => ({ ...row }))
  await attachSubtitles(ctx, scene.id, resources)
  const managers = (await db.query('SELECT type,data FROM manager WHERE verse_id=? ORDER BY id', [scene.id]))
    .map(row => ({ type: row.type, data: json(decoded(row.data)) }))
  const linked = await db.one('SELECT s.* FROM space s JOIN verse_space v ON v.space_id=s.id WHERE v.verse_id=?', [scene.id])
  const space = linked ? { type: compactData(linked.data, linked.image_id)?.provider ?? null,
    image: await snapshotFile(ctx, linked.image_id), mesh: await snapshotFile(ctx, linked.mesh_id), file: await snapshotFile(ctx, linked.file_id) } : null
  const runtime = { uuid: scene.uuid, code: script(ctx, 'verse', code), data: json(data), metas, resources, managers, space }
  const image = await snapshotFile(ctx, scene.image_id)
  confirmResources(ctx, scene.id, metas, originals)
  // Archive only file references, never access URLs, while retaining resolved URLs in the runtime snapshot.
  const body = {
    schemaVersion: 1, language: ctx.query.cl ?? 'lua',
    scene: { id: scene.id, uuid: scene.uuid, name: scene.name, description: scene.description ?? '', authorId: scene.author_id, image: reference(image) },
    runtime: { ...runtime, resources: resources.map(r => ({ ...r, file: reference(r.file), image: reference(r.image) })),
      space: space && { ...space, image: reference(space.image), mesh: reference(space.mesh), file: reference(space.file) } },
    dependencies: { spaceId: linked?.id ?? null, versions: null, resourceBytesArchived: false, fileAccess: 'resolve_current_authorized_file' }
  }
  return { runtime, image, body }
}

async function saveSnapshot(ctx, scene, runtime) {
  const old = await ctx.db.one('SELECT id FROM snapshot WHERE verse_id=? LIMIT 1', [scene.id])
  const fields = { ...runtime, verse_id: scene.id, created_by: ctx.user.id }
  const column = await ctx.db.one("SELECT DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='snapshot' AND COLUMN_NAME='data'")
  // Yii stores the runtime's serialized data string as a JSON scalar on native JSON schemas.
  if (column?.DATA_TYPE === 'json') fields.data = json(runtime.data)
  for (const key of ['metas', 'resources', 'managers', 'space']) if (fields[key] != null) fields[key] = json(fields[key])
  if (!old) return (await ctx.db.query('INSERT INTO snapshot SET ?,created_at=NOW()', [fields])).insertId
  await ctx.db.query('UPDATE snapshot SET ? WHERE id=?', [fields, old.id])
  return old.id
}

export async function publish(ctx, scene, operationId) {
  const { db } = ctx
  const retain = retained(ctx)
  const code = await codeRow(ctx, 'verse', scene.id)
  const { body, runtime, image } = await capture(ctx, scene, code)
  let stored
  try { stored = canonical(body, 60) } catch (error) {
    if (error instanceof RangeError) ctx.error(400, 'publication_too_deep')
    throw error
  }
  const size = Buffer.byteLength(stored)
  if (size > maxBodyBytes) ctx.error(413, 'publication_too_large')
  const snapshotId = await saveSnapshot(ctx, scene, runtime)
  const archive = { publication_version_id: randomUUID(), scene_id: scene.id, snapshot_id: snapshotId, actor_id: ctx.user.id,
    operation_id: operationId, source_server_revision: revision(scene, code), schema_version: 1, language: body.language,
    canonical_body: stored, content_hash: digest(stored), byte_length: size, created_at: timestamp() }
  await db.query('INSERT INTO scene_publication_revision SET ?', [archive])
  const cutoff = await db.one('SELECT id FROM scene_publication_revision WHERE scene_id=? AND byte_length>0 ORDER BY id DESC LIMIT 1 OFFSET ?', [scene.id, retain - 1])
  if (cutoff) await db.query("UPDATE scene_publication_revision SET canonical_body='',byte_length=0 WHERE scene_id=? AND id<? AND byte_length>0", [scene.id, cutoff.id])
  const usage = await db.one('SELECT SUM(byte_length) AS bytes FROM scene_publication_revision WHERE scene_id=?', [scene.id])
  if (Number(usage.bytes) > sceneBudgetBytes) ctx.error(507, 'publication_capacity_exceeded')
  return { ...runtime, image, id: snapshotId, snapshotId, name: scene.name, description: scene.description ?? '',
    publicationVersionId: archive.publication_version_id, contentHash: archive.content_hash, schemaVersion: 1, language: body.language }
}

export function verifyArchive(ctx, row) {
  const body = row.canonical_body
  const bytes = Buffer.byteLength(body)
  if (!Number(row.byte_length) && !bytes) ctx.error(410, 'publication_version_expired')
  const parsed = decoded(body)
  const runtime = parsed?.runtime
  if (bytes > maxBodyBytes || bytes !== Number(row.byte_length) || digest(body) !== row.content_hash ||
    row.schema_version !== 1 || parsed?.schemaVersion !== 1 || parsed?.scene?.id !== row.scene_id ||
    parsed.language !== row.language || !['lua', 'js'].includes(row.language) || typeof runtime?.data !== 'string' ||
    typeof runtime.code !== 'string' || ![runtime.metas, runtime.resources, runtime.managers].every(Array.isArray) ||
    parsed?.dependencies?.resourceBytesArchived !== false) ctx.error(500, 'publication_corrupt')
  return { ...metadata(row), canonicalBody: body, integrity: 'verified', resourceBytesArchived: false }
}

export async function publication(ctx, action) {
  const { db } = ctx
  const id = positive(ctx, ctx.params.id, 'id')
  const scene = await db.one('SELECT id,author_id FROM verse WHERE id=?', [id])
  if (!scene) ctx.error(404, 'Scene not found')
  await assertEditable(ctx, 'verse', scene)
  if (action === 'publication') {
    const snapshot = await db.one('SELECT id,uuid FROM snapshot WHERE verse_id=? ORDER BY id DESC LIMIT 1', [id])
    return { sceneId: id, published: !!snapshot, snapshotId: snapshot?.id ?? null, snapshotUuid: snapshot?.uuid ?? null, verification: 'current_snapshot' }
  }
  if (action === 'publication-version') {
    const version = ctx.params.publicationVersionId
    if (!validUuid(version)) ctx.error(400, 'Invalid publication version')
    const row = await db.one('SELECT * FROM scene_publication_revision WHERE scene_id=? AND publication_version_id=?', [id, version.toLowerCase()])
    if (!row) ctx.error(404, 'publication_version_not_found')
    return verifyArchive(ctx, row)
  }
  const { limit = 20, before = 0 } = ctx.query
  if (![limit, before].every(v => ['number', 'string'].includes(typeof v) && /^(0|[1-9]\d*)$/.test(v) && Number.isSafeInteger(+v)) ||
      +limit < 1 || +limit > 50) ctx.error(400, 'Invalid history pagination')
  const stats = await db.one(`SELECT COALESCE(SUM(byte_length>0),0) AS total, COALESCE(SUM(byte_length),0) AS bytes,
    COALESCE(SUM(byte_length=0 AND canonical_body=''),0) AS expired FROM scene_publication_revision WHERE scene_id=?`, [id])
  const rows = await db.query(`SELECT id,${columns.join(',')} FROM scene_publication_revision WHERE scene_id=?
    AND byte_length>0 AND (?=0 OR id<?) ORDER BY id DESC LIMIT ?`, [id, +before, +before, +limit + 1])
  return { sceneId: id, items: rows.slice(0, +limit).map(metadata), nextBefore: rows.length > +limit ? Number(rows[limit - 1].id) : null,
    historyStatus: Number(stats.total) === 0 ? 'history_unavailable' : 'available', total: Number(stats.total), totalBytes: Number(stats.bytes),
    maxBodyBytes, sceneBudgetBytes, capacityWarning: Number(stats.bytes) >= 400 * 1024 ** 2,
    retention: { maxVersions: retained(ctx), expiredVersions: Number(stats.expired), policy: 'latest_versions', expiredVersionHttpStatus: 410 },
    resourceBytesArchived: false }
}
