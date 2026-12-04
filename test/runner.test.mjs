// Runner tests: pending retry and expiry, the late-import scan, and the opt-in sidebar step.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createLog } from '../src/log.mjs'
import { createRegistryStore, handleRemovedEvent, runAndRecord } from '../src/runner.mjs'
import { loadSqlite } from '../src/sidebar.mjs'
import { FakeCodex, git, imp, initRepo, tempDir, thr } from './helpers.mjs'

const sqlite = await loadSqlite()
const DAY = 86400 * 1000

function world({ addGitWorktree = false } = {}) {
  const base = tempDir()
  const root = join(base, 'ws')
  const repo = join(base, 'repos', 'demo')
  mkdirSync(repo, { recursive: true })
  initRepo(repo)
  mkdirSync(join(root, 'demo'), { recursive: true })
  const wt = join(root, 'demo', 'wt1')
  if (addGitWorktree) {
    git(repo, 'worktree', 'add', '-q', '-b', 'b1', wt)
    git(repo, 'worktree', 'lock', wt) // keep git listing it after the folder goes
  }
  const store = {}
  const storage = {
    get: async (k) => (k in store ? structuredClone(store[k]) : null),
    set: async (k, v) => {
      store[k] = structuredClone(v)
    }
  }
  store.registry = { [wt]: { host: 'local', kind: 'worktree', ids: [`rid::${wt}`] } }
  const codex = new FakeCodex({
    imports: [imp('t1', wt)],
    live: [thr('t1', wt)],
    projects: [{ id: 'p1', name: 'wt1', roots: [wt] }]
  })
  let now = Date.now()
  const deps = {
    host: async (m) => {
      if (m === 'workspace.list') return { workspaces: [], truncated: false }
      if (m === 'project.list') {
        return { projects: [{ id: 'rid', name: 'demo', kind: 'git', hostId: 'local', path: repo }], truncated: false }
      }
      throw new Error('unexpected ' + m)
    },
    storage,
    registry: createRegistryStore(storage),
    log: createLog(join(base, 'log.jsonl')),
    startCodex: async () => codex,
    sqlite,
    sidebarDb: join(base, 'gs.sqlite'),
    backupDir: join(base, 'bk'),
    isRunning: async () => false,
    codexHome: '/h',
    now: () => now,
    sleep: async () => {}
  }
  const settings = { workspacesRoot: root, dryRun: false, editCodexSidebar: false }
  return { base, root, repo, wt, store, codex, deps, settings, advance: (ms) => (now += ms) }
}

const event = (wt) => ({ workspaceId: `rid::${wt}`, workspaceListId: `rid::${wt}`, kind: 'worktree', path: wt })

test('an unconfirmed removal stays pending and is retried on the timer', async () => {
  const w = world({ addGitWorktree: true })
  // Simulate Orca removing the folder while git still lists the worktree.
  const { rmSync } = await import('node:fs')
  rmSync(w.wt, { recursive: true, force: true })
  const first = await handleRemovedEvent(event(w.wt), w.deps, w.settings, { waitMs: 0 })
  assert.equal(first.status, 'not confirmed')
  assert.deepEqual(w.codex.writeCalls(), [])
  assert.match(w.store.pending[w.wt].last_reason, /git still lists this worktree/)
  assert.equal(w.store.pending[w.wt].event_proof, true)
  git(w.repo, 'worktree', 'unlock', w.wt)
  git(w.repo, 'worktree', 'prune')
  const again = await runAndRecord('maintain', { apply: true }, w.deps, w.settings)
  assert.equal(again.status, 'ok')
  assert.deepEqual(w.codex.writeCalls(), [
    ['thread/archive', { threadId: 't1' }],
    ['project/delete', { projectId: 'p1' }]
  ])
  assert.deepEqual(w.store.pending, {})
})

