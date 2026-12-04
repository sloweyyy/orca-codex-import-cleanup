// Orca worker entry. Reacts to workspace removals, retries on a 30-minute timer, and offers
// three palette commands. Every failure is caught and logged; nothing here can block Orca.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { CLAUDE_PROJECTS, CODEX_HOME, startCodex } from './codex-client.mjs'
import { createLog } from './log.mjs'
import { gitWorktrees } from './orca-state.mjs'
import { createQueue, createRegistryStore, handleRemovedEvent, runAndRecord } from './runner.mjs'
import { BACKUP_DIR, DESKTOP_DB, desktopRunning, loadSqlite } from './sidebar.mjs'
import { errText } from './util.mjs'

export const TIMER_MS = 30 * 60 * 1000
export const FIRST_RUN_MS = 2 * 60 * 1000
const TITLE = 'Codex import cleanup'
const STATUS_ID = 'status'

let active = null

// overrides let tests swap Codex, git, SQLite, the log and the timers for fakes.
export function createActivate(overrides = {}) {
  return function activate(orca) {
    const log = overrides.log || createLog()
    const queue = createQueue()
    const clients = new Set()
    const startReal = overrides.startCodex || (() => startCodex())
    const timers = []
    let stopped = false
    let lastTimerError = null
    const host = (method, params) => orca.host.call(method, params)
    const deps = {
      host,
      storage: orca.storage,
      registry: createRegistryStore(orca.storage),
      log,
      gitWorktrees: overrides.gitWorktrees || gitWorktrees,
      sqlite: null,
      sidebarDb: overrides.sidebarDb || DESKTOP_DB,
      backupDir: overrides.backupDir || BACKUP_DIR,
      isRunning: overrides.isRunning || desktopRunning,
      codexHome: overrides.codexHome || CODEX_HOME,
      claudeProjects: overrides.claudeProjects || CLAUDE_PROJECTS,
      now: overrides.now,
      sleep: overrides.sleep,
      startCodex: async () => {
        const c = await startReal()
        clients.add(c)
        const close = c.close.bind(c)
        c.close = async () => {
          clients.delete(c)
          await close()
        }
        return c
      }
    }
    const sqliteReady = (overrides.sqlite !== undefined ? Promise.resolve(overrides.sqlite) : loadSqlite()).then((m) => {
      deps.sqlite = m
    })
    const settings = async () => {
      try {
        return (await orca.settings.get()) || {}
      } catch {
        return {}
      }
    }
    const notify = async (body) => {
      try {
        await host('notifications.show', { title: TITLE, body: body.slice(0, 300) })
      } catch {
        // Notifications are best effort.
      }
    }
    const showStatus = async (res) => {
      try {
        await host('statusBar.update', {
          id: STATUS_ID,
          icon: res.status === 'error' ? 'warning' : 'check',
          tone: res.status === 'error' ? 'danger' : 'neutral',
          tooltip: `${TITLE}: ${new Date().toLocaleString()} ${res.short}`.slice(0, 300)
        })
      } catch {
        // The status bar exists only in the desktop app.
      }
    }
    const runQueued = (fn) =>
      queue(async () => {
        await sqliteReady
        return fn()
      })

    const refreshRegistry = async () => {
      try {
        const ws = await host('workspace.list', {})
        if (ws && Array.isArray(ws.workspaces)) await deps.registry.remember(ws.workspaces)
      } catch (e) {
        log.write({ event: 'registry.error', error: errText(e) })
      }
    }

    const maintain = () =>
      runQueued(async () => {
        if (stopped) return null
        const res = await runAndRecord('maintain', { apply: true }, deps, await settings())
        await showStatus(res)
        const r = res.report
        const changed = r && r.items.some((i) => i.result && (i.result.archived.length || i.result.deleted_projects.length))
        // The timer repeats an unchanged error quietly; it is still logged each time.
        const newError = res.status === 'error' && res.short !== lastTimerError
        lastTimerError = res.status === 'error' ? res.short : null
        if (newError || changed) await notify(res.short)
        return res
      })

    // Seed the registry first, so worktrees made before install are known when they are removed.
    void queue(refreshRegistry)

    orca.events.on('workspace.created', () => refreshRegistry())
    orca.events.on('workspace.removed', (payload) =>
      runQueued(async () => {
        try {
          const res = await handleRemovedEvent(payload, deps, await settings(), {
            waitMs: overrides.removedWaitMs ?? undefined
          })
          if (res && res.report) {
            await showStatus(res)
            const n = res.report.items.some((i) => i.archive.length || i.delete_projects.length)
            if (res.status === 'error' || n) await notify(res.short)
          }
        } catch (e) {
          log.write({ event: 'cleanup.error', path: payload && payload.path, error: errText(e) })
        }
      })
    )

    orca.commands.register('dryRun', () =>
      runQueued(async () => {
        const res = await runAndRecord('stale', { apply: false }, deps, await settings())
        await notify('Dry run: ' + res.short)
        return res.summary
      })
    )
    orca.commands.register('cleanNow', () =>
      runQueued(async () => {
        const res = await runAndRecord('stale', { apply: true }, deps, await settings())
        await showStatus(res)
        const prefix = res.dryRunSetting ? 'Dry-run setting is on, nothing changed: ' : ''
        await notify(prefix + res.short)
        return prefix + res.summary
      })
    )
    orca.commands.register('openLog', () => {
      const recent = log.entries().slice(-20).map((e) => JSON.stringify(e))
      if (existsSync(log.file)) {
        const reveal = overrides.reveal || ((f) => execFile('/usr/bin/open', ['-R', f], () => {}))
        try {
          reveal(log.file)
        } catch {
          // Revealing the file is a convenience.
        }
      }
      return [`Log: ${log.file}`, recent.length ? 'Last entries:' : 'The log is empty.', ...recent].join('\n')
    })

    if (overrides.timers !== false) {
      timers.push(setTimeout(() => void maintain(), overrides.firstRunMs ?? FIRST_RUN_MS))
      timers.push(setInterval(() => void maintain(), overrides.timerMs ?? TIMER_MS))
    }

    active = {
      maintain,
      async stop() {
        stopped = true
        for (const t of timers) clearTimeout(t)
        for (const c of clients) c.kill()
      }
    }
  }
}

export default createActivate()

export async function deactivate() {
  if (active) {
    const a = active
    active = null
    await a.stop()
  }
}
