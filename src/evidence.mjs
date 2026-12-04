// Removal evidence: a path must pass every check before anything changes for it.
import { lstatSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { gitWorktrees as realGitWorktrees } from './orca-state.mjs'
import { canon, errText, isWithinCi, relParts, sameCi } from './util.mjs'

export const NO_RECORD = 'no Orca record that this path was an Orca worktree'
export const STILL_LISTED = 'Orca still lists this worktree'
export const GIT_STILL_LISTS = 'git still lists this worktree'
export const DIR_EXISTS = 'directory still exists'

export function lexists(p) {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

function isDir(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

// { ok, evidence, missing } for "path is an Orca worktree that is gone".
export async function removalEvidence(path, orca, { eventProof = false, gitWorktrees = realGitWorktrees } = {}) {
  const ev = []
  const missing = []
  const root = orca.workspacesRoot
  const rel = relParts(path, root)
  const repo = rel.length === 2 ? orca.repoByName.get(rel[0]) : undefined
  if (repo) ev.push(`layout ${root}/<repo>/<worktree>; repo '${rel[0]}' registered in Orca (${repo})`)
  else missing.push('path is not <Orca workspaces root>/<registered repo>/<worktree>')
  if (!orca.complete) missing.push("Orca's workspace or project list is truncated")
  if (orca.worktrees.has(path) || [...orca.worktrees].some((w) => sameCi(w, path))) missing.push(STILL_LISTED)
  else ev.push("not in Orca's workspace list")
  if ([...orca.repos.keys()].some((r) => isWithinCi(r, path))) missing.push('path is a repo root or contains one')
  if ([...orca.worktrees].some((w) => isWithinCi(w, path) && !sameCi(w, path))) {
    missing.push('path contains a live Orca worktree')
  }
  if (repo) {
    try {
      if ((await gitWorktrees(repo)).has(path)) missing.push(GIT_STILL_LISTS)
      else ev.push('not in `git worktree list` of the repo')
    } catch (e) {
      missing.push(`git check failed: ${errText(e)}`)
    }
  }
  if (lexists(path)) missing.push(DIR_EXISTS)
  else if (isDir(dirname(path))) ev.push('directory is gone; its parent folder is on disk (volume available)')
  else missing.push('parent folder is missing too (volume or host may be unavailable)')
  const proofs = []
  if (eventProof) proofs.push('Orca workspace.removed event')
  if (orca.loggedRemovals.has(path)) proofs.push('plugin log of an Orca removal event')
  if (orca.registry.has(path)) proofs.push("seen earlier in Orca's workspace list")
  if (proofs.length) ev.push('Orca made it: ' + proofs.join(', '))
  else missing.push(NO_RECORD)
  return { ok: missing.length === 0, evidence: ev, missing }
}

// Cheap re-check right before a change: the folder is still gone and a complete Orca list
// still does not name it.
export async function stillRemoved(path, host) {
  if (lexists(path)) return false
  try {
    const ws = await host('workspace.list', {})
    if (!ws || !Array.isArray(ws.workspaces) || ws.truncated) return false
    return !ws.workspaces.some((w) => typeof w.path === 'string' && sameCi(canon(w.path), path))
  } catch {
    return false
  }
}

