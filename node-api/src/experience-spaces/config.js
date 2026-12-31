import { error } from '../http.js'

export const invalid = message => error(422, message)
export const isId = value => Number.isInteger(value) && value > 0 && value <= 2147483647
export const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const unityNumber = value => Number.isFinite(value) && Math.abs(value) <= 3.402823466e38

function text(value, field, limit = 120) {
  const result = typeof value === 'string' ? value.trim() : ''
  if (!result || !result.isWellFormed() || [...result].length > limit || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(result)) {
    invalid(`${field} 必须包含 1 至 ${limit} 个字符。`)
  }
  return result
}

function vector(value, field, length = 3) {
  if (!Array.isArray(value) || value.length !== length || !value.every(unityNumber)) {
    invalid(`${field} 必须有 ${length} 个有效数值。`)
  }
  return value
}

function unique(seen, key, message) {
  if (seen.has(key)) invalid(message)
  seen.add(key)
}

function normalizeTrigger(input, label, seen) {
  const type = input?.type
  let trigger
  if (type === 'slam') {
    trigger = { type, regionId:text(input.regionId, label + ' 的 SLAM 区域 ID'), pointId:text(input.pointId, label + ' 的 SLAM 点位 ID') }
  } else if (type === 'image') {
    trigger = { type, imageName:text(input.imageName, label + ' 的识别图名称') }
  } else if (type === 'voice') {
    const phrase = text(input.phrase, label + ' 的语音口令', 64)
    const pinyin = typeof input.pinyin === 'string' && Buffer.byteLength(input.pinyin) <= 320
      ? input.pinyin.trim().replace(/\s+/g, ' ').toLowerCase() : ''
    if (!/^\p{Script=Han}+$/u.test(phrase) || pinyin.length > 160 || !/^[a-z]+(?: [a-z]+)*$/.test(pinyin)) {
      invalid(label + ' 的语音触发需要全中文口令和不带声调的拼音。')
    }
    trigger = { type, phrase, pinyin }
  } else invalid(label + ' 必须配置 SLAM、图片或语音触发条件。')
  const keys = type === 'voice' ? ['phrase:' + trigger.phrase, 'pinyin:' + trigger.pinyin] : [JSON.stringify(trigger)]
  for (const key of keys) unique(seen, key, label + ' 的触发条件与其他点位重复。')
  return trigger
}

function normalizeExit(input, label) {
  const type = input?.type
  if (type === 'next-trigger') return { type }
  if (type !== 'leave-area') invalid(label + ' 必须选择退出条件。')
  const center = vector(input.center, label + ' 的活动范围中心')
  const size = vector(input.size, label + ' 的活动范围尺寸')
  const { delaySeconds } = input
  if (size.some(n => n <= 0) || !unityNumber(delaySeconds) || delaySeconds < 0 || delaySeconds > 600) {
    invalid(label + ' 的活动范围尺寸必须大于 0，离开延时必须在 0 至 600 秒之间。')
  }
  return { type, center, size, delaySeconds }
}

function normalizeMaps(maps) {
  if (!Array.isArray(maps) || maps.length > 100) invalid('空间最多关联 100 个 SLAM 区域。')
  const regions = new Set()
  const assets = new Set()
  return maps.map(map => {
    const regionId = text(map?.regionId, 'SLAM 区域 ID')
    const { slamSpaceId, mapSha256 } = map
    if (!isId(slamSpaceId) || !isDigest(mapSha256)) invalid(`区域「${regionId}」需要扫描资产 ID 和标定地图的 SHA-256。`)
    unique(regions, regionId, '区域 ID 重复。')
    unique(assets, slamSpaceId, '扫描资产重复。')
    if (!Array.isArray(map.anchors) || !map.anchors.length || map.anchors.length > 94) {
      invalid(`区域「${regionId}」需要 1 至 94 个标定点。`)
    }
    const ids = new Set()
    const anchors = map.anchors.map(anchor => {
      const pointId = anchor?.pointId
      if (typeof pointId !== 'string' || !/^[!-~]$/.test(pointId)) invalid('标定点 ID 必须为可见 ASCII 单字符。')
      unique(ids, pointId, '区域内标定点 ID 重复。')
      const rotation = vector(anchor.rotation, '标定旋转', 4)
      if (Math.abs(Math.hypot(...rotation) - 1) > 0.001) invalid(`标定点「${regionId}/${pointId}」需要单位四元数。`)
      return { pointId, position:vector(anchor.position, '标定位置'), rotation }
    })
    return { slamSpaceId, regionId, mapSha256, anchors }
  })
}

export function normalize(input) {
  const name = text(input?.name, '空间名称')
  if (!Array.isArray(input.points) || !input.points.length || input.points.length > 100) {
    invalid('空间必须包含 1 至 100 个点位。')
  }
  const ids = new Set()
  const triggers = new Set()
  const points = input.points.map((point, index) => {
    const label = `第 ${index + 1} 个点位`
    if (typeof point?.id !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(point.id)) {
      invalid(label + ' 的 ID 必须使用 1 至 64 个英文字母、数字或 ._-。')
    }
    const { id, verseId, placement } = point
    unique(ids, id, label + ' 的 ID 已被使用。')
    if (!isId(verseId)) invalid(label + ' 必须选择一个已发布场景。')
    return {
      id, name:text(point.name, label + ' 的名称'), verseId,
      trigger:normalizeTrigger(point.trigger, label, triggers),
      placement:{
        position:vector(placement?.position, label + ' 的位置'),
        eulerAngles:vector(placement?.eulerAngles, label + ' 的旋转'),
      },
      exit:normalizeExit(point.exit, label),
    }
  })
  return { name, points, slamMaps:normalizeMaps(input.slamMaps ?? []) }
}
