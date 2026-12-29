// mdm\admin checks the requested action and successively broader route wildcards.
// A named Yii permission never inherits the catch-all route.
export function permissionCandidates(permission) {
  if (permission.startsWith('v1/')) permission = '/' + permission
  const path = permission.startsWith('/') ? '@restful' + permission : permission
  const names = [path]
  if (path.startsWith('@restful/')) {
    let index = path.lastIndexOf('/')
    while (index > 0) {
      names.push(path.slice(0, index) + '/*')
      index = path.lastIndexOf('/', index - 1)
    }
    names.push('/*')
  }
  return names
}

// auth_rule.name is a user-defined label, often in Chinese. Resolve a
// known Rule from the serialized class header, never deserialize PHP data
// or execute a class supplied by a database record.
const ruleTypes = new Map([
  ...['Verse','VerseId','VerseTags','VerseOpen','Meta','MetaId','Space','Binding','Person',
    'GroupOwner','GroupMember','SchoolPrincipal','ClassSchoolPrincipal'].map(name => [
    'api\\modules\\v1\\components\\' + name + 'Rule',
    name.replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase() + '_rule',
  ]),
  ['api\\modules\\v1\\components\\VerseReleaseRule','verse_rule'],
  ['common\\components\\ResourceRule','resource_rule'],
])

export function ruleType(data) {
  const value = Buffer.isBuffer(data) ? data.toString('utf8') : data
  if (typeof value !== 'string' || !value.endsWith('}')) return
  const match = /^O:(\d+):"([^"]+)":\d+:\{/.exec(value)
  if (match && Buffer.byteLength(match[2]) === Number(match[1])) return ruleTypes.get(match[2])
}

// Each row describes one parent edge. A missing rule is unrestricted;
// a reference to an unsupported rule denies that path.
const unsupported = Symbol('unsupported rule')

function permissionGraph(rows) {
  const nodes = new Map()
  for (const row of rows) {
    if (!nodes.has(row.name)) {
      nodes.set(row.name, {
        assigned: Boolean(row.item_name),
        rule: row.rule_name == null ? null : ruleType(row.rule_data) ?? unsupported,
        parents: [],
      })
    }
    if (row.parent) nodes.get(row.name).parents.push(row.parent)
  }
  return nodes
}

// Search in request order, depth first. A false rule prunes this path.
// A thrown object error terminates the entire check, even before wildcards.
export async function hasGrant(names, rows, checkRule) {
  const nodes = permissionGraph(rows)
  const visited = new Set()
  const pending = names.slice().reverse()
  while (pending.length) {
    const name = pending.pop()
    const node = nodes.get(name)
    if (!node || visited.has(name) || node.rule === unsupported) continue
    visited.add(name)
    if (node.rule && !await checkRule(node.rule)) continue
    if (node.assigned) return true
    for (let i = node.parents.length - 1; i >= 0; i--) pending.push(node.parents[i])
  }
  return false
}
