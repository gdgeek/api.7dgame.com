import { digest } from '../identity/common.js'
import { compactData } from '../assets/models.js'
import { phpJson } from '../format.js'
import { organizationReader, publicScene, sharedOrganization } from '../scenes/models.js'
import { containsPattern } from '../sql-pattern.js'
import { invalid, isId } from './config.js'

// Evaluate the owner's current roles even when the caller is a headset.
async function visibleScenes(db, owner) {
  const organization = await organizationReader({ db, user:{ id:owner } })
  const from = `FROM verse WHERE (verse.author_id=? OR ${publicScene}
    OR EXISTS (SELECT 1 FROM group_verse gv JOIN group_user gu ON gu.group_id=gv.group_id
      WHERE gv.verse_id=verse.id AND gu.user_id=?)
    ${organization ? 'OR verse.author_id IN (' + sharedOrganization + ')' : ''})
    AND EXISTS (SELECT 1 FROM snapshot WHERE verse_id=verse.id)`
  return { from, values:organization ? [owner, owner, owner] : [owner, owner] }
}

export async function page(db, { page, 'per-page':size }, fields, from, values, order, sortValues = []) {
  const clamp = (v, fallback, max) => typeof v === 'string' && /^-?\d+$/.test(v)
    ? Math.min(max, Math.max(1, Number(v))) : fallback
  const limit = clamp(size, 20, 100)
  const offset = (clamp(page, 1, 1000000) - 1) * limit
  const { total } = await db.one('SELECT COUNT(*) AS total ' + from, values)
  const items = await db.query(`SELECT ${fields} ${from} ORDER BY ${order} LIMIT ? OFFSET ?`,
    [...values, ...sortValues, limit, offset])
  return { total:Number(total), items }
}

export async function publishedScenes(db, owner, query) {
  const search = query.search ?? ''
  if (typeof search !== 'string' || !search.isWellFormed() || [...search].length > 120) invalid('场景搜索最多包含 120 个字符。')
  let { from, values } = await visibleScenes(db, owner)
  const term = search.trim()
  const byId = /^[1-9]\d*$/.test(term) && isId(Number(term))
  if (term) {
    from += byId ? ' AND (verse.name LIKE ? OR verse.id=?)' : ' AND verse.name LIKE ?'
    values.push(containsPattern(term))
    if (byId) values.push(Number(term))
  }
  return page(db, query, 'verse.id, verse.name', from, values,
    byId ? '(verse.id=?) DESC, verse.id DESC' : 'verse.id DESC', byId ? [Number(term)] : [])
}

export async function resolveScenes(db, owner, points) {
  const { from, values } = await visibleScenes(db, owner)
  const ids = [...new Set(points.map(point => point.verseId))]
  // Match currentSnapshot in scenes/snapshots.js for legacy multi-snapshot scenes.
  const rows = await db.query(`SELECT verse.id, (SELECT MAX(id) FROM snapshot WHERE verse_id=verse.id) AS programmeId
    ${from} AND verse.id IN (?)`, [...values, ids])
  const programmes = new Map(rows.map(row => [row.id, row.programmeId]))
  return points.map(point => {
    const programmeId = programmes.get(point.verseId)
    if (!programmeId) invalid(`点位「${point.name}」引用了未发布或不可访问的场景。`)
    return { ...point, programmeId }
  })
}

export async function referencedMaps(db, { points, slamMaps }, required) {
  const regions = new Map(slamMaps.map(map => [map.regionId, map]))
  const used = new Map()
  const scans = new Map()
  for (const { trigger, name, verseId } of points) {
    if (trigger.type !== 'slam') continue
    const map = regions.get(trigger.regionId)
    if (!map && !required) continue
    if (!map?.anchors.some(anchor => anchor.pointId === trigger.pointId)) {
      invalid(`点位「${name}」缺少匹配的 SLAM 地图或标定点。`)
    }
    used.set(map.regionId, map)
    if (!scans.has(verseId)) scans.set(verseId, new Set())
    scans.get(verseId).add(map.slamSpaceId)
  }
  if (scans.size) {
    // Include bindings hidden from the owner's plugin list without exposing the other scan.
    const bindings = await db.query('SELECT verse_id,space_id FROM verse_space WHERE verse_id IN (?)', [[...scans.keys()]])
    for (const row of bindings) {
      const expected = scans.get(row.verse_id)
      if (expected.size !== 1 || !expected.has(row.space_id)) invalid('所选场景已绑定其他 SLAM 扫描包。')
    }
  }
  return [...used.values()]
}

export async function assetHashes(db, owner, maps, previous, requirePinned = false) {
  if (!maps.length) return {}
  const rows = await db.query(`SELECT s.id,s.mesh_id,s.file_id,s.data,mesh.md5 AS meshHash,asset.md5 AS mapHash
    FROM space s JOIN file mesh ON mesh.id=s.mesh_id JOIN file asset ON asset.id=s.file_id
    WHERE s.user_id=? AND s.id IN (?)`, [owner, maps.map(map => map.slamSpaceId)])
  const assets = new Map(rows.map(row => [row.id, row]))
  const hashes = {}
  for (const { slamSpaceId:id, regionId } of maps) {
    const row = assets.get(id)
    const data = compactData(row?.data)
    if (data?.provider !== 'immersal') invalid(`区域「${regionId}」需要有权读取的 Immersal 模型和定位包。`)
    // Keep the Yii hash byte-compatible, including the order and escaping of JSON strings.
    const source = phpJson([row.mesh_id, row.meshHash, row.file_id, row.mapHash, data.zipMd5 ?? ''])
    hashes[id] = digest(source)
    if ((requirePinned || Object.hasOwn(previous, id)) && previous[id] !== hashes[id]) {
      invalid('扫描资产已变更，请移除旧标定并保存后重新关联。')
    }
  }
  return hashes
}
