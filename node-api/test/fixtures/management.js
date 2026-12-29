// Actor fixtures for tests exercising downstream target or profile behavior.
// The real transaction and grant evaluator run before the target fixture.
export function actorRows(sql, args, role = 'admin') {
  if (sql.startsWith('SELECT id,status FROM user WHERE id IN (?)')) return [{ id:2, status:10 }]
  if (sql.startsWith('SELECT a.item_name,i.name FROM auth_assignment') && args[0] === '2') {
    return [{ item_name:role, name:role }]
  }
  if (sql.includes('WITH RECURSIVE ancestors') && args[1] === '2') {
    return args[0].filter(name => name.includes('plugin-user/') || name.includes('person/') || name.startsWith('user-management.'))
      .map(name => ({ name, item_name:name }))
  }
}
