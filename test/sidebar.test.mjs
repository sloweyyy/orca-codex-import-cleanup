// Ported reference cases: the opt-in sidebar edit on a temp SQLite file (5 cases).
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { loadSqlite, readSettings, sidebarApply } from '../src/sidebar.mjs'
import { tempDir } from './helpers.mjs'

const sqlite = await loadSqlite()
let dir, db, backupDir

export function makeSettings(sq, path, keep, drop, extra = {}) {
  const con = new sq.DatabaseSync(path)
  con.exec(
    'create table settings (scope text not null, key text not null, value text not null, primary key (scope, key)) without rowid'
  )
  const all = [...keep, ...drop]
  const rows = [
    ['global', 'local-projects', Object.fromEntries(all.map((i) => [i, { id: i, name: i, rootPaths: [`/r/${i}`] }]))],
    ['global', 'project-order', all],
    ['global', 'app-server-project-id-by-legacy-project-id-by-host', { 'local:/h': Object.fromEntries(all.map((i) => [i, 's' + i])) }],
    ['global', 'thread-project-assignments', Object.fromEntries(all.map((i) => [`t${i}`, { projectKind: 'local', projectId: i }]))],
    ['owner', 'unified-sidebar-project-order-v1', [...all.map((i) => `codex:project:${i}`), 'chatgpt:project:g-1']]
  ]
  const ins = con.prepare('insert into settings values (?,?,?)')
  for (const [s, k, v] of rows) ins.run(s, k, JSON.stringify(v))
  for (const i of all) ins.run('owner', `sidebar-project-expanded-v1-codex:${i}`, 'true')
  for (const [sk, v] of Object.entries(extra)) {
    const [s, k] = sk.split('|')
    ins.run(s, k, v)
  }
  con.close()
}

function rows() {
  const con = new sqlite.DatabaseSync(db, { readOnly: true })
  try {
    return Object.fromEntries([...readSettings(con).values()].map((r) => [`${r.scope}|${r.key}`, r.value]))
  } finally {
    con.close()
  }
}

const t = (i) => ({ id: i, path: `/r/${i}` })
const opts = (isRunning = async () => false) => ({ sqlite, db, backupDir, isRunning })

beforeEach(() => {
  dir = tempDir()
  db = join(dir, 'gs.sqlite')
  backupDir = join(dir, 'bk')
})

test('removes only the targets, everywhere', async () => {
  makeSettings(sqlite, db, ['keep1', 'keep2'], ['drop1'])
  const res = await sidebarApply([t('drop1')], opts())
  assert.equal(res.status, 'applied')
  const r = rows()
  assert.ok(!Object.entries(r).some(([k, v]) => k.includes('drop1') || v.includes('drop1')))
  assert.deepEqual(new Set(Object.keys(JSON.parse(r['global|local-projects']))), new Set(['keep1', 'keep2']))
  assert.ok(r['owner|unified-sidebar-project-order-v1'].includes('chatgpt:project:g-1'))
  const bk = new sqlite.DatabaseSync(res.backup, { readOnly: true })
  assert.ok(bk.prepare("select value from settings where key='local-projects'").get().value.includes('drop1'))
  bk.close()
  assert.equal((await sidebarApply([], opts())).status, 'nothing to do')
})

test('an unknown setting skips only that id', async () => {
  makeSettings(sqlite, db, ['keep1'], ['drop1', 'drop2'], {
    'owner|selected-project': '{"type":"local","projectId":"drop1"}'
  })
  const res = await sidebarApply([t('drop1'), t('drop2')], opts())
  assert.equal(res.status, 'applied')
  assert.deepEqual(res.applied, ['drop2'])
  assert.ok('drop1' in res.skipped)
  assert.ok('drop1' in JSON.parse(rows()['global|local-projects']))
})

test('a path reference skips the id', async () => {
  makeSettings(sqlite, db, [], ['drop1'], { 'global|recent-x': '["/r/drop1/file.py"]' })
  const before = rows()
  const res = await sidebarApply([t('drop1')], opts())
  assert.equal(res.status, 'nothing applied')
  assert.deepEqual(rows(), before)
  assert.ok(!(existsSync(backupDir) && readdirSync(backupDir).length))
})

test('deferred while Codex desktop is running', async () => {
  makeSettings(sqlite, db, ['keep1'], ['drop1'])
  const before = rows()
  const res = await sidebarApply([t('drop1')], opts(async () => true))
  assert.ok(res.status.startsWith('deferred'))
  assert.deepEqual(rows(), before)
})

test('Codex starting mid-edit rolls back', async () => {
  makeSettings(sqlite, db, ['keep1'], ['drop1'])
  let n = 0
  const flaky = async () => ++n >= 3 // closed at the first two checks, running at the last one
  const before = rows()
  const res = await sidebarApply([t('drop1')], opts(flaky))
  assert.ok(res.status.startsWith('check failed'), JSON.stringify(res))
  assert.deepEqual(rows(), before)
})
