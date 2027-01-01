import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from '../src/database.js'
import { can } from '../src/identity/rbac.js'
import { campusRoutes } from '../src/assets/campus.js'
import { crudRoutes } from '../src/assets/crud.js'
import { subtitleRoutes } from '../src/assets/subtitles.js'
import { registeredUpload } from '../src/assets/upload-registration.js'
import { lifecycleRoutes } from '../src/identity/lifecycle.js'
import { userRoutes } from '../src/identity/users.js'
import { routes as educationRoutes } from '../src/education.js'
import { routes as organizationRoutes } from '../src/organizations.js'
import { routes as sceneRoutes } from '../src/scenes/index.js'
import { error } from '../src/http.js'
import { users } from '../src/management/queries.js'
import { batch, changeRole, create, remove, update } from '../src/management/commands.js'
import { runConsole } from '../src/console/index.js'
import { databasePlan } from '../src/console/schema.js'
import { exerciseDevRbac } from './fixtures/dev-rbac.js'
import { exerciseSpaces } from './fixtures/experience-spaces.js'

const devDatabase = 'bujiaban_development'

test('bundled SQL only creates ordered main-database tables and seeds RBAC definitions', async () => {
  const plan = await databasePlan()
  const names = new Set()
  for (const item of plan) {
    assert.match(item.version, /^node:\d{3}-[a-z-]+:[a-f0-9]{64}$/)
    for (const sql of item.ddl) {
      const name = /^CREATE TABLE `(\w+)`/.exec(sql)[1]
      assert.ok(!names.has(name))
      assert.doesNotMatch(sql, /\b(DROP|TRUNCATE|INSERT|ALTER|USE|DATABASE)\b|AUTO_INCREMENT=|\/\*!/i)
      names.add(name)
      for (const [, parent] of sql.matchAll(/REFERENCES `(\w+)`/g)) assert.ok(names.has(parent), parent)
    }
    for (const seed of item.seeds) {
      assert.match(seed, /^INSERT INTO `auth_(rule|item|item_child)` /)
      assert.doesNotMatch(seed, /auth_assignment|password_hash|@[^\s']+\.[a-z]+[\s']/i)
    }
  }
  for (const name of ['user','organization','user_organization','device_sn','resource_subtitle','migration','domain',
    'experience_space','experience_space_version']) assert.ok(names.has(name))
  assert.ok(!names.has('plugins'))
})

test('db commands fail closed without an explicit target and matching write confirmation', async () => {
  for (const [env, args] of [
    [{}, ['db/init']], [{ MYSQL_DB:'mysql' }, ['db/init','--confirm=mysql']],
    [{ MYSQL_DB:'target' }, ['db/init']], [{ MYSQL_DB:'target' }, ['db/upgrade','--confirm=other']],
    [{ MYSQL_DB:'target' }, ['db/init','--confirm=target','--force']],
    [{ MYSQL_DB:'target' }, ['db/verify','--apply']],
    [{ MYSQL_DB:'target' }, ['db/nickname/up']],
    [{ MYSQL_DB:'target' }, ['db/nickname/up','--confirm=other']],
    [{ MYSQL_DB:'target' }, ['db/nickname/up','--confirm=target','--force']],
    [{ MYSQL_DB:'target' }, ['db/nickname/plan','--confirm=target']],
    [{ MYSQL_DB:'target' }, ['db/nickname/verify','--apply']],
    [{ MYSQL_DB:'target' }, ['db/nickname/down','--confirm=target']],
    [{ MYSQL_DB:'target' }, ['db/file-references/up']],
    [{ MYSQL_DB:'target' }, ['db/file-references/up','--confirm=other']],
    [{ MYSQL_DB:'target' }, ['db/file-references/up','--confirm=target','--force']],
    [{ MYSQL_DB:'target' }, ['db/file-references/plan','--confirm=target']],
    [{ MYSQL_DB:'target' }, ['db/file-references/verify','--apply']],
    [{ MYSQL_DB:'target' }, ['db/file-references/down','--confirm=target']],
    [{ MYSQL_DB:devDatabase }, ['db/dev-rbac/up']],
    [{ MYSQL_DB:devDatabase }, ['db/dev-rbac/up','--confirm=other']],
    [{ MYSQL_DB:devDatabase }, ['db/dev-rbac/up','--confirm=' + devDatabase,'--force']],
    [{ MYSQL_DB:devDatabase }, ['db/dev-rbac/plan','--confirm=' + devDatabase]],
    [{ MYSQL_DB:devDatabase }, ['db/dev-rbac/verify','--apply']],
    [{ MYSQL_DB:devDatabase }, ['db/dev-rbac/down','--confirm=' + devDatabase]],
    ...['', '0', '-5', '1.1', '2e3', '08', '2147483648', '123 OR 1'].map(id =>
      [{ MYSQL_DB:'target' }, ['db/account-deletion/plan','--id=' + id]]),
    [{ MYSQL_DB:'target' }, ['db/account-deletion/plan']],
    [{ MYSQL_DB:'target' }, ['db/account-deletion/plan','--id=2','--confirm=target']],
    [{ MYSQL_DB:'target' }, ['db/account-deletion/up','--confirm=target']],
  ]) await assert.rejects(runConsole({ env }, args), /MYSQL_DB|arguments/)
})

test('the development RBAC repair rejects a different configured or selected database', async () => {
  const db = { one:async () => ({ name:'other' }), transaction:assert.fail, query:assert.fail }
  for (const target of ['other',devDatabase]) {
    for (const mode of ['plan','verify','up']) {
      const args = ['db/dev-rbac/' + mode]
      if (mode === 'up') args.push('--confirm=' + target)
      await assert.rejects(runConsole({ db, env:{ MYSQL_DB:target } }, args),
        target === devDatabase ? /Database selection mismatch/ : /MYSQL_DB/)
    }
  }
})

test('status reads only, and unmanaged, changed or partial history never receives DDL', async () => {
  const env = { MYSQL_DB:'fixture' }
  for (const [version, status] of [[null,'unmanaged'], ['node:000-baseline:wrong','diverged']]) {
    const seen = []
    const db = {
      one: async () => ({ name:'fixture' }),
      async query(sql) {
        seen.push(sql)
        return sql.includes('information_schema') ? [{ TABLE_NAME:'migration', ENGINE:'InnoDB' }] :
          version ? [{ version, apply_time:1 }] : []
      },
    }
    assert.equal(JSON.parse(await runConsole({ db, env }, ['db/status'])).status, status)
    for (const action of ['init','upgrade']) {
      await assert.rejects(runConsole({ db, env }, ['db/'+action,'--confirm=fixture']), /empty database|unmanaged|diverged/)
    }
    assert.ok(seen.every(sql => sql.startsWith('SELECT ')))
  }
})

