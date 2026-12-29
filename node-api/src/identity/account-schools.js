export const principalColumns = Object.freeze(['principal', 'principal_id'])
export const principalConflict = Object.freeze({
  code: 4091, message: '该账号仍担任校长，请先移交或解除校长职务。'
})

// A school can survive a vacant post. Only mappings that cascade or
// prevent deletion require a handover. The FK names vary across installs.
export const principalRules = `SELECT k.COLUMN_NAME AS principalColumn FROM information_schema.KEY_COLUMN_USAGE k
  JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.TABLE_SCHEMA
    AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
  WHERE k.TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_SCHEMA=DATABASE()
    AND k.TABLE_NAME='edu_school' AND k.REFERENCED_TABLE_NAME='user' AND k.REFERENCED_COLUMN_NAME='id'
    AND r.DELETE_RULE IN ('CASCADE','RESTRICT','NO ACTION')`

// Use only known identifiers, including during a transition with both keys.
export function principalCheck(id, rules) {
  const columns = principalColumns.filter(column => rules.some(row => row.principalColumn === column))
  if (!columns.length) return
  const condition = columns.map(column => column + '=?').join(' OR ')
  return { sql:'SELECT 1 AS blocked FROM edu_school WHERE ' + condition + ' LIMIT 1 FOR SHARE', values:columns.map(() => id) }
}
