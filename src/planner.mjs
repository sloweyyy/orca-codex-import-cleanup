// Plan what to change for one confirmed path. Pure: it only reads its inputs.
import { isWithin, isWithinCi, relParts } from './util.mjs'

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

// root id -> its unarchived descendant threads (through parentThreadId).
export function descendants(rootIds, live) {
  const children = new Map()
  for (const t of live) {
    if (t.parent) children.set(t.parent, [...(children.get(t.parent) || []), t])
  }
  const out = {}
  for (const rid of rootIds) {
    const acc = []
    const stack = [rid]
    while (stack.length) {
      for (const c of children.get(stack.pop()) || []) {
        acc.push(c)
        stack.push(c.id)
      }
    }
    out[rid] = acc
  }
  return out
}

// imports: [{source, thread_id, cwd}]; threads: {id: thread}; live: unarchived threads;
// projects: [{id, name, roots}].
export function planForPath(path, imports, threads, live, projects) {
  const mine = imports.filter((s) => isWithin(s.cwd, path))
  const importedIds = new Set(mine.map((s) => s.thread_id))
  const item = {
    path,
    archive: [],
    already_archived: [],
    skipped_threads: [],
    delete_projects: [],
    skipped_projects: [],
    sources: [...new Set(mine.map((s) => s.source))].sort(byString)
  }
  const candidates = []
  for (const tid of [...importedIds].sort(byString)) {
    const t = threads[tid]
    const icwd = mine.find((s) => s.thread_id === tid).cwd
    if (!t) {
      item.skipped_threads.push({ id: tid, reason: 'import history names it, but Codex has no such thread' })
    } else if (t.cwd !== icwd) {
      item.skipped_threads.push({ id: tid, reason: `thread cwd ${t.cwd} differs from import cwd ${icwd}` })
    } else if (t.archived) {
      item.already_archived.push({ id: tid, name: t.name })
    } else {
      candidates.push(tid)
    }
  }
  const desc = descendants(candidates, live)
  for (const tid of candidates) {
    const outside = desc[tid].filter((d) => !isWithin(d.cwd, path))
    if (outside.length) {
      item.skipped_threads.push({
        id: tid,
        reason: `has descendant chats outside the worktree ${JSON.stringify(outside.map((d) => d.id))}`
      })
      continue
    }
    item.archive.push({ id: tid, name: threads[tid].name, with_descendants: desc[tid].map((d) => d.id) })
  }
  const going = new Set([...item.archive.map((t) => t.id), ...item.archive.flatMap((t) => t.with_descendants)])
  const others = live.filter((t) => isWithinCi(t.cwd, path) && !going.has(t.id))
  for (const t of others) {
    const why = importedIds.has(t.id)
      ? 'imported chat skipped above'
      : "no import provenance (Codex's own chat): left as is"
    item.skipped_threads.push({ id: t.id, name: t.name, cwd: t.cwd, reason: why })
  }
  for (const p of projects) {
    if (!p.roots.some((r) => isWithinCi(r, path))) continue
    const members = live.filter((t) => t.project_id === p.id && !going.has(t.id)).map((t) => t.id)
    if (!(p.roots.length === 1 && p.roots[0] === path)) {
      item.skipped_projects.push({ ...p, reason: 'project has other roots or a root below the path: ownership ambiguous' })
    } else if (others.length) {
      item.skipped_projects.push({ ...p, reason: 'chats without import provenance remain in the worktree' })
    } else if (members.length) {
      item.skipped_projects.push({ ...p, reason: `unarchived chats are assigned to it ${JSON.stringify(members)}` })
    } else {
      item.delete_projects.push(p)
    }
  }
  return item
}

// Worktree paths (<root>/<repo>/<name>) named by import cwds or project roots, and paths outside.
export function candidateRoots(imports, projects, root) {
  const wt = new Set()
  const outside = new Set()
  const all = new Set([...imports.map((s) => s.cwd), ...projects.flatMap((p) => p.roots)])
  for (const p of all) {
    const parts = relParts(p, root)
    if (parts.length >= 2) wt.add(`${root.replace(/\/+$/, '')}/${parts[0]}/${parts[1]}`)
    else outside.add(p)
  }
  return { roots: wt, outside: [...outside].sort(byString) }
}
