// Ported reference cases: removal evidence with temp git repos and a fake Orca (8 cases).
import assert from 'node:assert/strict'
import { mkdirSync, rmdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { NO_RECORD, removalEvidence } from '../src/evidence.mjs'
import { canon } from '../src/util.mjs'
import { git, initRepo, tempDir } from './helpers.mjs'

let base, repo, root

function fakeOrca(repoPath, worktrees = [], complete = true, proof = []) {
  return {
    complete,
    workspacesRoot: root,
    worktrees: new Set(worktrees.map(canon)),
    repos: new Map([[canon(repoPath), { id: 'rid', path: repoPath }]]),
    repoByName: new Map([[basename(repoPath), canon(repoPath)]]),
    registry: new Set(proof.map(canon)),
    loggedRemovals: new Set()
  }
}

function ev(path, { live = [], proof = true, complete = true } = {}) {
  const p = canon(path)
  return removalEvidence(p, fakeOrca(repo, live, complete, proof ? [p] : []))
}

beforeEach(() => {
  base = tempDir()
  repo = join(base, 'repos', 'demo')
  mkdirSync(repo, { recursive: true })
  initRepo(repo)
  root = join(base, 'workspaces')
  mkdirSync(join(root, 'demo'), { recursive: true })
})

test('confirmed when all evidence is present', async () => {
  const r = await ev(join(root, 'demo', 'gone'))
  assert.ok(r.ok, r.missing.join('; '))
})

test('no Orca record is refused', async () => {
  const r = await ev(join(root, 'demo', 'gone'), { proof: false })
  assert.ok(!r.ok)
  assert.ok(r.missing.includes(NO_RECORD))
})

test("a truncated Orca list is refused", async () => {
  const r = await ev(join(root, 'demo', 'gone'), { complete: false })
  assert.ok(!r.ok)
})

test('a live worktree is refused', async () => {
  const p = join(root, 'demo', 'live')
  git(repo, 'worktree', 'add', '-q', '-b', 'b1', p)
  const r = await ev(p, { live: [p] })
  assert.ok(!r.ok)
  assert.ok(r.missing.includes('Orca still lists this worktree'))
})

test('git still lists it after the folder is gone', async () => {
  const p = join(root, 'demo', 'pruneme')
  git(repo, 'worktree', 'add', '-q', '-b', 'b2', p)
  rmSync(p, { recursive: true, force: true })
  const r = await ev(p)
  assert.ok(r.missing.includes('git still lists this worktree'))
})

test('a missing parent folder is refused', async () => {
  rmdirSync(join(root, 'demo'))
  const r = await ev(join(root, 'demo', 'gone'))
  assert.ok(!r.ok)
})

test('a repo root and a container of a live worktree are refused', async () => {
  assert.ok(!(await ev(repo)).ok)
  assert.ok(!(await ev(join(root, 'demo', 'a'), { live: [join(root, 'demo', 'a', 'b')] })).ok)
})

test('outside the layout is refused even with proof', async () => {
  assert.ok(!(await ev(join(base, 'elsewhere', 'x'))).ok)
  assert.ok(!(await ev(join(root, 'demo', 'a', 'deeper'))).ok)
})
