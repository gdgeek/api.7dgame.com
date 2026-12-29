import { decoded } from './canonical.js'
import { verseResources } from './verse-contents.js'
import { snapshotJson as json } from './snapshots.js'
import { sceneFiles } from '../assets/page-relations.js'
import { compactData, defaultPolygenInfo, emptyInfo, file } from '../assets/models.js'
import { publicUrl } from '../assets/subtitles.js'
import { subtitlesEnabled } from '../assets/access.js'

function snapshotResource(row, resolve) {
  const { id, name, uuid, type, created_at, image_id } = row
  let info = decoded(row.info)
  if (type === 'polygen' && emptyInfo(info)) info = defaultPolygenInfo
  return { id, name, uuid, type, created_at, image_id, info: info == null || typeof info === 'string' ? info : json(info),
    file: resolve(row.file_id), image: resolve(image_id) }
}

async function subtitleBindings(ctx, resources) {
  if (!subtitlesEnabled(ctx.env)) return []
  const mediaIds = resources.filter(r => ['audio', 'video'].includes(r.type)).map(r => r.id)
  if (!mediaIds.length) return []
  return ctx.db.query(`SELECT s.*, b.media_resource_id FROM resource_subtitle b
    JOIN resource m ON m.id=b.media_resource_id JOIN resource s ON s.id=b.subtitle_resource_id AND s.author_id=m.author_id
    WHERE b.media_resource_id IN (?) AND s.type='subtitle' ORDER BY s.id,b.media_resource_id`, [mediaIds])
}

function attachSubtitles(ctx, sceneId, resources, bindings, resolve) {
  if (!bindings.length) return
  const positions = new Map(resources.map((r, i) => [r.id, i]))
  const captured = new Set()
  for (const row of bindings) {
    const media = resources[positions.get(row.media_resource_id)]
    let info = decoded(decoded(media.info))
    if (info == null || info === '' || (Array.isArray(info) && !info.length)) info = {}
    // An exact 64-bit number is a frozen JSON token, not a metadata object.
    if (typeof info !== 'object' || Array.isArray(info) || JSON.isRawJSON(info)) {
      ctx.error(400, 'Invalid info for media resource ' + row.media_resource_id)
    }
    info.subtitleResourceId = row.id
    media.info = json(info)
    if (captured.has(row.id)) continue
    const entry = snapshotResource(row, resolve)
    entry.file.url = publicUrl(ctx, row.author_id, entry.file) ?? `${ctx.host}/v1/verses/${sceneId}/snapshot/subtitles/${row.file_id}`
    entry.file.key = entry.file.md5 + '.json'
    resources[positions.get(row.id) ?? resources.length] = entry
    captured.add(row.id)
  }
}

export async function captureAssets(ctx, scene) {
  const { db } = ctx
  const rows = await db.query(verseResources + ' ORDER BY r.id', [scene.id])
  const bindings = await subtitleBindings(ctx, rows)
  const linked = await db.one('SELECT s.* FROM space s JOIN verse_space v ON v.space_id=s.id WHERE v.verse_id=?', [scene.id])
  const files = await sceneFiles(db, scene, { resources:rows, subtitles:bindings, space:linked })
  function resolve(id) {
    if (!id) return null
    const row = files.get(id)
    if (!row) ctx.error(400, 'A referenced file is missing; review resources before publishing')
    // Each projection needs its own object. A subtitle may override its URL and key.
    return file(ctx, row)
  }
  const resources = rows.map(row => snapshotResource(row, resolve))
  // The warning key describes the stored measurements before subtitle enrichment.
  const originals = resources.map(row => ({ ...row }))
  attachSubtitles(ctx, scene.id, resources, bindings, resolve)
  const space = linked ? { type: compactData(linked.data, linked.image_id)?.provider ?? null,
    image: resolve(linked.image_id), mesh: resolve(linked.mesh_id), file: resolve(linked.file_id) } : null
  return { resources, originals, space, spaceId:linked?.id ?? null, image:resolve(scene.image_id) }
}
