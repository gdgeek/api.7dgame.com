import { ruleType } from '../identity/rbac-policy.js'

// Keep this allowlist independent of future controllers and guest endpoints.
const actions = (controller, names) => names.map(name => '@restful/v1/' + controller + '/' + name)
const admin = [
  ...actions('organization', ['bind-user', 'create', 'list', 'unbind-user', 'update']),
  ...actions('plugin-user', ['batch-create-users', 'change-role', 'create-invitation', 'create-user',
    'delete-invitation', 'delete-user', 'invitation-records', 'invitations', 'me', 'update-user', 'users']),
]
const slam = actions('plugin-ar-slam-localization', ['bindings', 'create-bindings', 'delete-binding'])
const routes = [...admin, ...slam]
const named = [
  'organization.bind-user', 'organization.create', 'organization.list', 'organization.update',
  'user-management.change-role', 'user-management.create-user', 'user-management.delete-user',
  'user-management.list-users', 'user-management.manage-invitations', 'user-management.update-user',
  'user-management.view-user',
]

async function checkAdmin(db) {
  // Legacy installations can grant the named checks through intermediate items.
  // A wildcard or a path that depends on an object rule is not sufficient.
  const rows = await db.query(`WITH RECURSIVE reachable(origin,name) AS (
      SELECT name,name FROM auth_item WHERE name IN ('admin','manager','user')
      UNION DISTINCT
      SELECT p.origin,i.name FROM reachable p JOIN auth_item_child c ON c.parent=p.name
        JOIN auth_item i ON i.name=c.child WHERE i.rule_name IS NULL
    )
    SELECT origin,name FROM reachable WHERE name IN (?)`, [['admin', ...named]])
  if (rows.some(row => row.origin !== 'admin' && row.name === 'admin')) {
    throw new Error('Unexpected RBAC inheritance of admin.')
  }
  const permissions = new Set(rows.filter(row => row.origin === 'admin').map(row => row.name))
  for (const name of named) {
    if (!permissions.has(name)) throw new Error('Missing named RBAC grant for admin: ' + name)
  }
}

async function inspect(db) {
  const required = ['user', 'admin', '基础操作', '绑定权限', ...named]
  const names = [...required, ...routes]
  const rows = await db.query(`SELECT i.name,i.type,i.rule_name,r.data AS rule_data
    FROM auth_item i LEFT JOIN auth_rule r ON r.name=i.rule_name WHERE i.name IN (?)`, [names])
  const items = new Map()
  for (const { name, type, rule_name, rule_data } of rows) {
    // Reject aliases accepted by a case-insensitive SQL collation, too.
    const expectedType = name === 'user' || name === 'admin' ? 1 : 2
    const bindingRule = name === '绑定权限' && ruleType(rule_data) === 'binding_rule'
    if (!names.includes(name) || items.has(name) || type !== expectedType || (rule_name !== null && !bindingRule)) {
      throw new Error('Conflicting RBAC item or rule.')
    }
    items.set(name, rule_name)
  }
  if (required.some(name => !items.has(name))) throw new Error('Missing required RBAC role or permission.')

  // BindingRule handles verse-space only. Keep that rule intact. SLAM checks
  // space ownership and editable scenes in the localization handlers.
  const bindingParent = items.get('绑定权限') === null ? '绑定权限' : '基础操作'
  // A target must be a leaf. Granting it must never grant its descendants.
  if (await db.one('SELECT 1 FROM auth_item_child WHERE parent IN (?) LIMIT 1', [routes])) {
    throw new Error('Conflicting RBAC route with child grants.')
  }
  const links = await db.query('SELECT parent,child FROM auth_item_child WHERE child IN (?)',
    [['基础操作', '绑定权限', ...routes]])
  const linked = (parent, child) => links.some(row => row.parent === parent && row.child === child)
  if (!linked('user', '基础操作') || !linked('基础操作', '绑定权限')) {
    throw new Error('Missing user RBAC inheritance.')
  }
  const expected = routes.map(name => [admin.includes(name) ? 'admin' : bindingParent, name])
  for (const { parent, child } of links) {
    if (!items.has(child)) throw new Error('Conflicting RBAC route link.')
    if (!routes.includes(child)) continue
    if (parent === '绑定权限' && slam.includes(child)) continue
    if (!expected.some(([p, c]) => p === parent && c === child)) throw new Error('Unexpected RBAC route parent.')
  }
  await checkAdmin(db)
  const missingItems = routes.filter(name => !items.has(name))
  const missingLinks = expected.filter(([parent, child]) => !linked(parent, child))
  const status = missingItems.length || missingLinks.length ? 'pending' : 'current'
  return { status, bindingParent, missingItems, missingLinks }
}

export async function devRbacMigration(db, mode) {
  const write = mode === 'up'
  return db.transaction(async tx => {
    // Check the selected schema on the very connection used for this transaction.
    if ((await tx.one('SELECT DATABASE() AS name')).name !== 'bujiaban_development') {
      throw new Error('Database selection mismatch.')
    }
    const tables = await tx.query(`SELECT TABLE_NAME FROM information_schema.TABLES
      WHERE TABLE_SCHEMA=DATABASE() AND ENGINE='InnoDB' AND TABLE_NAME IN ('auth_item','auth_item_child','auth_rule')`)
    if (tables.length !== 3) throw new Error('Expected InnoDB RBAC tables.')
    let plan = await inspect(tx)
    let addedItems = 0, addedLinks = 0
    if (write && plan.status === 'pending') {
      for (const name of plan.missingItems) {
        await tx.query('INSERT INTO auth_item (name,type,rule_name) VALUES (?,2,NULL)', [name])
        addedItems++
      }
      for (const pair of plan.missingLinks) {
        await tx.query('INSERT INTO auth_item_child (parent,child) VALUES (?,?)', pair)
        addedLinks++
      }
      plan = await inspect(tx)
    }
    if (mode !== 'plan' && plan.status !== 'current') throw new Error('Incomplete development RBAC routes.')
    return JSON.stringify({ ...plan, addedItems, addedLinks })
  }, { isolation: write ? 'SERIALIZABLE' : 'REPEATABLE READ', readOnly: !write })
}
