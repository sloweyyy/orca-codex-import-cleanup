// Worker tests with Orca's test kit: events, commands and settings over a mock host.
// Run with `orca plugin test`; Codex, git and SQLite are fakes or temp files.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createLog } from '../src/log.mjs'
import { createActivate, deactivate } from '../src/worker.mjs'
import { FakeCodex, imp, initRepo, tempDir, thr } from './helpers.mjs'

const CAPS = ['workspace:read', 'storage:own', 'settings:own', 'notifications:show']

function setup({ host = 'local', settings = {} } = {}) {
  const base = tempDir()
  const root = join(base, 'ws')
  const repo = join(base, 'repos', 'demo')
  mkdirSync(repo, { recursive: true })
  initRepo(repo)
  mkdirSync(join(root, 'demo'), { recursive: true })
  const wt = join(root, 'demo', 'wt1') // never created on disk: already removed
  const row = { id: `rid::${wt}`, kind: 'worktree', name: 'wt1', path: wt, branch: 'wt1', hostId: host }
  const projects = { projects: [{ id: 'rid', name: 'demo', kind: 'git', hostId: 'local', path: repo }], truncated: false }
  const codex = new FakeCodex({
    imports: [imp('t1', wt)],
    live: [thr('t1', wt)],
    projects: [{ id: 'p1', name: 'wt1', roots: [wt] }]
  })
  const started = []
  const log = createLog(join(base, 'log.jsonl'))
  const sqliteUses = []
  // Any use of SQLite is recorded and fails. `then` is read when the value passes through a promise.
  const spySqlite = new Proxy(
    {},
    {
      get: (_t, k) => {
        if (k === 'then') return undefined
        sqliteUses.push(k)
        throw new Error('sqlite touched')
      }
    }
  )
  const mh = mockHost({
    capabilities: CAPS,
    results: { 'workspace.list': { workspaces: [row], truncated: false }, 'project.list': projects },
    settings: { workspacesRoot: root, dryRun: false, editCodexSidebar: false, ...settings }
  })
  const overrides = {
    log,
    timers: false,
    removedWaitMs: 0,
    sqlite: spySqlite,
    isRunning: async () => {
      sqliteUses.push('isRunning')
      return true
    },
    startCodex: async () => {
      started.push(1)
      return codex
    },
    reveal: () => {}
  }
  const module = { default: createActivate(overrides), deactivate }
  const removeFromOrca = () => mh.respond('workspace.list', { workspaces: [], truncated: false })
  const event = { workspaceId: row.id, workspaceListId: row.id, kind: 'worktree', path: wt }
  return { mh, module, codex, started, log, sqliteUses, removeFromOrca, event, wt }
}

test('a local removal archives the imported chat and deletes the project', async () => {
  const s = setup()
  const worker = await mountWorker(s.module, { host: s.mh })
  s.removeFromOrca()
  await worker.emit('workspace.removed', s.event)
  assert.deepEqual(s.codex.writeCalls(), [
    ['thread/archive', { threadId: 't1' }],
    ['project/delete', { projectId: 'p1' }]
  ])
  assert.ok(s.log.loggedRemovalPaths().has(s.wt))
  assert.deepEqual(s.mh.data().storage.pending, {})
  await worker.deactivate()
})

test('a removal event for a non-local workspace is ignored', async () => {
  const s = setup({ host: 'ssh:box' })
  const worker = await mountWorker(s.module, { host: s.mh })
  s.removeFromOrca()
  await worker.emit('workspace.removed', s.event)
  assert.equal(s.started.length, 0)
  assert.deepEqual(s.codex.calls, [])
  assert.ok(s.log.entries().some((e) => e.event === 'workspace.removed.ignored' && /not a local/.test(e.reason)))
  assert.ok(!s.log.loggedRemovalPaths().has(s.wt))
  await worker.deactivate()
})

test('a removal event for a workspace the plugin never saw is not acted on', async () => {
  const s = setup()
  s.removeFromOrca() // the registry seed sees nothing
  const worker = await mountWorker(s.module, { host: s.mh })
  await worker.emit('workspace.removed', s.event)
  assert.equal(s.started.length, 0)
  assert.ok(s.log.entries().some((e) => /host unknown/.test(e.reason || '')))
  await worker.deactivate()
})

test('with the sidebar setting off the sidebar is never touched', async () => {
  const s = setup()
  const worker = await mountWorker(s.module, { host: s.mh })
  s.removeFromOrca()
  await worker.emit('workspace.removed', s.event)
  const text = await worker.command('cleanNow')
  assert.ok(!/desktop sidebar/.test(text))
  assert.deepEqual(s.sqliteUses, [])
  await worker.deactivate()
})

test('the dry-run setting makes no write call', async () => {
  const s = setup({ settings: { dryRun: true } })
  const worker = await mountWorker(s.module, { host: s.mh })
  s.removeFromOrca()
  await worker.emit('workspace.removed', s.event)
  const text = await worker.command('cleanNow')
  assert.match(text, /Dry-run setting is on/)
  assert.match(text, /archive chat t1/)
  assert.deepEqual(s.codex.writeCalls(), [])
  assert.equal(s.mh.data().storage.pending, undefined)
  await worker.deactivate()
})

test('the dry run command plans and changes nothing', async () => {
  const s = setup()
  const worker = await mountWorker(s.module, { host: s.mh })
  s.removeFromOrca()
  const text = await worker.command('dryRun')
  assert.match(text, /archive chat t1/)
  assert.match(text, /delete project p1/)
  assert.deepEqual(s.codex.writeCalls(), [])
  assert.ok(s.mh.callsOf('notifications.show').length >= 1)
  await worker.deactivate()
})

test('the open log command names the log file', async () => {
  const s = setup()
  const worker = await mountWorker(s.module, { host: s.mh })
  assert.match(await worker.command('openLog'), /Log: .*log\.jsonl/)
  await worker.deactivate()
})
