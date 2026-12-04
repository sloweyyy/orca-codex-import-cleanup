// Opt-in desktop sidebar step. Codex desktop keeps its own project list in an undocumented
// settings file (<home>/.codex/.codex-global-state.sqlite) that no API reaches. This step edits
// it only while Codex desktop is closed, inside one write transaction, after a backup that is
// never deleted, and rolls back unless every check passes.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { CODEX_HOME } from './codex-client.mjs'
import { HOME, canon, isWithinCi } from './util.mjs'
import { lexists } from './evidence.mjs'

export const DESKTOP_DB = join(CODEX_HOME, '.codex-global-state.sqlite')
export const DESKTOP_APP = '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
export const BACKUP_DIR = join(HOME, 'Library/Application Support/codex-import-cleanup/backups')
const SUBPROCESS_TIMEOUT_MS = 60_000

// node:sqlite exists from Node 22.5. Orca's plugin worker runs Node 24; detect it anyway.
export async function loadSqlite() {
  try {
    const m = await import('node:sqlite')
    return m && m.DatabaseSync && m.backup ? m : null
  } catch {
    return null
  }
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: SUBPROCESS_TIMEOUT_MS }, (err, stdout) => {
      if (!err) return resolve({ code: 0, stdout })
      resolve({ code: typeof err.code === 'number' ? err.code : -1, stdout: stdout || '' })
    })
  })
}

// Fail closed: any doubt counts as running.
export async function desktopRunning(db = DESKTOP_DB) {
  try {
    const pg = await run('/usr/bin/pgrep', ['-f', `^${DESKTOP_APP}( |$)`])
    if (pg.code !== 1) return true // 0: running; anything else: doubt
    const ls = await run('/usr/sbin/lsof', ['-w', '-t', db])
    if (ls.code !== 0 && ls.code !== 1) return true
    return ls.stdout
      .split(/\s+/)
      .filter((p) => /^\d+$/.test(p))
      .some((p) => Number(p) !== process.pid)
  } catch {
    return true
  }
}

const k = (scope, key) => scope + '\u0000' + key

export function readSettings(con) {
  const out = new Map()
  for (const r of con.prepare('select scope, key, value from settings').all()) {
    out.set(k(r.scope, r.key), { scope: r.scope, key: r.key, value: r.value })
  }
  return out
}

function getValue(rows, scope, key, fallback) {
  const r = rows.get(k(scope, key))
  return r ? JSON.parse(r.value) : fallback
}

// Which desktop entries may go: their single root is a confirmed-removed Orca worktree, a mapping
// to an app-server project exists and that project is gone, and no unarchived chat is inside the
// root or assigned to the entry.
export async function sidebarPlan({ sqlite, db = DESKTOP_DB, codexHome = CODEX_HOME, evidence, serverProjects, live }) {
  const con = new sqlite.DatabaseSync(db, { readOnly: true, timeout: 10_000 })
  let rows
  try {
    rows = readSettings(con)
  } finally {
    con.close()
  }
  const local = getValue(rows, 'global', 'local-projects', {})
  const idmap = getValue(rows, 'global', 'app-server-project-id-by-legacy-project-id-by-host', {})
  const hostMap = idmap[`local:${codexHome}`] || {}
  const assigns = getValue(rows, 'global', 'thread-project-assignments', {})
  const liveIds = new Set(live.map((t) => t.id))
  const serverIds = new Set(serverProjects.map((p) => p.id))
  const remove = []
  const skipped = []
  for (const [lid, entry] of Object.entries(local)) {
    const roots = (entry.rootPaths || []).map((r) => canon(r))
    if (!roots.length || roots.every((r) => isDirSafe(r))) continue
    const skip = (why) => skipped.push({ id: lid, name: entry.name, path: roots[0], reason: why })
    if (roots.length !== 1) {
      skip('several roots')
      continue
    }
    const { ok, missing } = await evidence(roots[0])
    if (!ok) {
      skip(missing.join('; '))
      continue
    }
    if (!(lid in hostMap)) {
      skip('no mapping to an app-server project: cannot prove the project was cleaned')
      continue
    }
    if (serverIds.has(hostMap[lid])) {
      skip('app-server project still exists (cleanup skipped it)')
      continue
    }
    const inside = live.filter((t) => isWithinCi(t.cwd, roots[0])).map((t) => t.id)
    if (inside.length) {
      skip(`unarchived chats in the worktree ${JSON.stringify(inside)}`)
      continue
    }
    const assigned = Object.entries(assigns)
      .filter(([t, a]) => a && a.projectId === lid && liveIds.has(t))
      .map(([t]) => t)
    if (assigned.length) {
      skip(`unarchived chats assigned to it ${JSON.stringify(assigned)}`)
      continue
    }
    remove.push({ id: lid, name: entry.name, path: roots[0] })
  }
  return { remove, skipped }
}