// Opt in only. Never connect to caller-supplied database settings. The random
// credentials are passed to Docker by environment, not through process arguments.
test('isolated MySQL 8.4 initialization, upgrade, authorization and specialist migrations', {
  skip: process.env.XRUGC_SCHEMA_DOCKER_TEST !== '1', timeout:120000,
}, async t => {
  const directory = mkdtempSync(join(tmpdir(),'xrugc-node-schema-'))
  t.after(() => rmSync(directory, { recursive:true, force:true }))
  // The development-only repair validates DATABASE() even in this disposable container.
  const env = { MYSQL_HOST:'127.0.0.1', MYSQL_DB:devDatabase, MYSQL_USERNAME:'fixture',
    MYSQL_PASSWORD:randomBytes(24).toString('hex'), MYSQL_SERVER_PUBLIC_KEY:join(directory,'public.pem') }
  const docker = (...args) => execFileSync('docker', args, { encoding:'utf8', timeout:30000, stdio:['ignore','pipe','pipe'],
    env:{ ...process.env, MYSQL_PASSWORD:env.MYSQL_PASSWORD, MYSQL_DATABASE:env.MYSQL_DB, MYSQL_USER:env.MYSQL_USERNAME } }).trim()
  // Only this disposable server runs without binlogging, so Task51's append-only
  // triggers require no global privileges for the schema-scoped fixture user.
  const id = docker('run','-d','--pull=never','--rm','-p','127.0.0.1::3306','-e','MYSQL_RANDOM_ROOT_PASSWORD=yes',
    '-e','MYSQL_DATABASE','-e','MYSQL_USER','-e','MYSQL_PASSWORD','mysql:8.4','--skip-log-bin')
  t.after(() => docker('rm','-f',id))
  env.MYSQL_PORT = docker('port',id,'3306/tcp').split(':').at(-1)
  for (let i=0; ;i++) {
    try {
      docker('exec',id,'mysqladmin','--protocol=tcp','ping')
      writeFileSync(env.MYSQL_SERVER_PUBLIC_KEY, docker('exec',id,'cat','/var/lib/mysql/public_key.pem')+'\n')
      break
    } catch {
      if (i>=70) throw new Error('Temporary MySQL failed to start.')
      await wait(800)
    }
  }
  const services = connect(env)
  const { db } = services
  const ctx = { db, env }
  const run = (...args) => runConsole(ctx, args)
  const confirm = '--confirm=' + env.MYSQL_DB
  try {
    assert.equal(JSON.parse(await run('db/status')).status,'empty')
    assert.equal(JSON.parse(await run('db/init',confirm)).installed,3)
    assert.equal(JSON.parse(await run('db/verify')).verified,true)
    for (const table of ['user','auth_assignment','user_info']) assert.equal((await db.one('SELECT COUNT(*) n FROM '+table)).n,0)
    await assert.rejects(run('db/init',confirm),/empty database/)
    assert.equal(JSON.parse(await run('db/upgrade',confirm)).installed,0)
    await db.query("INSERT INTO user (id,username) VALUES (1,'fixture_one'),(2,'fixture_two')")
    await db.query("INSERT INTO auth_assignment (item_name,user_id) VALUES ('user','1'),('admin','2')")
    await exerciseDevRbac(t, db, env, directory)
    await t.test('a managed page cannot combine an old count with a concurrent rename', async () => {
      const query = { search:'fixture_one' }
      const reader = {
        transaction: (work, options) => db.transaction(tx => work({
          ...tx,
          async one(sql, values) {
            const row = await tx.one(sql, values)
            // Write through a second pooled connection after the count.
            await db.query("UPDATE user SET username='renamed' WHERE id=1")
            return row
          },
        }), options),
      }
      try {
        const page = await users({ db:reader, query })
        assert.equal(page.pagination.total, 1)
        assert.deepEqual(page.data.map(user => user.username), ['fixture_one'])
        assert.equal((await users({ db, query })).pagination.total, 0)
      } finally {
        await db.query("UPDATE user SET username='fixture_one' WHERE id=1")
      }
    })
    assert.equal(await can({ db,user:{ id:1 } },'user-management.list-users'),false)
    assert.equal(await can({ db,user:{ id:2 } },'user-management.list-users'),true)
    assert.equal(await can({ db,user:{ id:1 } },'/v1/verse/create'),true)
    assert.equal(await can({ db,user:{ id:1 } },'/v1/plugin-user/change-role'),false)
    assert.equal(await can({ db,user:{ id:2 } },'/v1/plugin-user/change-role'),true)
    assert.match(await run('web-mcp-p2-migrate/verify'),/=READY/)
    assert.match(await run('task51-migrate/plan'),/EXACT_ONE/)
    assert.match(await run('task51-migrate/up','1'),/APPLIED_EXACT_ONE/)
    assert.match(await run('task51-migrate/plan'),/ALREADY_APPLIED/)
    // Reconstruct the previous version in this disposable, isolated schema.
    await db.query("DELETE FROM migration WHERE version LIKE 'node:002-%'")
    await assert.rejects(run('db/upgrade',confirm),{ code:'ER_TABLE_EXISTS_ERROR' })
    await db.query('DROP TABLE experience_space_version,experience_space')
    await db.query("DELETE FROM auth_item WHERE name LIKE '@restful/v1/experience-space/%'")
    await db.query("DELETE FROM migration WHERE version LIKE 'node:001-%'")
    await assert.rejects(run('db/upgrade',confirm),{ code:'ER_TABLE_EXISTS_ERROR' })
    await db.query('DROP TABLE resource_subtitle')
    assert.equal(JSON.parse(await run('db/status')).status,'pending')
    assert.equal(JSON.parse(await run('db/upgrade',confirm)).installed,2)
    assert.equal(JSON.parse(await run('db/verify')).verified,true)
    assert.equal(await can({ db,user:{ id:1 } },'/v1/experience-space/publish'),true)
    assert.equal((await db.one('SELECT COUNT(*) n FROM user')).n,2)
    await t.test('cleanup and direct deletion preserve all live file references, including profiles and other owners', async () => {
      const rollback = new Error('discard file fixtures')
      await assert.rejects(db.transaction(async tx => {
        const keys = await tx.query("SELECT TABLE_NAME AS t,COLUMN_NAME AS c FROM information_schema.KEY_COLUMN_USAGE " +
          "WHERE TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME='file'")
        const refs = keys.map(({ t, c }) => t + '.' + c).sort()
        assert.deepEqual(refs, [
          'edu_class.image_id','edu_school.image_id','group.image_id','meta.image_id','phototype.image_id',
          'resource.file_id','resource.image_id','space.file_id','space.image_id','space.mesh_id','user_info.avatar_id','verse.image_id'
        ])
        for (let id = 1; id <= 14; id++) await tx.query("INSERT INTO file(id,user_id,md5) VALUES(?,1,'fixture')", [id])
        await tx.query("INSERT INTO user_info(user_id,avatar_id,gold,points) VALUES(2,11,7,99)")
        await tx.query("INSERT INTO resource(id,name,type,author_id,file_id,image_id) VALUES(1,'first','picture',1,11,13)")
        let status
        await crudRoutes['v1/resource/delete']({ db:tx, params:{ id:1 }, user:{ id:1 }, status:n => { status = n }, error })
        assert.equal(status,204)
        assert.deepEqual(await tx.one('SELECT avatar_id,gold,points FROM user_info WHERE user_id=2'), { avatar_id:11, gold:7, points:99 })
        assert.equal(await tx.one('SELECT id FROM file WHERE id=13'),null)

        await tx.query("INSERT INTO edu_class(image_id,created_at,updated_at) VALUES(1,NOW(),NOW())")
        await tx.query("INSERT INTO edu_school(image_id,created_at,updated_at) VALUES(2,NOW(),NOW())")
        await tx.query("INSERT INTO `group`(user_id,image_id,created_at,updated_at) VALUES(2,3,NOW(),NOW())")
        await tx.query("INSERT INTO meta(author_id,image_id) VALUES(2,4)")
        await tx.query("INSERT INTO phototype(author_id,image_id,title,created_at) VALUES(2,5,'P',NOW())")
        await tx.query("INSERT INTO resource(name,type,author_id,file_id,image_id) VALUES('other','picture',2,6,7)")
        await tx.query("INSERT INTO space(name,user_id,file_id,image_id,mesh_id) VALUES('S',2,8,9,10)")
        await tx.query("INSERT INTO verse(name,author_id,image_id) VALUES('V',2,12)")
        for (let id = 1; id <= 12; id++) {
          await tx.query("INSERT INTO resource(name,type,author_id,file_id,image_id) VALUES('own','picture',1,?,14)", [id])
        }
        await tx.query("INSERT INTO organization(id,title,name,created_at,updated_at) VALUES(1,'test','test',1,1)")
        await tx.query("INSERT INTO user_organization(user_id,organization_id) VALUES(1,1),(2,1)")
        const cleared = await campusRoutes['v1/plugin-campus/clear-content']({
          db:tx, user:{ id:2, roles:['admin'] }, body:{ organization_id:1, user_ids:[1], confirm:true }, status:assert.fail
        })
        assert.equal(cleared.data.results[0].cleared.resource_count,12)
        assert.deepEqual((await tx.query('SELECT id FROM file ORDER BY id')).map(r => r.id), Array.from({ length:12 }, (_,i) => i+1))
        const deleteFile = (id, user = 1) => crudRoutes['v1/file/delete']({
          db:tx, params:{ id }, user:{ id:user }, error, header:() => {},
          env:{ DEPLOYMENT_MODE:'local', LEGACY_RATE_LIMIT_STORAGE:'yii-request' },
          status:n => assert.equal(n,204)
        })
        await assert.rejects(deleteFile(11,2), { status:403 })
        for (let id = 1; id <= 12; id++) await assert.rejects(deleteFile(id), { status:409 })
        assert.equal((await tx.one('SELECT COUNT(*) n FROM file')).n,12)
        assert.deepEqual(await tx.one('SELECT avatar_id,gold,points FROM user_info WHERE user_id=2'), { avatar_id:11, gold:7, points:99 })
        assert.deepEqual(await tx.one('SELECT file_id,image_id,mesh_id FROM space WHERE user_id=2'), { file_id:8, image_id:9, mesh_id:10 })
        await tx.query('UPDATE user_info SET avatar_id=NULL WHERE user_id=2')
        assert.equal(await deleteFile(11),null)
        await assert.rejects(deleteFile(11), { status:404 })
        throw rollback
      }), e => e === rollback)
    })

    await t.test('cleanup sees an avatar committed after the initial transaction snapshot', async () => {
      await db.query("INSERT INTO file(id,user_id,md5) VALUES (90,1,'concurrent')")
      await db.query("INSERT INTO resource(id,author_id,name,type,file_id) VALUES (90,1,'own','picture',90)")
      await db.transaction(async tx => {
        assert.equal(await tx.one('SELECT id FROM user_info WHERE avatar_id=90'),null)
        await db.query('INSERT INTO user_info(user_id,avatar_id,points) VALUES (2,90,125)')
        await crudRoutes['v1/resource/delete']({ db:tx, params:{ id:90 }, user:{ id:1 }, status:n => assert.equal(n,204), error })
      }, { isolation:'REPEATABLE READ' })
      assert.equal(await db.one('SELECT id FROM resource WHERE id=90'),null)
      assert.deepEqual(await db.one('SELECT points FROM user_info WHERE avatar_id=90'), { points:125 })
      await db.query('DELETE FROM user_info WHERE avatar_id=90')
      await db.query('DELETE FROM file WHERE id=90')
    })

    await t.test('subtitle deletion serializes with binding and preserves the snapshot file', async () => {
      const ctx = { db, user:{ id:2, status:10 }, error, header() {},
        env:{ ENABLE_DEV_SUBTITLE_RESOURCES:'1', FILE_STORAGE_DRIVER:'local' } }
      const remove = (id = 81, fileId = '71') => subtitleRoutes['v1/subtitle/delete']({
        ...ctx, params:{ id }, query:{ fileId },
      })
      const bind = (target, previous) => subtitleRoutes['v1/subtitle/set-binding']({
        ...ctx, params:{ id:82 }, body:{ subtitleResourceId:target, previousSubtitleResourceId:previous },
      })
      const link = () => db.one('SELECT subtitle_resource_id FROM resource_subtitle WHERE media_resource_id=82')
      const snapshot = JSON.stringify([{ id:81, type:'subtitle', file:{ id:71 } }])
      await db.query("INSERT INTO file(id,user_id,md5) VALUES (71,2,'subtitle'),(72,2,'video'),(73,1,'other')")
      await db.query(`INSERT INTO resource(id,author_id,name,type,file_id) VALUES
        (81,2,'caption','subtitle',71),(82,2,'movie','video',72),(83,1,'other','subtitle',73)`)
      await db.query("INSERT INTO verse(id,name,author_id) VALUES(81,'published',2)")
      await db.query('INSERT INTO snapshot(verse_id,resources) VALUES (81,?)', [snapshot])
      try {
        await assert.rejects(remove(82,'72'), { status:404 })
        await assert.rejects(remove(83,'73'), { status:404 })
        await assert.rejects(remove(81,'70'), { status:409 })
        await bind(81,null)
        await assert.rejects(remove(), { status:409, message:/先解除/ })
        assert.deepEqual(await link(), { subtitle_resource_id:81 })
        await bind(null,81)

        // Either transaction may acquire the owner's lock first. Both must
        // never succeed, since the FK would silently cascade the new link.
        const [binding, deletion] = await Promise.allSettled([bind(81,null), remove()])
        if (binding.status === 'fulfilled') {
          assert.equal(deletion.reason?.status, 409)
          assert.deepEqual(await link(), { subtitle_resource_id:81 })
          await bind(null,81)
          assert.deepEqual(await remove(), { id:81 })
        } else {
          assert.equal(binding.reason.status, 404)
          assert.deepEqual(deletion.value, { id:81 })
        }
        await assert.rejects(remove(), { status:404 })
        assert.equal(await link(), null)
        assert.deepEqual(await db.one('SELECT id FROM file WHERE id=71'), { id:71 })
        const saved = await db.one('SELECT resources FROM snapshot WHERE verse_id=81')
        assert.deepEqual(JSON.parse(saved.resources), JSON.parse(snapshot))
      } finally {
        await db.query('DELETE FROM verse WHERE id=81')
        await db.query('DELETE FROM resource WHERE id IN (81,82,83)')
        await db.query('DELETE FROM file WHERE id IN (71,72,73)')
      }
    })

    await t.test('upload registration checks every candidate without crossing owners or collating filenames', async () => {
      const rollback = new Error('discard upload registrations')
      await assert.rejects(db.transaction(async tx => {
        const filename = 'café.txt', md5 = 'a'.repeat(32), key = 'docs/' + filename
        const input = { key, filename, md5, bucket:'store' }
        const registered = () => registeredUpload({ db:tx, env:{}, user:{ id:1 } }, input)
        const rows = Array.from({ length:130 }, (_, i) => [1, md5, filename, '/storage/store/v' + i + '/' + filename])
        rows.push([1, md5, 'docs/cafe.txt', '/storage/store/' + key], [2, md5, key, '/storage/store/' + key])
        await tx.query('INSERT INTO file(user_id,md5,file.key,url) VALUES ' + rows.map(() => '(?,?,?,?)').join(','), rows.flat())
        assert.equal(await registered(),false)
        await tx.query('INSERT INTO file(user_id,md5,file.key,url) VALUES(1,?,?,?)',
          [md5, filename, '/storage/store/docs/caf%C3%A9.txt'])
        assert.equal(await registered(),true)
        input.key = '📁/' + filename
        assert.equal(await registered(),false)
        throw rollback
      }), e => e === rollback)
    })

    await t.test('target writes require the current operator, action grant and rank, even after preflight', async () => {
      const rollback = new Error('discard operator changes')
      await assert.rejects(db.transaction(async tx => {
        const ctx = { db:tx, user:{ id:2, roles:['admin'] }, error, env:{},
          body:{ id:1, role:'admin', nickname:'not saved' }, status:n => assert.equal(n, 403) }
        const original = await tx.one('SELECT nickname FROM user WHERE id=1')
        await tx.query("DELETE FROM auth_assignment WHERE user_id='2'")
        await tx.query("INSERT INTO auth_assignment (user_id,item_name) VALUES ('2','manager')")
        for (const [action, command] of [['update-user',update], ['delete-user',remove], ['change-role',changeRole]]) {
          const route = '@restful/v1/plugin-user/' + action
          await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES ('2',?)", [route])
          assert.equal((await command(ctx)).code, 2003)
          await tx.query("DELETE FROM auth_assignment WHERE user_id='2' AND item_name=?", [route])
        }
        await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES " +
          "('2','@restful/v1/plugin-user/change-role'), ('2','user-management.change-role')")
        assert.equal((await changeRole(ctx)).code, 2005)
        await tx.query('UPDATE user SET status=0 WHERE id=2')
        for (const command of [update, remove, changeRole]) await assert.rejects(command(ctx), { status:401 })
        assert.deepEqual(await tx.one('SELECT nickname FROM user WHERE id=1'), original)
        assert.deepEqual(await tx.query("SELECT item_name FROM auth_assignment WHERE user_id='1'"), [{ item_name:'user' }])
        throw rollback
      }), err => err === rollback)
    })

    await t.test('organization writes require the current operator and the correct grant', async () => {
      const rollback = new Error('discard organization edits')
      await assert.rejects(db.transaction(async tx => {
        const statuses = []
        const ctx = { db:tx, user:{ id:2, roles:['admin'] }, env:{}, authorize:async () => true, status:n => statuses.push(n) }
        const run = (action, body) => {
          const route = 'v1/organization/' + action
          return organizationRoutes[route]({ ...ctx, route, body })
        }
        const group = { title:'First', name:'first' }
        const { data } = await run('create', group)
        assert.equal((await run('create', group)).code, 4220)
        const body = { id:data.id, title:'Next', name:'other', user_id:1, organization_id:data.id }
        assert.deepEqual((await run('update', body)).data, { id:data.id, title:'Next', name:'first' })
        body.title = 'Rejected'
        await tx.query("DELETE FROM auth_assignment WHERE user_id='2'")
        for (const action of ['create', 'update', 'bind-user', 'unbind-user']) {
          await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES ('2',?)", ['@restful/v1/organization/' + action])
          assert.equal((await run(action, body)).code, 2003)
        }
        assert.deepEqual(statuses, [422, 403, 403, 403, 403])
        await tx.query('UPDATE user SET status=0 WHERE id=2')
        await assert.rejects(run('update', body), { status:401 })
        assert.deepEqual(await tx.query("SELECT title FROM organization WHERE name IN ('first','other')"), [{ title:'Next' }])
        throw rollback
      }), err => err === rollback)
    })

    await t.test('all membership editors check the same locked set before changing data', async () => {
      const rollback = new Error('discard membership changes')
      await assert.rejects(db.transaction(async tx => {
        await tx.query("INSERT INTO organization(id,name,title,created_at,updated_at) VALUES(7,'alpha','A',1,1),(12,'beta','B',1,1)")
        const statuses = []
        const ctx = { db:tx, user:{ id:2, roles:['admin'] }, env:{}, authorize:async () => true, status:n => statuses.push(n) }
        const edit = (action, org, expected) => {
          const route = 'v1/organization/' + action
          const body = { user_id:1, organization_id:org, expected_organization_ids:expected }
          return organizationRoutes[route]({ ...ctx, route, body })
        }
        const before = await tx.one('SELECT nickname FROM user WHERE id=1')
        assert.equal((await edit('bind-user', 7, [])).code, 0)
        assert.equal((await edit('bind-user', 12, [])).code, 4090)
        assert.equal((await edit('bind-user', 12, ['7'])).code, 0)
        assert.equal((await edit('unbind-user', 7, [7])).code, 4090)
        const body = { id:1, nickname:'pending', organization_ids:[], expected_organization_ids:[7] }
        assert.equal((await update({ ...ctx, body })).code, 4090)
        assert.deepEqual(await tx.one('SELECT nickname FROM user WHERE id=1'), before)
        assert.equal((await edit('unbind-user', 7, [12, '7', 12])).code, 0)
        await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES('1','root')")
        assert.equal((await edit('unbind-user', 12, [])).code, 2003)
        assert.deepEqual(statuses, [409, 409, 409, 403])
        assert.deepEqual(await tx.query('SELECT organization_id FROM user_organization WHERE user_id=1'), [{ organization_id:12 }])
        throw rollback
      }), err => err === rollback)
    })

    // Direct handler tests must supply the same route grant as a request
    // which passed the guard. Keep these grants local to the test accounts.
    const grantPerson = async (conn, ...actions) => {
      for (const action of actions) {
        const name = '@restful/v1/person/' + action
        await conn.query('INSERT IGNORE INTO auth_item (name,type) VALUES (?,2)', [name])
        await conn.query("INSERT INTO auth_assignment (user_id,item_name) VALUES ('2',?)", [name])
      }
    }

    await t.test('person edits stop when the administrator keeps only the route grant', async () => {
      const rollback = new Error('discard changed administrator')
      await assert.rejects(db.transaction(async tx => {
        const route = 'v1/person/auth'
        const ctx = { db:tx, route, error, user:{ id:2, roles:['admin'] }, body:{ id:1, auth:'manager' },
          env:{}, status:n => assert.equal(n, 403) }
        assert.equal((await userRoutes[route](ctx)).code, 2003)
        await grantPerson(tx, 'auth')
        await tx.query("DELETE FROM auth_assignment WHERE user_id='2' AND item_name='admin'")
        await assert.rejects(userRoutes[route](ctx), { status:403, message:'权限不足' })
        await tx.query('UPDATE user SET status=0 WHERE id=2')
        await assert.rejects(userRoutes[route](ctx), { status:401 })
        assert.deepEqual(await tx.query("SELECT item_name FROM auth_assignment WHERE user_id='1'"), [{ item_name:'user' }])
        throw rollback
      }), err => err === rollback)
    })

    await t.test('both role editors reject an outdated selection before replacing assignments', async () => {
      const rollback = new Error('discard role changes')
      await assert.rejects(db.transaction(async tx => {
        await grantPerson(tx, 'auth')
        const statuses = []
        const ctx = { db:tx, env:{}, user:{ id:2, roles:['admin'] }, error, status:n => statuses.push(n) }
        const edit = (role, expected_roles) => changeRole({ ...ctx, body:{ id:1, role, expected_roles } })
        const person = (auth, expected_roles) => userRoutes['v1/person/auth']({
          ...ctx, route:'v1/person/auth', body:{ id:1, auth, expected_roles },
        })
        const stale = { code:4090, message:'账号权限或组织已变更，请刷新后重试' }
        assert.equal((await edit('manager', ['user'])).code, 0)
        assert.deepEqual(await person('user', ['user']), stale)
        assert.deepEqual(await edit('user', ['user']), stale)
        assert.deepEqual(await edit('user', null), stale)
        assert.deepEqual(statuses, [409, 409, 409])
        assert.deepEqual(await tx.query("SELECT item_name FROM auth_assignment WHERE user_id='1' ORDER BY item_name"),
          [{ item_name:'manager' }, { item_name:'user' }])
        assert.equal((await person('user', ['user', 'manager', 'user'])).assigned.user, 'role')
        assert.equal((await edit('manager')).code, 0)
        throw rollback
      }), err => err === rollback)
    })

    await t.test('plugin management protects root by role definition and keeps assignment spelling in profiles', async () => {
      const rollback = new Error('discard protected accounts')
      await assert.rejects(db.transaction(async tx => {
        await grantPerson(tx, 'auth', 'update', 'delete')
        await tx.query("INSERT INTO user(id,username) VALUES(3,'fixture_delegate')")
        await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES('3','root')")
        await tx.query("INSERT INTO user(id,username) VALUES(39,'fixture_protected'),(40,'fixture_peer')")
        await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES('39','user'),('39','ROOT'),('40','ADMIN'),('040','root')")
        const user = { id:2, roles:['admin'] }
        const ctx = { db:tx, body:{ id:39, nickname:'edited', role:'user' }, user, status:n => assert.equal(n, 403) }
        for (const command of [update, remove, changeRole]) {
          assert.equal((await command(ctx)).code, 2006)
        }
        for (const action of ['update', 'delete', 'auth']) {
          const route = 'v1/person/' + action
          const request = { ...ctx, route, env:{}, error, params:{ id:'39' }, body:{ ...ctx.body, auth:'manager' } }
          await assert.rejects(userRoutes[route](request),
            { status:400, message:action === 'delete' ? 'root用户不可删除' : 'root用户不可修改' })
        }
        assert.deepEqual(await tx.one('SELECT nickname FROM user WHERE id=39'), { nickname:null })
        assert.equal(await tx.one('SELECT id FROM user_info WHERE user_id=39'), null)
        const peer = await update({ ...ctx, body:{ id:40, nickname:'peer' }, status:assert.fail })
        assert.deepEqual(peer.data.roles, ['ADMIN'])
        assert.equal(peer.data.nickname, 'peer')
        const delegate = { ...ctx, route:'v1/person/auth', env:{}, error, user:{ id:3, roles:['root'] },
          body:{ id:40, auth:'admin' } }
        assert.equal((await userRoutes[delegate.route](delegate)).success, 1)
        assert.equal((await userRoutes[delegate.route](delegate)).success, 0)
        throw rollback
      }), e => e === rollback)
    })

    for (const route of ['v1/person/delete', 'v1/plugin-user/delete-user']) {
      await t.test(route + ' keeps other profiles and removes only the deleted account grants', async () => {
        const rollback = new Error('discard account removal')
        await assert.rejects(db.transaction(async tx => {
          await tx.query("INSERT INTO user(id,username,status,created_at,updated_at) VALUES(31,'remove_me',10,1,1)")
          await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES('31','user'),('031','user')")
          await tx.query("INSERT INTO file(id,user_id,md5) VALUES(31,31,'owned'),(32,1,'other')")
          await tx.query("INSERT INTO user_info(user_id,avatar_id,gold,points) VALUES(31,31,1,2),(1,31,9,35),(1,32,11,71)")
          const handler = userRoutes[route] ?? remove
          if (route === 'v1/person/delete') await grantPerson(tx, 'delete')
          const response = await handler({
            db:tx, route, env:{}, user:{ id:2, roles:['admin'] }, params:{ id:'31' }, body:{ id:31 }, error, status:assert.fail
          })
          assert.deepEqual(response, route === 'v1/person/delete' ? { success:true } : { code:0, message:'删除成功' })
          assert.equal(await tx.one('SELECT id FROM user WHERE id=31'),null)
          assert.equal(await tx.one('SELECT id FROM file WHERE id=31'),null)
          assert.equal(await tx.one('SELECT id FROM user_info WHERE user_id=31'),null)
          assert.deepEqual(await tx.query('SELECT avatar_id,gold,points FROM user_info WHERE user_id=1 ORDER BY gold'),
            [{ avatar_id:null, gold:9, points:35 }, { avatar_id:32, gold:11, points:71 }])
          assert.deepEqual(await tx.query("SELECT user_id FROM auth_assignment WHERE user_id IN ('31','031')"), [{ user_id:'031' }])
          throw rollback
        }), e => e === rollback)
      })
    }

    await t.test('an account cannot take another owner’s files, covers or school down with it', async () => {
      const rollback = new Error('discard shared file references')
      await assert.rejects(db.transaction(async tx => {
        await tx.query("INSERT INTO user(id,username) VALUES(36,'file_provider')")
        await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES('36','user')")
        await tx.query("INSERT INTO file(id,user_id,md5) VALUES(36,36,'shared'),(37,1,'local')")
        await tx.query("INSERT INTO user_info(user_id,avatar_id,points) VALUES(1,36,27)")
        await tx.query("INSERT INTO verse(id,author_id,updater_id,name,image_id) VALUES(36,1,1,'shared',36),(37,36,36,'mine',36)")
        await tx.query("INSERT INTO resource(id,author_id,updater_id,name,type,file_id) VALUES(36,1,1,'shared','picture',36)")
        await tx.query("INSERT INTO space(id,user_id,name,mesh_id,image_id) VALUES(36,1,'shared',36,36)")
        await tx.query("INSERT INTO edu_school(id,name,principal,image_id,created_at,updated_at) VALUES(36,'shared',1,36,NOW(),NOW())")
        const ctx = { db:tx, env:{}, user:{ id:2, roles:['admin'] }, body:{ id:36 }, params:{ id:'36' }, error }
        await grantPerson(tx, 'delete')
        const person = 'v1/person/delete'
        for (const [table, column] of [['resource','file_id'], ['space','mesh_id'], ['verse','image_id'], ['edu_school','image_id']]) {
          let status
          const reply = await remove({ ...ctx, status:value => { status = value } })
          assert.equal(status, 409)
          assert.equal(reply.code, 4091)
          assert.match(reply.message, /文件/)
          await assert.rejects(userRoutes[person]({ ...ctx, route:person }), { status:409, message:reply.message })
          assert.ok(await tx.one("SELECT 1 FROM auth_assignment WHERE user_id='36'"))
          assert.deepEqual(await tx.one('SELECT avatar_id,points FROM user_info WHERE user_id=1'), { avatar_id:36, points:27 })
          await tx.query('UPDATE ' + table + ' SET ' + column + '=37 WHERE id=36')
        }
        assert.equal((await remove({ ...ctx, status:assert.fail })).code, 0)
        assert.equal(await tx.one('SELECT id FROM verse WHERE id=37'), null)
        assert.deepEqual(await tx.one('SELECT image_id,mesh_id FROM space WHERE id=36'), { image_id:null, mesh_id:37 })
        assert.deepEqual(await tx.one('SELECT avatar_id,points FROM user_info WHERE user_id=1'), { avatar_id:null, points:27 })
        throw rollback
      }), e => e === rollback)
    })

    await t.test('removing a principal requires a handover before the account can be deleted', async () => {
      const rollback = new Error('discard principal handover')
      await assert.rejects(db.transaction(async tx => {
        await tx.query("INSERT INTO user(id,username) VALUES(41,'principal')")
        await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES('41','manager')")
        await tx.query("INSERT INTO edu_school(id,principal,name,created_at,updated_at) VALUES(41,41,'a',NOW(),NOW()),(42,41,'b',NOW(),NOW())")
        await tx.query("INSERT INTO edu_class(id,school_id,name,created_at,updated_at) VALUES(41,41,'class',NOW(),NOW())")
        const ctx = { db:tx, env:{}, user:{ id:2, roles:['admin'] }, body:{ id:41 }, params:{ id:'41' }, error }
        await grantPerson(tx, 'delete')
        const person = 'v1/person/delete'
        for (const id of [41, 42]) {
          let status
          const reply = await remove({ ...ctx, status:value => { status = value } })
          assert.equal(status, 409)
          assert.equal(reply.code, 4091)
          assert.match(reply.message, /校长/)
          await assert.rejects(userRoutes[person]({ ...ctx, route:person }), { status:409, message:reply.message })
          assert.ok(await tx.one("SELECT 1 FROM auth_assignment WHERE user_id='41'"))
          await tx.query('UPDATE edu_school SET principal=? WHERE id=?', [id === 41 ? 1 : null, id])
        }
        assert.equal((await remove({ ...ctx, status:assert.fail })).code, 0)
        assert.deepEqual(await tx.query('SELECT principal FROM edu_school WHERE id IN (41,42) ORDER BY id'),
          [{ principal:1 }, { principal:null }])
        assert.ok(await tx.one('SELECT id FROM edu_class WHERE school_id=41'))
        throw rollback
      }), e => e === rollback)
    })

    // A grant on the legacy text key '01' must not rank account 1 as root.
    await db.query("INSERT INTO auth_assignment (item_name,user_id) VALUES ('root','01')")
    const ranked = await users({ db, query: { sort:'roles', order:'desc' } })
    assert.deepEqual(ranked.data.map(row => [row.id, row.roles]), [[2, ['admin']], [1, ['user']]])
    await t.test('removing an editor or publisher cannot remove another account’s scene or snapshot', async () => {
      const rollback = new Error('discard contributor fixtures')
      await assert.rejects(db.transaction(async tx => {
        await tx.query("INSERT INTO user(id,username) VALUES(30,'collaborator')")
        await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES('30','user')")
        await tx.query("INSERT INTO verse(id,author_id,updater_id,name) VALUES(30,1,30,'shared'),(31,30,30,'mine')")
        const ctx = { db:tx, env:{}, user:{ id:2, roles:['admin'] }, body:{ id:30 }, params:{ id:'30' }, error }
        await grantPerson(tx, 'delete')
        const person = 'v1/person/delete'
        const blocked = async () => {
          let status
          const reply = await remove({ ...ctx, status:value => { status = value } })
          assert.equal(status, 409)
          assert.equal(reply.code, 4091)
          await assert.rejects(userRoutes[person]({ ...ctx, route:person }), { status:409, message:reply.message })
          assert.ok(await tx.one("SELECT 1 FROM auth_assignment WHERE user_id='30'"))
        }
        await blocked()
        await tx.query('UPDATE verse SET updater_id=1 WHERE id=30')
        await tx.query('INSERT INTO snapshot(id,verse_id,created_by) VALUES(30,30,30)')
        await blocked()
        assert.ok(await tx.one('SELECT id FROM snapshot WHERE id=30'))
        await tx.query('UPDATE snapshot SET created_by=1 WHERE id=30')
        assert.deepEqual(await userRoutes[person]({ ...ctx, route:person }), { success:true })
        assert.equal(await tx.one('SELECT id FROM verse WHERE id=31'), null)
        assert.ok(await tx.one('SELECT id FROM verse WHERE id=30'))
        throw rollback
      }), error => error === rollback)
    })

    await t.test('account deletion planning reports other owners and school relationships without writing', async () => {
      const rollback = new Error('discard dependency plan')
      await assert.rejects(db.transaction(async tx => {
        await tx.query("INSERT INTO user(id,username) VALUES(30,'never_in_report')")
        await tx.query("INSERT INTO file(id,user_id,md5) VALUES(30,30,'never_in_report')")
        await tx.query("INSERT INTO verse(id,author_id,image_id,updater_id,name) VALUES(30,1,30,30,'never_in_report'),(31,30,30,30,'mine')")
        await tx.query('INSERT INTO user_info(user_id,avatar_id,gold) VALUES(1,30,91),(30,30,44)')
        await tx.query('INSERT INTO edu_school(principal,created_at,updated_at) VALUES(30,NOW(),NOW())')
        const runPlan = id => runConsole({ db:tx, env }, ['db/account-deletion/plan', '--id=' + id])
        await assert.rejects(runPlan(99999), /not found/)
        const raw = await runPlan(30)
        assert.doesNotMatch(raw, /never_in_report/)
        const result = JSON.parse(raw)
        assert.equal(result.dryRun, true)
        assert.equal(result.ownedFiles, 1)
        assert.equal(result.fileOwnerRule, 'CASCADE')
        assert.deepEqual(result.references, [
          { field:'edu_school.principal', count:1, effect:'cascade' },
          { field:'user_info.avatar_id', count:1, effect:'clear-avatar' },
          { field:'verse.image_id', count:1, effect:'cascade' },
          { field:'verse.updater_id', count:1, effect:'cascade' },
        ])
        assert.equal(await runPlan(30), raw)
        assert.equal((await tx.one('SELECT gold FROM user_info WHERE avatar_id=30 AND user_id=1')).gold, 91)
        throw rollback
      }), error => error === rollback)
    })

    await t.test('optional file protection keeps previews, owners and required file keys separate', async () => {
      const plan = () => run('db/file-references/plan').then(JSON.parse)
      const upgrade = () => run('db/file-references/up', confirm).then(JSON.parse)
      const history = () => db.query('SELECT * FROM migration ORDER BY version')
      const versions = await history()
      const pending = ['edu_class.image_id', 'edu_school.image_id', 'group.image_id', 'meta.image_id',
        'phototype.image_id', 'resource.image_id', 'user_info.avatar_id', 'verse.image_id']
      assert.deepEqual((await plan()).pending, pending)
      await assert.rejects(run('db/file-references/verify'), /require SET NULL/)
      await db.query('ALTER TABLE verse DROP FOREIGN KEY `fk-verse-image_id`')
      await assert.rejects(upgrade(), /verse\.image_id/)
      await db.query('ALTER TABLE verse ADD CONSTRAINT `fk-verse-image_id` FOREIGN KEY (image_id) REFERENCES file(id) ON DELETE CASCADE')
      assert.deepEqual((await plan()).pending, pending)
      await db.query('CREATE TABLE name_collision (id INT PRIMARY KEY, image_id INT, CONSTRAINT `fk-verse-image_id-nullable` ' +
        'FOREIGN KEY (image_id) REFERENCES file(id))')
      await assert.rejects(upgrade(), /name already in use/)
      await db.query('DROP TABLE name_collision')
      assert.deepEqual((await plan()).pending, pending)
      await db.query("INSERT INTO user(id,username) VALUES(32,'cover_owner')")
      await db.query("INSERT INTO file(id,user_id,md5) VALUES(33,32,'cover'),(34,1,'picture')")
      await db.query("INSERT INTO verse(id,name,author_id,image_id) VALUES(33,'shared',1,33)")
      await db.query("INSERT INTO resource(id,author_id,file_id,image_id,type,name) VALUES(34,1,34,33,'picture','sample')")
      await db.query('INSERT INTO user_info(id,user_id,avatar_id,gold,points) VALUES(33,1,33,8,37)')
      // Emulate an interruption between the first two implicit commits.
      const interrupted = { ...db, query(sql, args) {
        if (sql.startsWith('ALTER TABLE `edu_school`')) throw new Error('maintenance interrupted')
        return db.query(sql, args)
      } }
      await assert.rejects(runConsole({ db:interrupted, env }, ['db/file-references/up', confirm]), /maintenance interrupted/)
      assert.deepEqual((await plan()).pending, pending.slice(1))
      assert.deepEqual((await upgrade()).changed, pending.slice(1))
      assert.deepEqual((await upgrade()).changed, [])
      assert.equal(JSON.parse(await run('db/file-references/verify')).status, 'current')
      const report = JSON.parse(await run('db/account-deletion/plan', '--id=32'))
      assert.deepEqual(report.references, [
        { field:'resource.image_id', count:1, effect:'set-null' },
        { field:'user_info.avatar_id', count:1, effect:'clear-avatar' },
        { field:'verse.image_id', count:1, effect:'set-null' },
      ])
      assert.deepEqual(await history(), versions)
      assert.equal(JSON.parse(await run('db/verify')).verified, true)
      assert.equal((await db.one('SELECT image_id FROM verse WHERE id=33')).image_id, 33)
      await db.query('DELETE FROM user WHERE id=32')
      assert.deepEqual(await db.one('SELECT author_id,image_id FROM verse WHERE id=33'), { author_id:1, image_id:null })
      assert.deepEqual(await db.one('SELECT file_id,image_id FROM resource WHERE id=34'), { file_id:34, image_id:null })
      assert.deepEqual(await db.one('SELECT gold,points,avatar_id FROM user_info WHERE id=33'), { gold:8, points:37, avatar_id:null })
      await db.query('DELETE FROM verse WHERE id=33')
      await db.query('DELETE FROM resource WHERE id=34')
      await db.query('DELETE FROM file WHERE id=34')
      await db.query('DELETE FROM user_info WHERE id=33')
    })

    await t.test('the optional nickname upgrade preserves existing values and versions', async () => {
      const history = () => db.query("SELECT version,apply_time FROM migration WHERE version LIKE 'node:%' ORDER BY version")
      const initial = await history()
      await db.query("UPDATE user SET nickname='学员' WHERE id=1")
      assert.equal(JSON.parse(await run('db/nickname/plan')).status, 'pending')
      const nickname = '𠮷 🚲'
      let status
      const user = { id:2, roles:['admin'] }
      const rejected = await update({ db, user, body:{ id:1, nickname }, status: n => { status = n } })
      assert.equal(status, 400)
      assert.equal(rejected.code, 4001)
      assert.deepEqual(await db.one('SELECT nickname FROM user WHERE id=1'), { nickname:'学员' })
      await assert.rejects(run('db/nickname/verify'), /utf8mb4/)
      await db.query('ALTER TABLE user ADD INDEX name_lookup(nickname)')
      await assert.rejects(run('db/nickname/up',confirm), /unsupported/i)
      await db.query('ALTER TABLE user DROP INDEX name_lookup')
      assert.equal(JSON.parse(await run('db/nickname/up',confirm)).changed, true)
      assert.deepEqual(await db.query('SELECT nickname FROM user ORDER BY id'), [{ nickname:'学员' }, { nickname:null }])
      assert.equal(JSON.parse(await run('db/nickname/verify')).status, 'current')
      assert.equal(JSON.parse(await run('db/nickname/up',confirm)).changed, false)
      assert.equal(JSON.parse(await run('db/verify')).verified, true)
      assert.deepEqual(await history(), initial)
      const saved = await update({ db, user, body:{ id:1, nickname } })
      assert.equal(saved.data.nickname, nickname)
      assert.equal((await users({ db, query:{ id:1 } })).data.nickname, nickname)
      await db.query('UPDATE user SET nickname=NULL WHERE id=1')
    })
    await db.query('ALTER TABLE user DROP INDEX username')
    await assert.rejects(run('db/verify'),/unique key user.username/)
    await db.query('ALTER TABLE user ADD UNIQUE INDEX username (username)')
    await db.query('ALTER TABLE snapshot DROP COLUMN space')
    await assert.rejects(run('db/verify'),/snapshot.space/)

    await t.test('managed accounts preserve prior assignments without inheriting them', async () => {
      const password = 'FixtureOnly!-' + randomBytes(12).toString('hex') + '7'
      const actor = { id:2, roles:['admin'] }
      const statuses = []
      const ctx = body => ({ db, body, user:actor, status:code => statuses.push(code) })
      const entry = username => ({ username, password, role:'user' })
      await db.query("INSERT INTO user (id,username) VALUES (100,'sequence_marker')")
      await db.query("INSERT INTO auth_item (name,type) VALUES ('fixture_role',1)")
      await db.query("INSERT INTO auth_assignment (item_name,user_id) VALUES ('fixture_role','101'),('fixture_role','102')")
      assert.deepEqual(await create(ctx(entry('blocked_create'))), { code:5000, message:'创建用户失败' })
      const result = await batch(ctx({ users:[entry('blocked_batch'), entry('independent')] }))
      assert.deepEqual(result.data.results.map(row => [row.username, row.success]), [['blocked_batch', false], ['independent', true]])
      assert.deepEqual(statuses, [500])
      assert.deepEqual(await db.query("SELECT username FROM user WHERE id>100"), [{ username:'independent' }])
      assert.deepEqual(await db.query("SELECT user_id FROM user_info WHERE user_id IN (101,102)"), [])
      assert.deepEqual(await db.query("SELECT item_name FROM auth_assignment WHERE user_id IN ('101','102')"),
        [{ item_name:'fixture_role' }, { item_name:'fixture_role' }])
    })

    async function overlapInserts(prefix, work) {
      const ready = Promise.withResolvers()
      let waiting = 0
      const timer = setTimeout(() => ready.reject(new Error('Writes did not overlap for ' + prefix)), 10000)
      const concurrent = {
        ...db,
        transaction: (work, options) => db.transaction(tx => work({
          ...tx,
          async query(sql, params) {
            if (sql.startsWith(prefix)) {
              if (++waiting === 2) ready.resolve()
              await ready.promise
            }
            return tx.query(sql, params)
          },
        }), options),
      }
      try {
        const responses = await work(concurrent)
        assert.equal(waiting, 2)
        return responses
      } finally { clearTimeout(timer) }
    }

    await t.test('a concurrent edit cannot mix scene attributes and a later script into one revision', async () => {
      for (const [type, field] of [['verse','name'], ['meta','title']]) {
        const { insertId:id } = await db.query(
          `INSERT INTO ${type}(author_id,${field}) VALUES(1,'first')`)
        try {
          await db.query(`INSERT INTO ${type}_code(${type}_id,js) VALUES(?,'first')`, [id])
          for (const action of ['index','view']) {
            const read = source => sceneRoutes['v1/' + type + '/' + action]({
              db:source, error, params:{ id }, user:{ id:1 }, paginate:() => ({ limit:20, offset:0 }),
              query:{ fields:'id,' + field + ',serverRevision', expand:'js', sort:'-id' },
            })
            const get = async source => {
              const result = await read(source)
              return action === 'index' ? result.find(row => row.id === id) : result
            }
            const previous = await get(db)
            // Commit both writes on a different connection once the main row has been read.
            let edited = false
            const observe = reader => ({
              ...reader,
              async query(sql, args) {
                const rows = await reader.query(sql, args)
                if (!edited && sql.startsWith('SELECT ' + type + '.*')) {
                  edited = true
                  await db.transaction(async writer => {
                    await writer.query(`UPDATE ${type} SET ${field}=? WHERE id=?`, [action,id])
                    await writer.query(`UPDATE ${type}_code SET js=? WHERE ${type}_id=?`, [action,id])
                  })
                }
                return rows
              },
            })
            const during = await get({
              ...observe(db),
              transaction:(read, options) => db.transaction(tx => read(observe(tx)), options),
            })
            assert.ok(edited)
            assert.deepEqual(during, previous)
            const current = await get(db)
            assert.equal(current[field], action)
            assert.equal(current.js, action)
            assert.notEqual(current.serverRevision, previous.serverRevision)
          }
        } finally {
          await db.query(`DELETE FROM ${type} WHERE id=?`, [id])
        }
      }
    })

    await t.test('school sorting and principal filtering share the same legacy column and snapshot', async () => {
      const { insertId } = await db.query(
        "INSERT INTO edu_school(name,principal,created_at,updated_at) VALUES('Transfer fixture',1,NOW(),NOW())")
      const transfer = {
        transaction: (read, options) => db.transaction(tx => read({
          ...tx,
          async one(sql, args) {
            const row = await tx.one(sql, args)
            if (sql.includes('COUNT(*)')) await db.query('UPDATE edu_school SET principal=2 WHERE id=?', [insertId])
            return row
          },
        }), options),
      }
      const load = (db, id) => educationRoutes['v1/edu-school/principal']({
        db, user:{ id }, query:{ sort:'-principal_id', search:'Transfer fixture', fields:'id' },
        paginate:() => ({ limit:10, offset:0 }),
      })
      try {
        assert.deepEqual(await load(transfer, 1), [{ id:insertId }])
        assert.deepEqual(await load(db, 1), [])
        assert.deepEqual(await load(db, 2), [{ id:insertId }])
      } finally {
        await db.query('DELETE FROM edu_school WHERE id=?', [insertId])
      }
    })

    await t.test('different students and teachers can enroll through independent routes concurrently', async () => {
      await db.query("INSERT INTO edu_class(id,name,created_at,updated_at) VALUES (1,'A',NOW(),NOW()),(2,'B',NOW(),NOW())")
      for (const [type, alternate] of [['student','edu-student/join'], ['teacher','edu-class/teacher']]) {
        const created = await overlapInserts('INSERT INTO `edu_' + type + '`', concurrent =>
          Promise.all([1,2].map(id => {
            const route = 'v1/' + (id === 1 ? 'edu-' + type + '/create' : alternate)
            return educationRoutes[route]({
              route, db:concurrent, user:{ id }, params:{ id }, query:{}, body:{ class_id:id, user_id:id },
              status:code => assert.equal(code, 201), error, header() {},
            })
          })))
        assert.deepEqual(created.map(row => row.user.username), ['fixture_one','fixture_two'])
      }
    })

    await t.test('a stale removal leaves the teacher assignment in its new class', async () => {
      await db.query("INSERT INTO edu_class(id,name,created_at,updated_at) VALUES (11,'Old',NOW(),NOW()),(12,'New',NOW(),NOW())")
      const { insertId } = await db.query('INSERT INTO edu_teacher(class_id,user_id) VALUES (11,1)')
      const concurrent = {
        transaction:(work, options) => db.transaction(tx => work({
          ...tx,
          async query(sql, params) {
            if (sql.startsWith('DELETE FROM edu_teacher')) {
              await db.query('UPDATE edu_teacher SET class_id=12 WHERE id=?', [insertId])
            }
            return tx.query(sql, params)
          },
        }), options),
      }
      const route = 'v1/edu-class/remove-teacher'
      await assert.rejects(educationRoutes[route]({
        route, db:concurrent, params:{ id:11 }, body:{}, query:{ user_id:1 }, user:{ id:1 }, error, status:assert.fail,
      }), { status:404 })
      assert.deepEqual(await db.one('SELECT class_id,user_id FROM edu_teacher WHERE id=?', [insertId]),
        { class_id:12, user_id:1 })
    })

    await t.test('distinct new accounts can finish their profile checks concurrently', async () => {
      const responses = await overlapInserts('INSERT INTO user_info', concurrent =>
        Promise.all(['parallel_a', 'parallel_b'].map(username => create({
          db:concurrent, user:{ id:2, roles:['admin'] }, status:assert.fail,
          body:{ username, password:'FixtureOnly!-' + randomBytes(12).toString('hex') + '7' },
        }))))
      assert.deepEqual(responses.map(row => row.code), [0, 0])
    })

    await t.test('unrelated legacy accounts can save missing profiles through different routes concurrently', async () => {
      await grantPerson(db, 'update')
      const email = 'unverified@example.invalid'
      await db.query("INSERT INTO user (id,username,email) VALUES (6,'profile_a',NULL),(7,'profile_b',?)", [email])
      const results = await overlapInserts('INSERT INTO user_info', concurrent => {
        const request = { db:concurrent, env:{}, req:{ headers:{} }, error:assert.fail }
        return Promise.all([
          userRoutes['v1/person/update']({
            ...request, route:'v1/person/update', user:{ id:2, roles:['admin'] },
            params:{ id:6 }, body:{ nickname:'updated' },
          }),
          lifecycleRoutes['v1/email/unbind']({
            ...request, route:'v1/email/unbind', user:{ id:7, email, email_verified_at:null },
            redis:{ del:async () => 1 }, status:assert.fail,
          }),
        ])
      })
      assert.deepEqual(results.map(row => row.success), [true,true])
      assert.deepEqual(await db.query('SELECT user_id FROM user_info WHERE user_id IN (6,7) ORDER BY user_id'),
        [{ user_id:6 }, { user_id:7 }])
      assert.deepEqual(await db.one('SELECT nickname FROM user WHERE id=6'), { nickname:'updated' })
      await db.query("DELETE FROM auth_assignment WHERE user_id='2' AND item_name='@restful/v1/person/update'")
      assert.deepEqual(await db.one('SELECT email FROM user WHERE id=7'), { email:null })
    })

    await t.test('late username and email conflicts preserve each account endpoint response', async () => {
      const password = 'LocalOnly!-' + randomBytes(12).toString('hex') + '7'
      const email = 'taken@example.invalid'
      await db.query('UPDATE user SET email=? WHERE id=1', [email])
      await db.query("UPDATE user SET email='original@example.invalid',email_verified_at=123 WHERE id=2")
      const statuses = []
      // The outer preflight cannot see a competing commit yet. All writes
      // and reads in the transaction use the actual MySQL connection.
      const stale = { ...db, one:async () => null }
      const ctx = body => ({ db:stale, body, user:{ id:2, roles:['admin'] }, status:code => statuses.push(code) })
      const duplicate = { username:'FIXTURE_ONE', password, role:'user' }
      assert.deepEqual(await create(ctx(duplicate)), { code:4002, message:'用户名已存在' })
      const group = await batch(ctx({ users:[duplicate, { ...duplicate, username:'other_row' }] }))
      assert.equal(group.data.results[0].error, '用户名已存在')
      assert.equal(group.data.results[1].success, true)
      const conflict = { code:4002, message:'用户名或邮箱已存在' }
      assert.deepEqual(await create(ctx({ username:'unused', password, email })), conflict)
      assert.deepEqual(await update(ctx({ id:2, email })), conflict)
      assert.deepEqual(statuses, [409, 409, 409])
      assert.equal(await db.one("SELECT id FROM user WHERE username='unused'"), null)
      assert.deepEqual(await db.one('SELECT email,email_verified_at FROM user WHERE id=2'),
        { email:'original@example.invalid', email_verified_at:123 })
    })

    await t.test('creating a managed account confirms the organization and response before commit', async () => {
      const password = 'LocalOnly!-' + randomBytes(12).toString('hex') + '7'
      const group = await db.query("INSERT INTO organization (name,title,created_at,updated_at) VALUES ('late_group','Late group',1,1)")
      const id = group.insertId
      const statuses = []
      const createWith = (username, adapter) => create({
        db:adapter, user:{ id:2, roles:['admin'] }, body:{ username, password, organization_ids:[id] }, status:code => statuses.push(code),
      })
      let failedReads = 0
      function failRead(connection) {
        return {
          ...connection,
          async query(sql, args) {
            if (sql.includes('JOIN user_organization')) {
              failedReads++
              throw new Error('Managed profile unavailable')
            }
            return connection.query(sql, args)
          },
        }
      }
      const unavailable = {
        ...failRead(db),
        transaction:(work, options) => db.transaction(tx => work(failRead(tx)), options),
      }
      assert.deepEqual(await createWith('unavailable_profile', unavailable), { code:5000, message:'创建用户失败' })
      assert.equal(failedReads, 1)
      assert.equal(await db.one("SELECT id FROM user WHERE username='unavailable_profile'"), null)
      const disappearing = {
        ...db,
        async transaction(work, options) {
          await db.query('DELETE FROM organization WHERE id=?', [id])
          return db.transaction(work, options)
        },
      }
      assert.deepEqual(await createWith('missing_group', disappearing), { code:4220, message:'存在无效的 organization_ids' })
      assert.equal(await db.one("SELECT id FROM user WHERE username='missing_group'"), null)
      assert.deepEqual(statuses, [500, 422])
    })

    await t.test('batch creation preserves earlier rows and uses the current permission and rank on later rows', async () => {
      const password = 'LocalOnly!-' + randomBytes(12).toString('hex') + '7'
      const entries = ['user', 'admin', 'user'].map((role, index) => ({ username:'batch_check_' + index, role, password }))
      for (const retainGrant of [false, true]) {
        const rollback = new Error('discard batch actors')
        await assert.rejects(db.transaction(async tx => {
          let count = 0
          const adapter = { ...tx, async transaction(work, options) {
            if (++count === 2) {
              await tx.query("DELETE FROM auth_assignment WHERE user_id='2'")
              await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES ('2','manager')")
              if (retainGrant) await tx.query("INSERT INTO auth_assignment(user_id,item_name) VALUES " +
                "('2','@restful/v1/plugin-user/batch-create-users'),('2','user-management.create-user')")
            }
            return tx.transaction(work, options)
          } }
          const result = await batch({ db:adapter, user:{ id:2, roles:['admin'] }, body:{ users:entries }, status:assert.fail })
          assert.equal(result.code, 0)
          assert.equal(count, retainGrant ? 3 : 2)
          assert.deepEqual(result.data.results.map(row => row.success), [true,false,retainGrant])
          assert.equal(result.data.results[1].error, retainGrant ? '不能分配高于自身的角色' : '没有权限执行此操作')
          const saved = await tx.query('SELECT username FROM user WHERE username IN (?) ORDER BY username',
            [entries.map(row => row.username)])
          assert.deepEqual(saved.map(row => row.username), retainGrant ? ['batch_check_0','batch_check_2'] : ['batch_check_0'])
          throw rollback
        }), err => err === rollback)
      }
    })

    await t.test('batch creation keeps committed rows when the selected group disappears', async () => {
      const { insertId:id } = await db.query("INSERT INTO organization (name,title,created_at,updated_at) VALUES ('batch_org','Batch',1,1)")
      const password = 'LocalOnly!-' + randomBytes(12).toString('hex') + '7'
      const entries = ['before_removal','after_removal'].map(username => ({ username, password, role:'user' }))
      let transactions = 0
      const result = await batch({
        db:{
          ...db,
          async transaction(work, options) {
            if (++transactions === 2) await db.query('DELETE FROM organization WHERE id=?', [id])
            return db.transaction(work, options)
          },
        },
        user:{ id:2, roles:['admin'] }, status:assert.fail, body:{ users:entries, organization_ids:[id] },
      })
      assert.deepEqual(result.data.results.map(row => row.success), [true, false])
      assert.equal(result.data.results[1].error, '创建用户失败')
      assert.deepEqual(await db.query('SELECT username FROM user WHERE username IN (?)', [entries.map(row => row.username)]),
        [{ username:'before_removal' }])
      assert.deepEqual(await db.query('SELECT * FROM user_organization WHERE organization_id=?', [id]), [])
    })

    await t.test('campus selection uses the same text ID matching as individual role checks', async () => {
      const group = await db.query("INSERT INTO organization (name,title,created_at,updated_at) VALUES ('campus_group','Campus',1,1)")
      const organization_id = group.insertId
      await db.query("INSERT INTO user (id,username) VALUES (12,'twelve'),(13,'thirteen'),(14,'fourteen')")
      await db.query('INSERT INTO user_organization (user_id,organization_id) VALUES (2,?),(12,?),(13,?),(14,?)',
        [organization_id,organization_id,organization_id,organization_id])
      // The bundled unicode_ci collation equates these full-width digits with
      // the ASCII IDs. A padded numeric string still belongs to a different ID.
      await db.query("INSERT INTO auth_assignment (item_name,user_id) VALUES " +
        "('user','12'),('user','13'),('user','14'),('root','１２'),('manager','１３'),('admin','014')")
      const ctx = { db, user:{ id:2, roles:['admin'] }, query:{ organization_id }, status:assert.fail }
      const result = await campusRoutes['v1/plugin-campus/users'](ctx)
      assert.deepEqual(result.data.map(row => [row.id, row.primary_role]), [[14,'user'],[13,'manager']])
      assert.deepEqual(result.data[1].roles, ['manager','user'])
      const preview = await campusRoutes['v1/plugin-campus/clear-content-preview']({
        ...ctx, body:{ organization_id, user_ids:[13,14] },
      })
      assert.equal(preview.data.skipped_count, 1)
      assert.deepEqual(preview.data.targets.map(row => row.user_id), [14])
      const page = await users({ db, query:{ pageSize:100, sort:'id', order:'asc' } })
      for (const id of [12,13,14]) {
        const detail = await users({ db, query:{ id } })
        assert.deepEqual(page.data.find(row => row.id === id).roles, detail.data.roles)
      }
    })

    await t.test('experience space HTTP lifecycle, permissions, calibration and concurrent writes',
      t => exerciseSpaces(t, db, directory))
    await t.test('incomplete role configuration rolls back the failed account only', async () => {
      const role = 'manager'
      await db.query("INSERT INTO user (id,username) VALUES (3,'operator')")
      await db.query("INSERT INTO auth_assignment (item_name,user_id) VALUES ('root','3')")
      const user = { id:3, roles:['root'] }
      const password = 'FixtureOnly!-' + randomBytes(12).toString('hex') + '7'
      const statuses = []
      const ctx = body => ({ db, body, user, status:code => statuses.push(code) })
      const authorize = userRoutes['v1/person/auth']
      const person = { ...ctx({ id:2, auth:role }), route:'v1/person/auth', env:{} }
      // A permission with the role's name must not count as an existing role.
      await db.query("UPDATE auth_item SET type=2 WHERE name='manager'")
      await assert.rejects(authorize(person), /Missing role configuration/)
      assert.deepEqual(await changeRole(ctx({ id:2, role })), { code:5000, message:'角色修改失败' })
      assert.deepEqual(await db.query("SELECT item_name FROM auth_assignment WHERE user_id='2'"), [{ item_name:'admin' }])
      const result = await batch(ctx({ users:[
        { username:'missing_role', password, role }, { username:'valid_role', password, role:'user' },
      ] }))
      assert.equal(result.code, 0)
      assert.deepEqual(result.data.results.map(row => [row.username, row.success]), [['missing_role', false], ['valid_role', true]])
      assert.equal(await db.one("SELECT id FROM user WHERE username='missing_role'"), null)
      const valid = await db.one("SELECT id FROM user WHERE username='valid_role'")
      assert.deepEqual(await db.query("SELECT item_name FROM auth_assignment WHERE user_id=?", [String(valid.id)]), [{ item_name:'user' }])
      await db.query("DELETE FROM auth_item WHERE name='user'")
      await assert.rejects(authorize({ ...person, body:{ id:2, auth:'user' } }), /Missing role configuration/)
      assert.deepEqual(await create(ctx({ username:'missing_base', password })), { code:5000, message:'创建用户失败' })
      assert.equal(await db.one("SELECT id FROM user WHERE username='missing_base'"), null)
      assert.deepEqual(statuses, [500, 500])
    })
  } finally { await services.close() }
})
