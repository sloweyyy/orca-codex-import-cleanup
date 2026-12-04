// What Orca knows now (host API workspace.list and project.list), plus the plugin's own records.
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { canon, isWithin } from './util.mjs'

export const SUBPROCESS_TIMEOUT_MS = 60_000

// The registry is a plain JSON object kept in plugin storage:
//   { "<canonical path>": { "host": "local" | "ssh:..." | null, "kind": "worktree" | "folder", "ids": [..] } }
// Every workspace.list row is recorded. Only local worktree rows under the workspaces root count as proof.

export function rememberRows(registry, rows) {
  let changed = false
  for (const w of rows) {
    if (!w || typeof w.path !== 'string') continue
    const p = canon(w.path)
    const host = w.hostId ?? null
    const prev = registry[p]
    const ids = new Set(prev ? prev.ids : [])
    if (typeof w.id === 'string') ids.add(w.id)
    const next = { host, kind: w.kind, ids: [...ids].sort() }
    if (!prev || prev.host !== next.host || prev.kind !== next.kind || prev.ids.length !== next.ids.length) {
      registry[p] = next
      changed = true
    }
  }
  return changed
}

// Find what the registry knows about a workspace by any of its ids, else by path.
export function registryLookup(registry, { ids = [], path } = {}) {
  const wanted = ids.filter((x) => typeof x === 'string' && x)
  for (const [p, e] of Object.entries(registry)) {
    if (e.ids && e.ids.some((i) => wanted.includes(i))) return { path: p, ...e }
  }
  if (path) {
    const p = canon(path)
    if (registry[p]) return { path: p, ...registry[p] }
  }
  return null
}

export function seenLocalWorktrees(registry, workspacesRoot) {
  const out = new Set()
  for (const [p, e] of Object.entries(registry)) {
    if (e.host === 'local' && e.kind === 'worktree' && isWithin(p, workspacesRoot) && p !== workspacesRoot) out.add(p)
  }
  return out
}

// host(method, params) -> result. Throws when Orca does not answer as expected.
export async function readOrcaState({ host, registry = {}, loggedRemovals = new Set(), workspacesRoot }) {
  const ws = await host('workspace.list', {})
  if (!ws || !Array.isArray(ws.workspaces)) throw new Error('Orca workspace.list: no workspaces list in reply')
  const pr = await host('project.list', {})
  if (!pr || !Array.isArray(pr.projects)) throw new Error('Orca project.list: no projects list in reply')
  const root = canon(workspacesRoot)
  // Every host's rows count for "still listed" and "contains a live worktree": a wider match is safer.
  const worktrees = new Set(ws.workspaces.map((w) => canon(w.path)))
  const repos = new Map(pr.projects.map((p) => [canon(p.path), p]))
  // Only local Git projects define the <root>/<repo>/<name> layout; an ambiguous folder name is dropped.
  const names = new Map()
  for (const p of pr.projects) {
    if (p.hostId !== 'local' || p.kind !== 'git') continue
    const c = canon(p.path)
    const n = basename(c)
    names.set(n, [...(names.get(n) || []), c])
  }
  const repoByName = new Map([...names].filter(([, ps]) => ps.length === 1).map(([n, ps]) => [n, ps[0]]))
  return {
    complete: !ws.truncated && !pr.truncated,
    workspacesRoot: root,
    rows: ws.workspaces,
    worktrees,
    repos,
    repoByName,
    registry: seenLocalWorktrees(registry, root),
    loggedRemovals
  }
}

// Paths that `git worktree list` of a repo still names.
export function gitWorktrees(repo) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', repo, 'worktree', 'list', '--porcelain'],
      { timeout: SUBPROCESS_TIMEOUT_MS, env: { ...process.env, PATH: withSystemPath(process.env.PATH) } },
      (err, stdout) => {
        if (err) return reject(new Error(`git worktree list failed in ${repo}`))
        resolve(
          new Set(
            stdout
              .split('\n')
              .filter((l) => l.startsWith('worktree '))
              .map((l) => canon(l.slice(9)))
          )
        )
      }
    )
  })
}

export function withSystemPath(p) {
  const parts = (p || '').split(':').filter(Boolean)
  for (const d of ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin']) {
    if (!parts.includes(d)) parts.push(d)
  }
  return parts.join(':')
}