test('a pending path is dropped after 7 days', async () => {
  const w = world({ addGitWorktree: true })
  const { rmSync } = await import('node:fs')
  rmSync(w.wt, { recursive: true, force: true })
  await handleRemovedEvent(event(w.wt), w.deps, w.settings, { waitMs: 0 })
  w.advance(6 * DAY)
  await runAndRecord('maintain', { apply: true }, w.deps, w.settings)
  assert.ok(w.wt in w.store.pending, 'still pending after 6 days')
  w.advance(2 * DAY)
  await runAndRecord('maintain', { apply: true }, w.deps, w.settings)
  assert.deepEqual(w.store.pending, {})
  assert.deepEqual(w.codex.writeCalls(), [])
})

test('a pending path is dropped when its folder exists again', async () => {
  const w = world()
  w.store.pending = { [w.wt]: { first_seen: new Date().toISOString(), event_proof: true, attempts: 1 } }
  mkdirSync(w.wt)
  await runAndRecord('maintain', { apply: true }, w.deps, w.settings)
  assert.deepEqual(w.store.pending, {})
  assert.deepEqual(w.codex.writeCalls(), [])
})

test('the late-import scan acts only on confirmed paths', async () => {
  const w = world()
  const other = join(w.root, 'demo', 'never-seen')
  w.codex.imports.push(imp('t2', other))
  w.codex.live.push(thr('t2', other))
  const res = await runAndRecord('maintain', { apply: true }, w.deps, w.settings)
  assert.equal(res.status, 'ok')
  assert.deepEqual(
    w.codex.writeCalls().map(([m, p]) => [m, p.threadId || p.projectId]),
    [['thread/archive', 't1'], ['project/delete', 'p1']]
  )
  assert.equal(res.report.skipped_paths.length, 0) // no noise for the unconfirmed path
})

test('the stale dry run counts removed worktrees that have no Orca record', async () => {
  const w = world()
  w.store.registry = {}
  const res = await runAndRecord('stale', { apply: false }, w.deps, w.settings)
  assert.match(res.summary, /1 removed worktrees skipped: no Orca record \(removed before the plugin was installed\)/)
  assert.deepEqual(w.codex.writeCalls(), [])
})

function makeDesktopDb(path, wt) {
  const con = new sqlite.DatabaseSync(path)
  con.exec('create table settings (scope text not null, key text not null, value text not null, primary key (scope, key)) without rowid')
  const ins = con.prepare('insert into settings values (?,?,?)')
  ins.run('global', 'local-projects', JSON.stringify({ L1: { id: 'L1', name: 'wt1', rootPaths: [wt] } }))
  ins.run('global', 'project-order', JSON.stringify(['L1']))
  ins.run('global', 'app-server-project-id-by-legacy-project-id-by-host', JSON.stringify({ 'local:/h': { L1: 'p1' } }))
  con.close()
}

function desktopRows(path) {
  const con = new sqlite.DatabaseSync(path, { readOnly: true })
  try {
    return con.prepare('select scope, key, value from settings order by scope, key').all().map((r) => ({ ...r }))
  } finally {
    con.close()
  }
}

test('with the sidebar setting on, the entry goes after its project is deleted', async () => {
  const w = world()
  makeDesktopDb(w.deps.sidebarDb, w.wt)
  const res = await runAndRecord('stale', { apply: true }, w.deps, { ...w.settings, editCodexSidebar: true })
  assert.equal(res.report.sidebar.result.status, 'applied')
  assert.ok(!JSON.stringify(desktopRows(w.deps.sidebarDb)).includes('L1'))
  assert.equal(readdirSync(w.deps.backupDir).length, 1)
})

test('a dry run with the sidebar setting on plans but never writes the file', async () => {
  const w = world()
  makeDesktopDb(w.deps.sidebarDb, w.wt)
  // An earlier run archived the chat and deleted the project, so only the entry is left.
  w.codex.live[0].archived = true
  w.codex.projectList = []
  const before = desktopRows(w.deps.sidebarDb)
  const res = await runAndRecord('stale', { apply: true }, w.deps, { ...w.settings, editCodexSidebar: true, dryRun: true })
  assert.deepEqual(res.report.sidebar.remove.map((x) => x.id), ['L1'])
  assert.equal(res.report.sidebar.result, undefined)
  assert.deepEqual(desktopRows(w.deps.sidebarDb), before)
  assert.ok(!existsSync(w.deps.backupDir))
  assert.deepEqual(w.codex.writeCalls(), [])
})
