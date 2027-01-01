import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SignJWT } from 'jose'
import { application } from '../../src/app.js'
import { runConsole } from '../../src/console/index.js'
import { can } from '../../src/identity/rbac.js'

const bindings = '/v1/plugin-ar-slam-localization/bindings'
const slam = ['bindings','create-bindings','delete-binding'].map(action => '@restful/v1/plugin-ar-slam-localization/' + action)

async function localApi(t, db, directory) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve:'P-256' })
  const JWT_PUB_KEY = join(directory, 'rbac-public.pem')
  writeFileSync(JWT_PUB_KEY, publicKey.export({ format:'pem', type:'spki' }))
  const server = application({ db, env:{ JWT_PUB_KEY } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port
  const sign = uid => new SignJWT({ uid }).setProtectedHeader({ alg:'ES256' }).setExpirationTime('5m').sign(privateKey)
  const tokens = { user:await sign(1), admin:await sign(2) }
  return async (role, method, path, status, body) => {
    const headers = { Authorization:'Bearer ' + tokens[role], 'Content-Type':'application/json' }
    const res = await fetch(base + path, { method, headers, body:JSON.stringify(body) })
    const result = await res.json()
    assert.equal(res.status, status, role + ' ' + method + ' ' + path + ' ' + (result.message ?? res.status))
    return result
  }
}

async function snapshot(db) {
  return {
    items:await db.query('SELECT * FROM auth_item ORDER BY name'),
    links:await db.query('SELECT * FROM auth_item_child ORDER BY parent,child'),
    assignments:await db.query('SELECT * FROM auth_assignment ORDER BY item_name,user_id'),
    rules:await db.query('SELECT * FROM auth_rule ORDER BY name'),
    history:await db.query('SELECT * FROM migration ORDER BY version'),
  }
}

export async function exerciseDevRbac(t, db, env, directory) {
  // Keep the other schema tests on the original seed data.
  const scenario = (name, work) => t.test(name, async t => {
    const rollback = new Error('discard RBAC fixture')
    await assert.rejects(db.transaction(async tx => {
      const run = mode => runConsole({ db:tx, env }, ['db/dev-rbac/' + mode,
        ...(mode === 'up' ? ['--confirm=' + env.MYSQL_DB] : [])]).then(JSON.parse)
      await work(t, tx, run)
      throw rollback
    }), err => err === rollback)
  })

  await scenario('SLAM routes on a new database preserve the verse-space binding rule', async (t, db, run) => {
    const plan = await run('plan')
    assert.equal(plan.bindingParent, '基础操作')
    assert.deepEqual(plan.missingItems.toSorted(), slam)
    assert.deepEqual(plan.missingLinks.toSorted(), slam.map(route => ['基础操作',route]))
    assert.equal((await run('up')).status, 'current')
    assert.equal((await run('verify')).status, 'current')
    assert.deepEqual(await db.one("SELECT rule_name FROM auth_item WHERE name='绑定权限'"), { rule_name:'绑定规则' })
    const user = { id:1, roles:['user'] }
    for (const permission of slam) {
      const route = permission.slice('@restful/'.length)
      assert.equal(await can({ db, user, route, params:{} }, route), true, route)
    }
  })

  await scenario('development repair adds only missing grants and respects user and admin boundaries', async (t, db, run) => {
    const before = await snapshot(db)
    const admin = before.links.filter(({ parent, child }) =>
      parent === 'admin' && /^@restful\/v1\/(organization|plugin-user)\//.test(child)).map(row => row.child)
    assert.equal(admin.length, 16)
    await db.query('DELETE FROM auth_item WHERE name IN (?)', [admin])
    await db.query("UPDATE auth_item SET rule_name=NULL WHERE name='绑定权限'")
    await db.query('INSERT INTO auth_item(name,type) VALUES (?,2),(?,2)', slam.slice(0,2))
    await db.query("INSERT INTO auth_item_child(parent,child) VALUES ('绑定权限',?),('绑定权限',?)", slam.slice(0,2))
    const pending = await snapshot(db)
    const plan = await run('plan')
    assert.equal(plan.status, 'pending')
    assert.equal(plan.bindingParent, '绑定权限')
    assert.deepEqual(plan.missingItems.toSorted(), [...admin,slam[2]].sort())
    assert.deepEqual(plan.missingLinks.toSorted(), [...admin.map(route => ['admin',route]),['绑定权限',slam[2]]].sort())
    await assert.rejects(run('verify'), /RBAC/)
    assert.deepEqual(await snapshot(db), pending)

    const call = await localApi(t, db, directory)
    const lists = ['/v1/organization/list','/v1/plugin-user/users']
    for (const path of lists) await call('admin','GET',path,403)
    await call('user','DELETE',bindings + '/1',403)
    const applied = await run('up')
    assert.equal(applied.status, 'current')
    assert.equal(applied.addedItems, 17)
    assert.equal(applied.addedLinks, 17)
    assert.equal((await run('verify')).status, 'current')
    const current = await snapshot(db)
    for (const key of ['assignments','rules','history']) assert.deepEqual(current[key], before[key])
    assert.deepEqual(current.items.filter(item => !plan.missingItems.includes(item.name)), pending.items)
    assert.deepEqual(current.links.filter(row => !slam.includes(row.child)), before.links)
    const retry = await run('up')
    assert.equal(retry.addedItems, 0)
    assert.equal(retry.addedLinks, 0)
    assert.deepEqual(await snapshot(db), current)

    await db.query("INSERT INTO file(id,user_id,md5) VALUES (1,1,'own'),(2,2,'other')")
    await db.query("INSERT INTO space(id,user_id,name,mesh_id) VALUES (1,1,'own',1),(2,2,'other',2)")
    await db.query("INSERT INTO verse(id,name,author_id) VALUES (1,'own',1),(2,'other',2)")
    await db.query('INSERT INTO verse_space(verse_id,space_id) VALUES (2,2)')
    const input = { spaceId:1, verseIds:[1] }
    assert.deepEqual((await call('user','POST',bindings,200,input)).data, input)
    const list = () => call('user','GET',bindings + '?verseIds=1,2',200)
    assert.deepEqual(await list(), [{ verseId:1, spaceId:1, spaceName:'own' }])
    await call('user','DELETE',bindings + '/2',403)
    assert.deepEqual((await call('user','DELETE',bindings + '/1',200)).data, { verseId:1 })
    assert.deepEqual(await list(), [])
    assert.deepEqual(await db.query('SELECT verse_id,space_id FROM verse_space'), [{ verse_id:2,space_id:2 }])

    const named = before.links.filter(({ parent, child }) =>
      parent === 'admin' && /^(organization|user-management)\./.test(child)).map(row => row.child)
    assert.equal(named.length, 11)
    for (const permission of [...admin,...named]) {
      assert.equal(await can({ db, user:{ id:1 } }, permission), false, permission)
      assert.equal(await can({ db, user:{ id:2 } }, permission), true, permission)
    }
    for (const path of lists) {
      await call('user','GET',path,403)
      await call('admin','GET',path,200)
    }
    await db.query("DELETE FROM auth_item_child WHERE parent='admin' AND child IN ('organization.list','user-management.list-users')")
    for (const path of lists) assert.equal((await call('admin','GET',path,403)).code, 2003)
    await assert.rejects(run('up'), /Missing named RBAC grant/)
    await db.query("INSERT INTO auth_item(name,type) VALUES ('fixture-management',2)")
    await db.query(`INSERT INTO auth_item_child(parent,child) VALUES ('admin','fixture-management'),
      ('fixture-management','organization.list'),('fixture-management','user-management.list-users')`)
    assert.equal((await run('verify')).status, 'current')
    for (const path of lists) await call('admin','GET',path,200)
  })

  await scenario('conflicting permission definitions stop the entire repair', async (t, db, run) => {
    await db.query('INSERT INTO auth_item(name,type) VALUES (?,1)', [slam[2]])
    const conflict = await snapshot(db)
    for (const mode of ['plan','up','verify']) await assert.rejects(run(mode), /RBAC/)
    assert.deepEqual(await snapshot(db), conflict)
    await db.query('UPDATE auth_item SET type=2 WHERE name=?', [slam[2]])
    await db.query("INSERT INTO auth_item_child(parent,child) VALUES (?,'organization.update')", [slam[2].toUpperCase()])
    await assert.rejects(run('up'), /RBAC route with child grants/)
    assert.equal(await can({ db, user:{ id:1 } }, 'organization.update'), false)
  })

  await t.test('an interrupted grant rolls back new items and links together', async () => {
    const before = await snapshot(db)
    const fault = new Error('interrupted after first link')
    const interrupted = {
      ...db,
      transaction:(work, options) => db.transaction(tx => work({
        ...tx,
        async query(sql, values) {
          const result = await tx.query(sql, values)
          if (sql.startsWith('INSERT INTO auth_item_child')) throw fault
          return result
        },
      }), options),
    }
    await assert.rejects(runConsole({ db:interrupted, env }, ['db/dev-rbac/up','--confirm=' + env.MYSQL_DB]), err => err === fault)
    assert.deepEqual(await snapshot(db), before)
  })
}
