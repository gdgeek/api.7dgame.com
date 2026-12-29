import { randomUUID } from 'node:crypto'
import { canonical, decoded, digest, legacySceneData, revision, timestamp, validUuid } from './canonical.js'
import { assertEditable, metaIds } from './models.js'
import { codeRow, codesById } from './codes.js'
import { currentSnapshot, saveSnapshot, snapshotJson as json } from './snapshots.js'
import { captureAssets } from './publication-assets.js'
import { subtitlesEnabled } from '../assets/access.js'
import { positive } from './listing.js'
import { confirmResources } from './dependencies.js'

const maxBodyBytes = 8 * 1024 ** 2
const sceneBudgetBytes = 512 * 1024 ** 2
const columns = ['publication_version_id', 'scene_id', 'snapshot_id', 'actor_id', 'operation_id',
  'source_server_revision', 'schema_version', 'language', 'content_hash', 'byte_length', 'created_at']
const metadata = row => Object.fromEntries(columns.map(k => [k.replace(/_(.)/g, (_, c) => c.toUpperCase()), row[k]]))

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

function reference(file) {
  if (!file) return null
  const { url, ...ref } = file
  return ref
}

function script(ctx, type, code) {
  const prefix = ctx.query.cl ? '' : type === 'verse' ? 'local verse = {}\n local is_playing = false\n' : "local meta = {}\nlocal index = ''\n"
  const value = code?.[ctx.query.cl ?? 'lua'] ?? ''
  return value.includes(prefix) ? value : prefix + value
}

async function capture(ctx, scene, code) {
  const { db } = ctx
  const data = legacySceneData(decoded(scene.data, true))
  const modules = data?.children?.modules
  if (!Array.isArray(modules) || !modules.length) ctx.error(400, 'The scene is empty. Add at least one entity before publishing.')
  const ids = metaIds(data)
  const rows = ids.length ? await db.query('SELECT * FROM meta WHERE id IN (?) ORDER BY id', [ids]) : []
  if (rows.length !== ids.length) ctx.error(400, 'A scene entity is missing; review dependencies before publishing')
  const scripts = await codesById(db, 'meta', ids)
  const metas = []
  for (const row of rows) {
    const { id, uuid, title, prefab } = row
    metas.push({ id, uuid, title, prefab, type: prefab === 0 ? 'entity' : 'prefab', data: json(decoded(row.data)),
      events: json(decoded(row.events)), code: script(ctx, 'meta', scripts.get(id)) })
  }
  const { resources, originals, space, spaceId, image } = await captureAssets(ctx, scene)
  const managers = (await db.query('SELECT type,data FROM manager WHERE verse_id=? ORDER BY id', [scene.id]))
    .map(row => ({ type: row.type, data: json(decoded(row.data)) }))
  const runtime = { uuid: scene.uuid, code: script(ctx, 'verse', code), data: json(data), metas, resources, managers, space }
  confirmResources(ctx, scene.id, metas, originals)
  // Archive only file references, never access URLs, while retaining resolved URLs in the runtime snapshot.
  const body = {
    schemaVersion: 1, language: ctx.query.cl ?? 'lua',
    scene: { id: scene.id, uuid: scene.uuid, name: scene.name, description: scene.description ?? '', authorId: scene.author_id, image: reference(image) },
    runtime: { ...runtime, resources: resources.map(r => ({ ...r, file: reference(r.file), image: reference(r.image) })),
      space: space && { ...space, image: reference(space.image), mesh: reference(space.mesh), file: reference(space.file) } },
    dependencies: { spaceId, versions: null, resourceBytesArchived: false, fileAccess: 'resolve_current_authorized_file' }
  }
  return { runtime, image, body }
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
    const snapshot = await currentSnapshot(db, id)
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
