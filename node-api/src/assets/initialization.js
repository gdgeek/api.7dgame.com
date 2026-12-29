import { stringifyIntegerJson } from '../json-integers.js'
import { phpJson } from '../format.js'
import { decoded } from '../scenes/canonical.js'

const measuredTypes = new Set(['picture', 'video', 'audio', 'polygen', 'voxel'])
const axes = ['x', 'y', 'z']
const pixel = value => Number.isInteger(value) && value > 0 && value <= 2147483647
const kind = type => typeof type === 'string' ? type.trim().toLowerCase() : ''
export const measuredResource = type => measuredTypes.has(kind(type))

// json_encode uses scientific notation for tiny fractional measurements.
function measurement(key, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0 ||
      (Math.abs(value) >= 1e-4 && Math.abs(value) < 1e17)) return value
  return JSON.rawJSON(value.toExponential().replace(/^(-?\d)e/, '$1.0e'))
}

// Resource::initializationProblem is shared by writes, placement and publication.
// Only a legacy publication can explicitly confirm an invalid measurement.
export function initializationProblem(type, info) {
  type = kind(type)
  if (!measuredTypes.has(type)) return null
  const meta = decoded(info)
  if (!meta || typeof meta !== 'object' || !Object.keys(meta).length) {
    return { reason: 'info', message: 'Initialize this resource and provide its info.' }
  }
  const { size, center } = meta
  if (['picture', 'video'].includes(type) && (!pixel(size?.x) || !pixel(size?.y))) {
    return { reason: 'size', message: 'Provide the actual pixel width and height in info.size.' }
  }
  if (['audio', 'video'].includes(type) && (!Number.isFinite(meta.length) || meta.length <= 0 || Array.isArray(meta))) {
    return { reason: 'duration', message: 'Provide the media duration in seconds in info.length.' }
  }
  if (['polygen', 'voxel'].includes(type)) {
    if (axes.some(axis => !Number.isFinite(size?.[axis]) || size[axis] < 0 || !Number.isFinite(center?.[axis]))) {
      return { reason: 'bounds', message: 'Provide the measured model bounds and center in info.size and info.center.' }
    }
    const placeholder = type === 'polygen' && axes.every(axis => size[axis] === 1 && center[axis] === 0) &&
      meta.faces === 0 && Array.isArray(meta.anim) && !meta.anim.length
    if (placeholder || axes.every(axis => size[axis] === 0)) {
      return { reason: 'bounds', message: 'Process the model and provide the measured bounds instead of placeholder info.' }
    }
  }
  return null
}

// Existing rows may be renamed without reinitializing. Replacing the file
// requires an explicit measurement, even when the new dimensions are identical.
export function initialize(values, previous) {
  const type = Object.hasOwn(values, 'type') ? values.type : previous?.type
  if (values.info && typeof values.info === 'object') {
    values.info = decoded(stringifyIntegerJson(values.info), true)
  }
  if (!measuredResource(type)) return
  if (previous && !Object.hasOwn(values, 'info')) {
    if (type !== previous.type || (Object.hasOwn(values, 'file_id') && Number(values.file_id) !== Number(previous.file_id))) {
      return 'Initialize the new file or resource type and provide its info.'
    }
    return
  }
  const problem = initializationProblem(type, values.info)
  if (problem) return problem.message
  // Yii stores the encoded string as a scalar inside MySQL's JSON column.
  if (typeof values.info === 'object') values.info = phpJson(values.info, measurement)
}