function isDirSafe(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

const HANDLED_GLOBAL = new Set([
  'local-projects', 'project-order', 'app-server-project-id-by-legacy-project-id-by-host',
  'thread-project-assignments', 'pinned-project-ids', 'project-appearances'
])
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// New value of a known setting with these ids removed; 'DELETE' to drop the row; null if unknown.
export function editKnown(scope, key, val, ids) {
  if (key.startsWith('sidebar-project-expanded-v1-codex:')) {
    return ids.has(key.slice(key.indexOf(':') + 1)) ? 'DELETE' : null
  }
  if (key === 'unified-sidebar-project-order-v1') {
    const v = JSON.parse(val)
    if (!Array.isArray(v)) return null
    return JSON.stringify(v.filter((x) => !(typeof x === 'string' && ids.has(x.split(':').pop()))))
  }
  if (scope !== 'global' || !HANDLED_GLOBAL.has(key)) return null
  const v = JSON.parse(val)
  if ((key === 'local-projects' || key === 'project-appearances') && isObj(v)) {
    return JSON.stringify(Object.fromEntries(Object.entries(v).filter(([i]) => !ids.has(i))))
  }
  if ((key === 'project-order' || key === 'pinned-project-ids') && Array.isArray(v)) {
    return JSON.stringify(v.filter((x) => !ids.has(x)))
  }
  if (key === 'app-server-project-id-by-legacy-project-id-by-host' && isObj(v)) {
    return JSON.stringify(
      Object.fromEntries(
        Object.entries(v).map(([h, m]) => [h, isObj(m) ? Object.fromEntries(Object.entries(m).filter(([i]) => !ids.has(i))) : m])
      )
    )
  }
  if (key === 'thread-project-assignments' && isObj(v)) {
    return JSON.stringify(Object.fromEntries(Object.entries(v).filter(([, a]) => !(isObj(a) && ids.has(a.projectId)))))
  }
  return null
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function quickCheck(con) {
  const row = con.prepare('pragma quick_check').get()
  return row ? Object.values(row)[0] : 'no result'
}

// targets: [{id, path}]. An unknown setting that names an id or its path skips that id only.
export async function sidebarApply(targets, { sqlite, db = DESKTOP_DB, backupDir = BACKUP_DIR, isRunning = desktopRunning } = {}) {
  if (!targets.length) return { status: 'nothing to do' }
  if (await isRunning(db)) return { status: 'deferred: Codex desktop is running' }
  const con = new sqlite.DatabaseSync(db, { timeout: 10_000 })
  let open = false
  let backup
  let changes
  let deletes
  let ids
  let skipped
  try {
    con.exec('BEGIN IMMEDIATE')
    open = true
    if (await isRunning(db)) {
      con.exec('ROLLBACK')
      open = false
      return { status: 'deferred: Codex desktop started' }
    }
    const rows = readSettings(con)
    skipped = {}
    for (const t of targets) {
      if (lexists(t.path)) {
        skipped[t.id] = 'folder exists again'
        continue
      }
      for (const { scope, key, value } of rows.values()) {
        if ((key.includes(t.id) || value.includes(t.id)) && editKnown(scope, key, value, new Set([t.id])) === null) {
          skipped[t.id] = `referenced by setting ${scope.split(':')[0]}/${key}`
          break
        }
        if (value.includes(t.path) && !(scope === 'global' && key === 'local-projects')) {
          skipped[t.id] = `path referenced by setting ${scope.split(':')[0]}/${key}`
          break
        }
      }
    }
    ids = new Set(targets.map((t) => t.id).filter((i) => !(i in skipped)))
    if (!ids.size) {
      con.exec('ROLLBACK')
      open = false
      return { status: 'nothing applied', skipped }
    }
    changes = []
    deletes = []
    for (const { scope, key, value } of rows.values()) {
      if (![...ids].some((i) => key.includes(i) || value.includes(i))) continue
      const next = editKnown(scope, key, value, ids)
      if (next === 'DELETE') deletes.push({ scope, key })
      else if (next !== null && next !== value) changes.push({ scope, key, value: next })
    }
    mkdirSync(backupDir, { recursive: true })
    backup = join(backupDir, `codex-global-state-${stamp()}.sqlite`)
    for (let n = 2; existsSync(backup); n++) backup = join(backupDir, `codex-global-state-${stamp()}-${n}.sqlite`)
    // Backup through a separate read connection: SQLite refuses a backup from the connection
    // that holds the write lock. Our RESERVED lock still lets readers see the committed,
    // pre-edit state, and blocks any other writer until we finish.
    const src = new sqlite.DatabaseSync(db, { readOnly: true, timeout: 10_000 })
    let bok
    try {
      await sqlite.backup(src, backup)
      const bcon = new sqlite.DatabaseSync(backup, { readOnly: true })
      try {
        bok = quickCheck(bcon)
      } finally {
        bcon.close()
      }
    } finally {
      src.close()
    }
    if (bok !== 'ok') {
      con.exec('ROLLBACK')
      open = false
      return { status: `check failed: backup quick_check=${bok}` }
    }
    const upd = con.prepare('update settings set value=? where scope=? and key=?')
    for (const c of changes) upd.run(c.value, c.scope, c.key)
    const del = con.prepare('delete from settings where scope=? and key=?')
    for (const d of deletes) del.run(d.scope, d.key)
    const after = readSettings(con)
    const left = [...ids].filter((i) => [...after.values()].some((r) => r.key.includes(i) || r.value.includes(i)))
    const qc = quickCheck(con)
    if (left.length || qc !== 'ok' || (await isRunning(db))) {
      con.exec('ROLLBACK')
      open = false
      return { status: `check failed, rolled back: left=${JSON.stringify(left)} quick_check=${qc}`, backup }
    }
    con.exec('COMMIT')
    open = false
  } catch (e) {
    if (open) {
      try {
        con.exec('ROLLBACK')
      } catch {
        // Nothing to roll back.
      }
    }
    throw e
  } finally {
    con.close()
  }
  return {
    status: 'applied',
    applied: [...ids].sort(),
    skipped,
    backup,
    updated_settings: changes.map((c) => `${c.scope.split(':')[0]}/${c.key}`),
    deleted_settings: deletes.length
  }
}
