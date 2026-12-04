// Ported reference cases: path matching, planning and applying (11 cases).
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { applyItem } from '../src/applier.mjs'
import { planForPath } from '../src/planner.mjs'
import { canon, isWithin, isWithinCi } from '../src/util.mjs'
import { ALWAYS, FakeCodex, W, byId, imp, tempDir, thr } from './helpers.mjs'

const ids = (list) => list.map((t) => t.id)

test('is_within is not a string prefix', () => {
  assert.ok(isWithin(W + '/sub', W))
  assert.ok(!isWithin(W + '-bar', W))
  assert.ok(isWithinCi(W.toUpperCase() + '/x', W))
})

test('canon keeps a removed path under a symlinked parent', () => {
  const d = tempDir()
  const real = join(d, 'real')
  mkdirSync(real)
  const link = join(d, 'link')
  symlinkSync(real, link)
  assert.equal(canon(join(link, 'gone', 'x')), join(canon(real), 'gone', 'x'))
})

test('imported chats archived and single-root project deleted', () => {
  const live = [thr('t1', W), thr('t2', W + '/frontend')]
  const it = planForPath(W, [imp('t1', W), imp('t2', W + '/frontend')], byId(live), live, [
    { id: 'p1', name: 'wt', roots: [W] }
  ])
  assert.deepEqual(new Set(ids(it.archive)), new Set(['t1', 't2']))
  assert.deepEqual(ids(it.delete_projects), ['p1'])
})

test('sibling prefix, parent, multi-root and below-path projects are not deleted', () => {
  const projects = [
    { id: 'sib', name: 's', roots: [W + '-bar'] },
    { id: 'parent', name: 'r', roots: ['/Users/x/orca/workspaces/repo'] },
    { id: 'multi', name: 'm', roots: [W, '/elsewhere'] },
    { id: 'below', name: 'b', roots: [W + '/frontend'] }
  ]
  const live = [thr('t9', W + '-bar')]
  const it = planForPath(W, [imp('t9', W + '-bar')], { t9: live[0] }, live, projects)
  assert.deepEqual(it.archive, [])
  assert.deepEqual(it.delete_projects, [])
  assert.deepEqual(new Set(ids(it.skipped_projects)), new Set(['multi', 'below']))
})

test('a native chat in a subfolder or in other letter case blocks the project', () => {
  for (const nativeCwd of [W + '/backend', W.toUpperCase()]) {
    const live = [thr('t1', W), thr('native', nativeCwd)]
    const it = planForPath(W, [imp('t1', W)], { t1: live[0] }, live, [{ id: 'p1', name: 'wt', roots: [W] }])
    assert.deepEqual(ids(it.archive), ['t1'], nativeCwd)
    assert.deepEqual(it.delete_projects, [], nativeCwd)
    assert.ok(ids(it.skipped_threads).includes('native'))
  }
})

test('a chat assigned to the project from elsewhere blocks delete', () => {
  const live = [thr('t1', W), thr('other', '/elsewhere', { projectId: 'p1' })]
  const it = planForPath(W, [imp('t1', W)], { t1: live[0] }, live, [{ id: 'p1', name: 'wt', roots: [W] }])
  assert.deepEqual(it.delete_projects, [])
})

test('a descendant outside the worktree skips its parent', () => {
  const live = [
    thr('t1', W),
    thr('kid', '/elsewhere', { parent: 't1' }),
    thr('t2', W),
    thr('kid2', W + '/x', { parent: 't2' })
  ]
  const it = planForPath(W, [imp('t1', W), imp('t2', W)], byId(live), live, [])
  assert.deepEqual(ids(it.archive), ['t2'])
  assert.deepEqual(it.archive[0].with_descendants, ['kid2'])
  assert.ok(ids(it.skipped_threads).includes('t1'))
})

test('already archived, missing thread and cwd mismatch', () => {
  const it = planForPath(
    W,
    [imp('a', W), imp('gone', W), imp('moved', W)],
    { a: thr('a', W, { archived: true }), moved: thr('moved', '/other') },
    [],
    []
  )
  assert.deepEqual(ids(it.already_archived), ['a'])
  assert.deepEqual(new Set(ids(it.skipped_threads)), new Set(['gone', 'moved']))
})

test('an archive failure keeps the project', async () => {
  const fc = new FakeCodex({ live: [thr('t1', W)], failArchive: ['t1'] })
  const done = await applyItem({ path: W, archive: [{ id: 't1' }], delete_projects: [{ id: 'p1' }] }, fc, ALWAYS)
  assert.ok(done.errors.length)
  assert.ok(!fc.calls.map(([m]) => m).includes('project/delete'))
})

test('a late chat keeps the project', async () => {
  const fc = new FakeCodex({ live: [thr('late', W + '/sub')] })
  const done = await applyItem({ path: W, archive: [], delete_projects: [{ id: 'p1' }] }, fc, ALWAYS)
  assert.deepEqual(done.deleted_projects, [])
})

test('a failed re-check changes nothing', async () => {
  const fc = new FakeCodex({ live: [thr('t1', W)] })
  const done = await applyItem(
    { path: W, archive: [{ id: 't1' }], delete_projects: [{ id: 'p1' }] },
    fc,
    async () => false
  )
  assert.deepEqual(fc.calls, [])
  assert.ok(done.errors.length)
})
