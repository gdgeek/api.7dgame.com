import { principalColumn } from '../database.js'
import { phpJson } from '../format.js'
import { isId } from './common.js'

async function sceneAccess(ctx, verseId, checkExists = false) {
  if (!isId(verseId)) return false
  const { db, user } = ctx
  const scene = await db.one('SELECT author_id FROM verse WHERE id=?', [verseId])
  if (!scene && checkExists) ctx.error(400,'no verse')
  if (!scene) return false
  if (+scene.author_id === +user.id) return true
  if (await db.one('SELECT 1 FROM group_verse gv JOIN group_user gu ON gu.group_id=gv.group_id WHERE gv.verse_id=? AND gu.user_id=? LIMIT 1', [verseId, user.id])) return true
  if (ctx.req.method !== 'GET') return false
  if (await db.one("SELECT 1 FROM verse_property v JOIN property p ON p.id=v.property_id WHERE v.verse_id=? AND p.`key`='public' LIMIT 1", [verseId])) return true
  if (!user.roles.some(role => role === 'manager' || role === 'admin')) return false
  return !!await db.one('SELECT 1 FROM user_organization a JOIN organization o ON a.organization_id=o.id ' +
    'JOIN user_organization b ON b.organization_id=o.id WHERE a.user_id=? AND b.user_id=? LIMIT 1', [user.id, scene.author_id])
}

export async function checkObjectRule(ctx, name) {
  const { db, user, body, query, params, req } = ctx
  const id = params.id ?? query.id
  const fieldForResource = { group: 'group_id', 'edu-school': 'school_id', 'edu-class': 'class_id', verse: 'verse_id' }
  const key = fieldForResource[ctx.route?.split('/')[1]]
  const target = field => field === key && params.id != null ? params.id : params[field] ?? body[field] ?? query[field] ?? id
  const owns = async (sql, targetId) => isId(targetId) && !!await db.one(sql, [targetId, user.id])
  switch (name) {
    case 'verse_rule': {
      // VerseRule and VerseReleaseRule throw before trying other grants when
      // the controller is wrong or its id is missing. Yii passes route captures
      // first, followed by non-conflicting query fields, never the request body.
      if (!ctx.route.startsWith('v1/verse/') || id == null) {
        const controller = ctx.route.split('/')[1]
        const fields = { ...params }
        for (const [key, value] of Object.entries(query)) if (!Object.hasOwn(fields, key)) fields[key] = value
        return ctx.error(400, controller + phpJson(Object.keys(fields).length ? fields : []))
      }
      return sceneAccess(ctx, id, true)
    }
    case 'verse_id_rule': {
      const verseId = target('verse_id')
      if (!verseId) ctx.error(400,'no verse_id')
      if (!await sceneAccess(ctx, verseId, true)) ctx.error(400,' verse cant be edited')
      return true
    }
    case 'resource_rule':
      if (req.method === 'POST' || (req.method === 'GET' && id == null)) return true
      return ['GET','PUT','DELETE'].includes(req.method) && owns('SELECT 1 FROM resource WHERE id=? AND author_id=?',id)
    case 'verse_tags_rule': return owns('SELECT 1 FROM verse WHERE id=? AND author_id=?', body.verse_id ?? query.verse_id)
    case 'verse_open_rule': return req.method === 'POST' && owns('SELECT 1 FROM verse WHERE id=? AND author_id=?', body.verse_id)
    case 'space_rule': {
      const space = isId(id) && await db.one('SELECT user_id FROM space WHERE id=?',[id])
      if (!space) ctx.error(400,'找不到空间')
      if (+space.user_id !== +user.id) ctx.error(400,'您不是所有者')
      return true
    }
    case 'meta_rule': return owns('SELECT 1 FROM meta WHERE id=? AND author_id=?', id)
    case 'meta_id_rule': {
      const metaId = body.meta_id ?? query.meta_id
      if (!metaId) ctx.error(400,'no meta_id')
      const meta = isId(metaId) && await db.one('SELECT author_id FROM meta WHERE id=?',[metaId])
      if (!meta) ctx.error(400,'no meta')
      if (req.method !== 'GET' && +meta.author_id !== +user.id) ctx.error(400,' verse cant be edited')
      return true
    }
    case 'group_member_rule':
    case 'group_owner_rule': {
      const groupId = target('group_id')
      if (!groupId) ctx.error(400,'group_id is required')
      const group = isId(groupId) && await db.one('SELECT user_id FROM `group` WHERE id=?',[groupId])
      if (!group) ctx.error(400,'Group not found')
      return +group.user_id === +user.id || (name === 'group_member_rule' &&
        owns('SELECT 1 FROM group_user WHERE group_id=? AND user_id=?',groupId))
    }
    case 'school_principal_rule': {
      const schoolId = target('school_id')
      if (!schoolId) ctx.error(400,'school_id is required')
      const column = await principalColumn(db)
      const school = isId(schoolId) && await db.one('SELECT '+column+' principal FROM edu_school WHERE id=?',[schoolId])
      if (!school) ctx.error(400,'School not found')
      return +school.principal === +user.id
    }
    case 'class_school_principal_rule':
      if (!target('class_id')) ctx.error(400,'class_id is required')
      return owns('SELECT 1 FROM edu_class c JOIN edu_school s ON c.school_id=s.id WHERE c.id=? AND s.' + await principalColumn(db) + '=?', target('class_id'))
    case 'person_rule':
      // This legacy rule never successfully authorized non-POST methods.
      // A false result would let mdm continue to a broader wildcard.
      if (req.method === 'POST' && user.roles.some(role=>['root','admin','manager'].includes(role))) return true
      return ctx.error(403,'权限不足')
    case 'binding_rule': {
      if (!ctx.route.startsWith('v1/verse-space/')) return false
      if (req.method === 'GET') return sceneAccess(ctx, query.verse_id)
      if (req.method === 'POST') return await owns('SELECT 1 FROM space WHERE id=? AND user_id=?', body.space_id) && sceneAccess(ctx, body.verse_id)
      if (req.method === 'DELETE' && isId(id)) return sceneAccess(ctx, (await db.one('SELECT verse_id FROM verse_space WHERE id=?', [id]))?.verse_id)
      return false
    }
    default: return false
  }
}
