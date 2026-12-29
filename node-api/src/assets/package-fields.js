import { error } from '../http.js'
import { columnTextError, fitsTextBytes } from '../mysql-text.js'
import { assertFields, fileRules } from './validation.js'

export const version = 1

export function validate(ctx, data) {
  const fail = field => ctx.error(400, 'Missing required field: ' + field)
  function requireFields(row, prefix, keys) {
    for (const key of keys) {
      if (row?.[key] == null || row[key] === '') fail(prefix + '.' + key)
    }
    if (row.image != null) {
      const missing = ['url', 'filename', 'key'].filter(key => row.image[key] == null || row.image[key] === '')
      if (missing.length) fail(missing.map(key => prefix + '.image.' + key).join(', '))
      assertFields(ctx, prefix + '.image', row.image)
    }
  }
  if (!data?.verse || typeof data.verse !== 'object') fail('verse')
  const verse = data.verse
  requireFields(verse, 'verse', ['name', 'uuid'])
  for (const name of ['data', 'version']) if (!Object.hasOwn(verse, name)) fail('verse.' + name)
  for (const field of ['metas', 'resources', 'resourceFileMappings', 'metaResourceLinks']) {
    if (Object.hasOwn(data, field) && !Array.isArray(data[field])) ctx.error(400, 'Invalid ' + field)
  }
  data.metas?.forEach((meta, index) => requireFields(meta, 'metas[' + index + ']', ['title', 'uuid']))
  data.resourceFileMappings?.forEach((r, index) =>
    requireFields(r, 'resourceFileMappings[' + index + ']', ['originalUuid', 'fileId', 'name', 'type']))
  const supplied = parseInt(verse.version, 10) || 0
  if (supplied !== version) ctx.error(400, 'Version mismatch: package version is ' + supplied + ', but current system version is ' + version)

  // Check both exported archives with embedded files and pre-uploaded mappings.
  // These checks also run before starting a batch distribution to campus users.
  if (typeof verse.name !== 'string' || !verse.name.trim()) ctx.error(400, 'Invalid verse.name')
  assertFields(ctx, 'verse', verse, { text: ['description'] })
  validateCode(ctx, 'verse', verse.verseCode)
  data.metas?.forEach((meta, index) => {
    const path = 'metas[' + index + ']'
    if (typeof meta.title !== 'string' || !meta.title.trim()) ctx.error(400, 'Invalid ' + path + '.title')
    assertFields(ctx, path, meta, { numbers: ['prefab'] })
    validateCode(ctx, 'meta', meta.metaCode)
  })
  const source = data.resourceFileMappings?.length ? 'resourceFileMappings' : 'resources'
  data[source]?.forEach((row, index) => {
    const path = source + '[' + index + ']'
    if (source === 'resources') {
      requireFields(row, path, ['name', 'type', 'file'])
      assertFields(ctx, path + '.file', row.file)
    }
    if (typeof row.name !== 'string' || !importName(row.name).trim()) ctx.error(400, 'Invalid ' + path + '.name')
    assertFields(ctx, path, row, { required: ['type'], text: ['type'] })
  })
}

export function importName(value, timestamp = '') {
  let name = timestamp ? String(value).trim() : String(value)
  for (;;) {
    const previous = name
    if (timestamp) name = name.replace(/ - (副本|Copy|コピー|สำเนา)$/, '').trim()
    const suffix = /（副本 (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)）$/.exec(name) ||
      (timestamp && /_(\d{4}-\d\d-\d\d)_(\d\d-\d\d-\d\d)$/.exec(name))
    if (suffix) {
      const date = suffix[1] + 'T' + suffix[2].replaceAll('-', ':') + '.000Z'
      const parsed = new Date(date)
      if (Number.isFinite(parsed.getTime()) && parsed.toISOString() === date && !date.startsWith('0000')) {
        name = name.slice(0, suffix.index)
        if (timestamp) name = name.trim()
      }
    }
    if (name === previous) break
  }
  if (timestamp && !name) error(400, 'Scene or entity name must contain a non-empty base name.')
  return [...name].slice(0, 255 - timestamp.length).join('') + timestamp
}

function validateCode(ctx, type, code) {
  if (code == null) return
  if (typeof code !== 'object' || (Array.isArray(code) && code.length)) ctx.error(400, 'Invalid ' + type + 'Code')
  for (const field of ['lua', 'js', 'blockly']) {
    if (code[field] != null && typeof code[field] !== 'string') ctx.error(400, 'Invalid ' + type + 'Code')
  }
  // verse_code.blockly is TEXT, meta_code.blockly is MEDIUMTEXT.
  if (Buffer.byteLength(code.blockly ?? '') > (type === 'verse' ? 65535 : 16777215)) {
    ctx.error(400, 'Invalid ' + type + 'Code.blockly')
  }
}

const text = {
  file: fileRules.text,
  resource: ['name', 'type'],
  verse: ['name', 'description'],
  meta: ['title']
}

// Check the values after filename defaults, copy suffix removal and name
// truncation. Ignored input attributes never constrain the new record.
export async function checkImportText(ctx, table, fields) {
  for (const field of text[table]) {
    const value = fields[field]
    if (value == null) continue
    const issue = await columnTextError(ctx.db, table, field, value, { columns: ctx.packageColumns })
    if (issue) ctx.error(400, table + '.' + field + issue)
  }
}

export async function checkImportCode(ctx, type, fields) {
  for (const [field, value] of Object.entries(fields)) {
    if (value != null && !await fitsTextBytes(ctx.db, type + '_code', field, value, ctx.packageColumns)) {
      ctx.error(400, 'Invalid ' + type + 'Code.' + field)
    }
  }
}
