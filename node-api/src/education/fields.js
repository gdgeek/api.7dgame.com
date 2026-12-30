import { pick } from '../assets/models.js'
import { isStorableJson } from '../mysql-json.js'
import { columnTextError } from '../mysql-text.js'

export const models = {
  'edu-school': { fields: ['name','image_id','info','principal_id'], required: ['name'], timestamps: true },
  'edu-class': { fields: ['name','image_id','info','school_id'], required: ['school_id'], timestamps: true },
  group: { fields: ['name','image_id','info','description'], timestamps: true },
  'edu-student': { fields: ['user_id','class_id'], required: ['user_id','class_id'] },
  'edu-teacher': { fields: ['user_id','class_id'], required: ['user_id','class_id'] },
  'group-verse': { fields: ['group_id','verse_id'], required: ['verse_id','group_id'] },
}
export const table = type => '`' + type.replace('-', '_') + '`'

const labels = {
  name:'名字', description:'描述', info:'Info', image_id:'Image ID', user_id:'User ID',
  principal_id:'Principal ID', group_id:'Group ID', class_id:'Class ID', school_id:'School ID', verse_id:'Verse ID'
}
export const references = Object.freeze({
  image_id:'file', class_id:'edu-class', user_id:'user', principal_id:'user',
  group_id:'group', school_id:'edu-school', verse_id:'verse'
})

const empty = v => v == null || typeof v === 'string' && !v.trim() || Array.isArray(v) && !v.length

export async function educationFields(db, type, config, existing, body) {
  const fields = pick(body, config.fields)
  const errors = []
  const invalid = (field, message) => errors.push({ field, message:labels[field] + message })
  for (const field of config.required ?? []) {
    if (empty((Object.hasOwn(fields,field) ? fields : existing)?.[field])) invalid(field,'不能为空。')
  }
  for (const field of config.fields) {
    const value = fields[field]
    if (value == null || errors.some(e => e.field === field)) continue
    if (field === 'info') {
      if (isStorableJson(value)) fields.info = JSON.stringify(value)
      else invalid(field,'必须是有效的 JSON。')
    } else if (Object.hasOwn(references,field)) {
      if (!['string','number'].includes(typeof value) || !/^\s*[+-]?\d+\s*$/.test(value)) invalid(field,'必须是整数。')
    } else {
      const message = await columnTextError(db, type.replace('-', '_'), field, value, { limit: field === 'name' ? 255 : Infinity })
      if (message) invalid(field, message)
    }
  }
  return { fields, errors, invalid }
}
