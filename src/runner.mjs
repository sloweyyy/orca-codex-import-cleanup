// Runs: one removed worktree (from the Orca event), every stale worktree (palette), or the
// timer's maintain pass (pending retries + late-import scan + optional sidebar step).
import { applyItem } from './applier.mjs'
import { CODEX_HOME } from './codex-client.mjs'
import { DIR_EXISTS, NO_RECORD, STILL_LISTED, removalEvidence, stillRemoved } from './evidence.mjs'
import { readOrcaState, registryLookup, rememberRows, seenLocalWorktrees } from './orca-state.mjs'
import { candidateRoots, planForPath } from './planner.mjs'
import { sidebarApply, sidebarPlan } from './sidebar.mjs'
import { canon, errText, expandHome, isWithin, nowIso } from './util.mjs'

export const PENDING_MAX_AGE_MS = 7 * 86400 * 1000
export const REMOVED_WAIT_MS = 30_000
export const DEFAULT_WORKSPACES_ROOT = '~/orca/workspaces'
const OUTSIDE_ROOT = 'outside the Orca workspaces root: not an Orca worktree'

// One run at a time inside the worker.
export function createQueue() {
  let tail = Promise.resolve()
  return (fn) => {
    const p = tail.then(fn, fn)
    tail = p.catch(() => {})
    return p
  }
}

// The registry of workspaces seen in Orca, kept in plugin storage. Writes are serialized and
// always merge into the stored copy, so the event handler and a run never drop each other's rows.
export function createRegistryStore(storage) {
  const q = createQueue()
  const read = async () => {
    const v = await storage.get('registry')
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  }
  return {
    read,
    remember: (rows) =>
      q(async () => {
        const reg = await read()
        if (rememberRows(reg, rows)) await storage.set('registry', reg)
        return reg
      })
  }
}

export function normalizeSettings(s = {}) {
  const root = typeof s.workspacesRoot === 'string' && s.workspacesRoot.trim() ? s.workspacesRoot.trim() : DEFAULT_WORKSPACES_ROOT
  return { workspacesRoot: root, editCodexSidebar: s.editCodexSidebar === true, dryRun: s.dryRun === true }
}

// ---------------------------------------------------------------- pending list (plugin storage)

