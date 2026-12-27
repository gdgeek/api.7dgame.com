// Only the isolated development database can opt in, via a separate table.
// Production, generic preview deployments and legacy WeChat data are untouched.
export function devBindingEnabled(env) {
  return env.WECHAT_MINI_VERSION === 'trial' &&
    (env.MYSQL_DB || env.MYSQL_DATABASE) === 'bujiaban_development'
}

// The CLI publishes the complete guard by atomic rename. Probe on each
// operation so both nodes observe prepare and restore without a restart.
// A missing column, denied access or an unavailable database must fail closed.
export async function usesOwnerGuard(db, env) {
  if (!devBindingEnabled(env)) return false
  try {
    await db.query('SELECT user_id,open_hash,exact_open_hash,subject_hash,union_hash FROM wechat_dev_owner_guard LIMIT 0')
    return true
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') return false
    throw err
  }
}
