import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readSnapshot } from '../database.js'
import { decoded } from '../assets/models.js'
import { digest } from '../identity/common.js'
import { error } from '../http.js'
import { invalid, isDigest, isId, normalize } from './config.js'
import { assetHashes, page, publishedScenes, referencedMaps, resolveScenes } from './references.js'

const owned = `FROM experience_space s LEFT JOIN experience_space_version v
  ON v.space_id=s.id AND v.version=s.published_version WHERE s.user_id=?`
const fields = `s.id,s.name,s.point_count,s.updated_at,s.revision,s.published_version,
  v.revision AS publishedRevision,s.device_token_hash IS NOT NULL AS hasCredential`
const timestamp = seconds => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z')
const missing = () => error(404, '空间不存在。')

function summary(row) {
  return {
    id:row.id, name:row.name, pointCount:row.point_count, updatedAt:timestamp(row.updated_at),
    revision:row.revision, publishedVersion:row.published_version,
    publishedRevision:row.publishedRevision, hasCredential:Boolean(row.hasCredential),
  }
}

async function listing({ db, owner, query }) {
  const data = await page(db, query, fields, owned, [owner], 's.updated_at DESC,s.id DESC')
  return { total:data.total, items:data.items.map(summary) }
}

async function draft({ db, owner, id }) {
  const row = await db.one(`SELECT ${fields},s.points,s.slam_maps ${owned} AND s.id=?`, [owner, id])
  if (!row) missing()
  const calibration = decoded(row.slam_maps, 2) ?? {}
  const points = decoded(row.points, 2)
  if (!Array.isArray(points) || typeof calibration !== 'object') invalid('空间草稿格式无效。')
  return { ...summary(row), points, slamMaps:calibration.maps ?? [], hashes:calibration.assetHashes ?? {} }
}

async function view(ctx) {
  const { hashes, ...details } = await draft(ctx)
  return details
}

function checkRevision(current, revision) {
  if (revision !== current.revision) error(409, '草稿已更新，请重新打开空间后重试。')
}

async function save(ctx) {
  const { db, owner, id, body } = ctx
  const current = id ? await draft(ctx) : null
  // Old offline editors omitted both revision and maps. Never let them overwrite calibration.
  if (current && (Object.hasOwn(body, 'revision') || Object.hasOwn(body, 'slamMaps') || current.slamMaps.length)) {
    checkRevision(current, body.revision)
  }
  const config = normalize({ ...body, slamMaps:body.slamMaps ?? current?.slamMaps })
  await resolveScenes(db, owner, config.points)
  await referencedMaps(db, config, false)
  const hashes = await assetHashes(db, owner, config.slamMaps, current?.hashes ?? {})
  const data = {
    name:config.name, point_count:config.points.length, points:JSON.stringify(config.points),
    slam_maps:JSON.stringify({ maps:config.slamMaps, assetHashes:hashes }),
  }
  if (current) {
    await db.query('UPDATE experience_space SET ?,revision=revision+1,updated_at=UNIX_TIMESTAMP() WHERE id=? AND user_id=?',
      [data, id, owner])
    return view(ctx)
  }
  const result = await db.query('INSERT INTO experience_space SET ?,updated_at=UNIX_TIMESTAMP()', [{ ...data, user_id:owner }])
  ctx.status(201)
  return view({ ...ctx, id:result.insertId })
}

async function build(ctx, publishing) {
  const { db, owner, id } = ctx
  const current = await draft(ctx)
  if (publishing) checkRevision(current, ctx.body.revision)
  const config = normalize(current)
  const points = await resolveScenes(db, owner, config.points)
  const maps = await referencedMaps(db, config, publishing)
  const hashes = await assetHashes(db, owner, maps, current.hashes, true)
  const manifest = { schemaVersion:1, spaceId:id, name:config.name, maxActiveScenes:1, points }
  if (publishing) return activate(ctx, current.revision, { ...manifest, slamMaps:maps }, hashes)
  ctx.header('Content-Disposition', `attachment; filename="space-${id}.json"`)
  return manifest
}

// A release captures configuration, not permission. Recheck live references before
// serving or reissuing it, without substituting a different scene or scan.
async function validatedRelease(db, owner, id, row) {
  const manifest = decoded(row.manifest, 2)
  const hashes = decoded(row.asset_hashes, 2)
  if (manifest?.spaceId !== id || manifest.version !== row.version || manifest.schemaVersion !== 1 ||
      !hashes || typeof hashes !== 'object') invalid('空间发布记录无效。')
  const config = normalize(manifest)
  const points = await resolveScenes(db, owner, config.points)
  if (points.some((point, i) => point.programmeId !== manifest.points[i].programmeId)) {
    invalid('场景发布编号已变更，请重新发布空间。')
  }
  const slamMaps = await referencedMaps(db, config, true)
  await assetHashes(db, owner, slamMaps, hashes, true)
  return { schemaVersion:1, spaceId:id, name:config.name, maxActiveScenes:1, points, slamMaps, version:row.version }
}