async function readPending(storage) {
  const v = await storage.get('pending')
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

async function pendingAdd(storage, path, eventProof, now) {
  const pend = await readPending(storage)
  const e = pend[path] || { first_seen: new Date(now).toISOString(), event_proof: false, attempts: 0 }
  e.event_proof = e.event_proof || !!eventProof
  e.attempts += 1
  pend[path] = e
  await storage.set('pending', pend)
}

async function pendingResult(storage, path, result) {
  const pend = await readPending(storage)
  if (!(path in pend)) return
  if (result === 'done') delete pend[path]
  else pend[path].last_reason = result
  await storage.set('pending', pend)
}

// ---------------------------------------------------------------- one run

// deps: { host, storage, log, startCodex, gitWorktrees, sqlite, sidebarDb, backupDir, isRunning,
//         codexHome, claudeProjects, now, sleep }
export async function run(mode, { apply = false, path = null, eventProof = false, waitMs = 0 } = {}, deps, settings) {
  const now = deps.now || Date.now
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
  const codexHome = deps.codexHome || CODEX_HOME
  const root = canon(expandHome(settings.workspacesRoot))
  const report = { mode, apply, codex_home: codexHome, workspaces_root: root, items: [], skipped_paths: [] }
  const loggedRemovals = deps.log.loggedRemovalPaths()
  const loadOrca = async () => {
    const o = await readOrcaState({ host: deps.host, registry: {}, loggedRemovals, workspacesRoot: root })
    o.registry = seenLocalWorktrees(await deps.registry.remember(o.rows), root)
    return o
  }
  let orca = await loadOrca()
  const evidence = (p, proof = false) => removalEvidence(p, orca, { eventProof: proof, gitWorktrees: deps.gitWorktrees })
  const targets = []
  if (mode === 'removed') {
    const target = canon(path)
    if (apply) await pendingAdd(deps.storage, target, eventProof, now())
    const deadline = now() + waitMs
    let r
    for (;;) {
      r = await evidence(target, eventProof)
      if (r.ok || now() >= deadline) break
      await sleep(2000)
      orca = await loadOrca()
    }
    targets.push({ path: target, ...r })
  } else if (mode === 'maintain') {
    const pend = await readPending(deps.storage)
    for (const p of Object.keys(pend).sort()) targets.push({ path: p, ...(await evidence(p, !!pend[p].event_proof)) })
  }
  const codex = await deps.startCodex()
  try {
    const imports = await codex.importSessions(deps.claudeProjects)
    let projects = await codex.projects()
    let live = await codex.threads(false)
    if (mode === 'stale' || mode === 'maintain') {
      // maintain also scans: the desktop may import a chat after the worktree was cleaned up.
      const { roots, outside } = candidateRoots(imports, projects, root)
      if (mode === 'stale') for (const p of outside) report.skipped_paths.push({ path: p, reason: OUTSIDE_ROOT })
      const done = new Set(targets.map((t) => t.path))
      for (const p of [...roots].filter((x) => !done.has(x)).sort()) {
        const r = await evidence(p)
        if (r.missing.includes(STILL_LISTED)) {
          ;(report.live_worktrees ||= []).push(p)
          continue
        }
        if (mode === 'maintain' && !r.ok) continue // the scan acts only on confirmed paths
        targets.push({ path: p, ...r })
      }
    }
    const ids = [...new Set(imports.filter((s) => targets.some((t) => isWithin(s.cwd, t.path))).map((s) => s.thread_id))].sort()
    const threads = await codex.threadsById(ids)
    const recheck = (p) => stillRemoved(p, deps.host)
    for (const t of targets) {
      const p = t.path
      if (!t.ok) {
        report.skipped_paths.push({ path: p, reason: 'not confirmed removed', evidence: t.evidence, missing: t.missing })
        if (apply && (mode === 'removed' || mode === 'maintain')) {
          const pend = await readPending(deps.storage)
          const stale = t.missing.includes(DIR_EXISTS) || t.missing.includes(STILL_LISTED)
          const first = pend[p] ? Date.parse(pend[p].first_seen) : now()
          const age = now() - (Number.isFinite(first) ? first : now())
          await pendingResult(deps.storage, p, stale || age > PENDING_MAX_AGE_MS ? 'done' : t.missing.join('; '))
        }
        continue
      }
      const item = planForPath(p, imports, threads, live, projects)
      item.evidence = t.evidence
      if (apply && (item.archive.length || item.delete_projects.length)) {
        item.result = await applyItem(item, codex, recheck)
        live = await codex.threads(false)
        projects = await codex.projects()
      }
      if (apply && (mode === 'removed' || mode === 'maintain') && p in (await readPending(deps.storage))) {
        await pendingResult(deps.storage, p, item.result && item.result.errors.length ? 'errors' : 'done')
      }
      report.items.push(item)
    }
    if (apply) {
      // Record chat and project changes before the sidebar step can fail.
      deps.log.write(logEntry(report))
      report._logged = true
    }
    if (settings.editCodexSidebar) {
      try {
        report.sidebar = await runSidebar(apply, deps, { orcaEvidence: (p) => evidence(p), projects, live, codexHome })
      } catch (e) {
        report.sidebar = { remove: [], skipped: [], result: { status: `error: ${errText(e)}` } }
      }
    }
  } finally {
    await codex.close()
  }
  return report
}

async function runSidebar(apply, deps, { orcaEvidence, projects, live, codexHome }) {
  if (!deps.sqlite) {
    return { remove: [], skipped: [], result: { status: 'unavailable: this Node has no node:sqlite' } }
  }
  const plan = await sidebarPlan({
    sqlite: deps.sqlite, db: deps.sidebarDb, codexHome, evidence: orcaEvidence, serverProjects: projects, live
  })
  if (apply) {
    plan.result = await sidebarApply(plan.remove, {
      sqlite: deps.sqlite, db: deps.sidebarDb, backupDir: deps.backupDir, isRunning: deps.isRunning
    })
  }
  return plan
}

// ---------------------------------------------------------------- reports

export function logEntry(rep) {
  return {
    mode: rep.mode,
    apply: rep.apply,
    items: rep.items
      .filter((i) => i.archive.length || i.delete_projects.length || i.result)
      .map((i) => ({
        path: i.path,
        archive: i.archive.map((t) => t.id),
        delete_projects: i.delete_projects.map((p) => p.id),
        result: i.result ?? null
      })),
    skipped_paths: rep.skipped_paths
      .filter((s) => s.reason !== OUTSIDE_ROOT)
      .map((s) => ({ path: s.path, missing: s.missing || [s.reason] }))
  }
}

// Removed worktrees that only miss Orca's record: removed before the plugin was installed.
export function noRecordCount(rep) {
  return rep.skipped_paths.filter(
    (s) => s.missing && s.missing.includes(NO_RECORD) && !s.missing.includes(DIR_EXISTS) && !s.missing.includes(STILL_LISTED)
  ).length
}

export function counts(rep) {
  const n = { archive: 0, deleteProjects: 0, archived: 0, deletedProjects: 0, errors: 0, worktrees: 0 }
  for (const i of rep.items) {
    n.archive += i.archive.length
    n.deleteProjects += i.delete_projects.length
    if (i.archive.length || i.delete_projects.length) n.worktrees += 1
    if (i.result) {
      n.archived += i.result.archived.length
      n.deletedProjects += i.result.deleted_projects.length
      n.errors += i.result.errors.length
    }
  }
  return n
}

export function shortSummary(rep) {
  const n = counts(rep)
  const parts = []
  if (rep.apply) parts.push(`archived ${n.archived} chats, deleted ${n.deletedProjects} projects`)
  else parts.push(`would archive ${n.archive} chats and delete ${n.deleteProjects} projects in ${n.worktrees} worktrees`)
  if (n.errors) parts.push(`${n.errors} errors (see log)`)
  const nr = noRecordCount(rep)
  if (nr) parts.push(`${nr} removed worktrees skipped: no Orca record`)
  const sb = rep.sidebar
  if (sb) parts.push(`sidebar: ${sb.remove.length} entries` + (sb.result ? ` (${sb.result.status})` : ''))
  return parts.join('; ')
}

export function summarize(rep) {
  const lines = [`mode=${rep.mode} apply=${rep.apply} codex_home=${rep.codex_home}`]
  for (const it of rep.items) {
    lines.push(`\n## ${it.path}`)
    lines.push('evidence: ' + it.evidence.join('; '))
    for (const t of it.archive) {
      const extra = t.with_descendants && t.with_descendants.length ? ` (+ descendants ${JSON.stringify(t.with_descendants)})` : ''
      lines.push(`  ${rep.apply ? 'archived' : 'archive'} chat ${t.id}  ${t.name}${extra}`)
    }
    for (const t of it.already_archived) lines.push(`  already archived ${t.id}  ${t.name}`)
    for (const p of it.delete_projects) lines.push(`  ${rep.apply ? 'deleted' : 'delete'} project ${p.id}  ${p.name}`)
    for (const t of it.skipped_threads) lines.push(`  SKIP chat ${t.id}: ${t.reason}`)
    for (const p of it.skipped_projects) lines.push(`  SKIP project ${p.id} ${p.name}: ${p.reason}`)
    if (it.result && it.result.errors.length) lines.push('  ERRORS: ' + it.result.errors.join('; '))
  }
  const sb = rep.sidebar
  if (sb) {
    lines.push(`\ndesktop sidebar entries to remove: ${sb.remove.length}` + (sb.result ? ` -> ${sb.result.status}` : ''))
    for (const x of sb.remove) lines.push(`  ${x.id}  ${x.name}`)
    for (const x of sb.skipped) lines.push(`  SKIP sidebar ${x.id} ${x.name}: ${x.reason}`)
  }
  if (rep.live_worktrees) lines.push('\nlive Orca worktrees, not touched: ' + rep.live_worktrees.join(', '))
  const nr = noRecordCount(rep)
  if (nr) lines.push(`\n${nr} removed worktrees skipped: no Orca record (removed before the plugin was installed)`)
  for (const s of rep.skipped_paths) {
    lines.push(`\nSKIP path ${s.path}: ${s.reason}` + (s.missing ? ` (missing: ${s.missing.join('; ')})` : ''))
  }
  return lines.join('\n')
}

export function status(rep) {
  if (rep.items.some((i) => i.result && i.result.errors.length)) return 'error'
  const st = (rep.sidebar && rep.sidebar.result && rep.sidebar.result.status) || ''
  if (st.startsWith('error') || st.startsWith('check failed')) return 'error'
  if (rep.mode === 'removed' && rep.skipped_paths.length) return 'not confirmed'
  return 'ok'
}

// Run, log, and never throw. The dryRun setting turns every run into a plan.
export async function runAndRecord(mode, opts, deps, rawSettings) {
  const settings = normalizeSettings(rawSettings)
  const apply = !!opts.apply && !settings.dryRun
  try {
    const rep = await run(mode, { ...opts, apply }, deps, settings)
    if (apply) {
      const sb = rep.sidebar && rep.sidebar.result
      if (sb) {
        const last = await deps.storage.get('lastSidebarStatus')
        if (!last || last.status !== sb.status) {
          deps.log.write({ mode, sidebar: sb, sidebar_remove: rep.sidebar.remove.map((x) => x.id) })
          await deps.storage.set('lastSidebarStatus', { status: sb.status, ts: nowIso() })
        }
      }
      if (!rep._logged) deps.log.write(logEntry(rep))
    } else if (counts(rep).archive || counts(rep).deleteProjects || (rep.sidebar && rep.sidebar.remove.length)) {
      deps.log.write({ ...logEntry(rep), plan_only: true })
    }
    return { report: rep, status: status(rep), summary: summarize(rep), short: shortSummary(rep), dryRunSetting: settings.dryRun }
  } catch (e) {
    deps.log.write({ mode, path: opts.path || null, error: errText(e) })
    return { error: errText(e), status: 'error', summary: `error: ${errText(e)}`, short: `error: ${errText(e)}` }
  }
}

// ---------------------------------------------------------------- the Orca removal event

// Accept a removal event only for a local worktree the registry knows. The payload names no host.
export async function handleRemovedEvent(payload, deps, rawSettings, { waitMs = REMOVED_WAIT_MS } = {}) {
  if (!payload || payload.kind !== 'worktree' || typeof payload.path !== 'string' || !payload.path.startsWith('/')) {
    return { ignored: 'not a worktree removal with an absolute path' }
  }
  const target = canon(payload.path)
  const registry = await deps.registry.read()
  const ids = [payload.workspaceListId, payload.workspaceId].filter((x) => typeof x === 'string' && x)
  const byId = registryLookup(registry, { ids })
  const entry = byId || registryLookup(registry, { path: target })
  const base = { event: 'workspace.removed.ignored', path: target, workspaceId: payload.workspaceId ?? null }
  if (!entry) {
    deps.log.write({ ...base, reason: 'host unknown: the plugin never saw this workspace in Orca' })
    return { ignored: 'host unknown' }
  }
  if (entry.host !== 'local') {
    deps.log.write({ ...base, reason: `not a local workspace (host ${entry.host})` })
    return { ignored: 'not local' }
  }
  const idPath = typeof payload.workspaceId === 'string' && payload.workspaceId.includes('::')
    ? canon(payload.workspaceId.split('::').slice(1).join('::'))
    : null
  if ((idPath && idPath !== target) || entry.path !== target) {
    deps.log.write({ ...base, reason: 'workspace id does not name this path' })
    return { ignored: 'id/path mismatch' }
  }
  deps.log.write({ event: 'workspace.removed', path: target, host: 'local', workspaceId: payload.workspaceId ?? null })
  const eventProof = !!byId || idPath === target
  return runAndRecord('removed', { apply: true, path: target, eventProof, waitMs }, deps, rawSettings)
}