async function activate(ctx, revision, manifest, hashes) {
  const { db, owner, id } = ctx
  // All writers hold the parent row lock, including reissues after unpublishing.
  const { version } = await db.one('SELECT COALESCE(MAX(version),0)+1 AS version FROM experience_space_version WHERE space_id=?', [id])
  await db.query('INSERT INTO experience_space_version SET ?,published_at=UNIX_TIMESTAMP()', [{
    space_id:id, version, revision, name:manifest.name, point_count:manifest.points.length,
    manifest:JSON.stringify({ ...manifest, version }), asset_hashes:JSON.stringify(hashes),
  }])
  await db.query('UPDATE experience_space SET published_version=? WHERE id=? AND user_id=?', [version, id, owner])
  return view(ctx)
}

async function rollback(ctx) {
  const { db, owner, id, body } = ctx
  if (!isId(body.version)) invalid('请选择要恢复的发布版本。')
  const row = await db.one('SELECT * FROM experience_space_version WHERE space_id=? AND version=?', [id, body.version])
  if (!row) error(404, '空间版本不存在。')
  const manifest = await validatedRelease(db, owner, id, row)
  return activate(ctx, row.revision, manifest, decoded(row.asset_hashes, 2))
}

async function versions({ db, owner, id, query }) {
  if (!await db.one('SELECT id FROM experience_space WHERE id=? AND user_id=?', [id, owner])) missing()
  const data = await page(db, query, 'version,revision,name,point_count AS pointCount,published_at',
    'FROM experience_space_version WHERE space_id=?', [id], 'version DESC')
  return { total:data.total, items:data.items.map(({ published_at, ...row }) => ({ ...row, publishedAt:timestamp(published_at) })) }
}

async function runtime({ db, id, req }) {
  const token = req.headers['x-space-token']
  const deny = () => error(401, '需要有效的空间读取凭据。')
  if (!isDigest(token)) deny()
  const row = await db.one(`SELECT s.user_id,s.device_token_hash,v.version,v.manifest,v.asset_hashes
    FROM experience_space s LEFT JOIN experience_space_version v
    ON v.space_id=s.id AND v.version=s.published_version WHERE s.id=?`, [id])
  if (!isDigest(row?.device_token_hash) || !timingSafeEqual(Buffer.from(row.device_token_hash), Buffer.from(digest(token)))) deny()
  if (row.manifest === null) error(410, '空间尚未发布或已下架。')
  return validatedRelease(db, row.user_id, id, row)
}

async function credential(ctx, rotate) {
  const token = rotate ? randomBytes(32).toString('hex') : null
  await ctx.db.query('UPDATE experience_space SET device_token_hash=? WHERE id=? AND user_id=?',
    [token ? digest(token) : null, ctx.id, ctx.owner])
  if (rotate) return { token }
  ctx.status(204)
}

async function unpublish(ctx) {
  await ctx.db.query('UPDATE experience_space SET published_version=NULL WHERE id=? AND user_id=?', [ctx.id, ctx.owner])
  return view(ctx)
}

async function remove(ctx, locked) {
  if (locked.published_version !== null) error(409, '请先取消发布，再删除空间。')
  await ctx.db.query('DELETE FROM experience_space WHERE id=? AND user_id=?', [ctx.id, ctx.owner])
  ctx.status(204)
}

function handler(action, write = false) {
  return ctx => {
    const id = ctx.params.id === undefined ? null : Number(ctx.params.id)
    if (id !== null && !isId(id)) missing()
    const owner = ctx.user?.id
    const run = async db => {
      let locked
      if (write && id !== null) {
        locked = await db.one('SELECT published_version FROM experience_space WHERE id=? AND user_id=? FOR UPDATE', [id, owner])
        if (!locked) missing()
      }
      return action({ ...ctx, db, owner, id }, locked)
    }
    return write ? ctx.db.transaction(run, { isolation:'REPEATABLE READ' }) : readSnapshot(ctx.db, run)
  }
}

export const routes = {
  'v1/experience-space/index': handler(listing),
  'v1/experience-space/published-scenes': handler(ctx => publishedScenes(ctx.db, ctx.owner, ctx.query)),
  'v1/experience-space/view': handler(view),
  'v1/experience-space/create': handler(save, true),
  'v1/experience-space/update': handler(save, true),
  'v1/experience-space/manifest': handler(ctx => build(ctx, false)),
  'v1/experience-space/versions': handler(versions),
  'v1/experience-space/publish': handler(ctx => build(ctx, true), true),
  'v1/experience-space/rollback': handler(rollback, true),
  'v1/experience-space/unpublish': handler(unpublish, true),
  'v1/experience-space/credential': handler(ctx => credential(ctx, true), true),
  'v1/experience-space/revoke-credential': handler(ctx => credential(ctx, false), true),
  'v1/experience-space/delete': handler(remove, true),
  'v1/experience-space/runtime': handler(runtime),
}
