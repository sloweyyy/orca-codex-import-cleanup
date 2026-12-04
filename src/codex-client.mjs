// JSON-RPC over stdio to a private `codex app-server` that uses the desktop's CODEX_HOME.
// Only read methods and thread/archive + project/delete are ever called by this plugin.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { HOME, canon } from './util.mjs'

export const CODEX_HOME = join(HOME, '.codex')
export const CLAUDE_PROJECTS = join(HOME, '.claude/projects')
export const IMPORT_PROVIDER = 'claude-code'
export const BUNDLED_CODEX =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
export const ALL_SOURCE_KINDS = [
  'cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview', 'subAgentCompact',
  'subAgentThreadSpawn', 'subAgentOther', 'unknown'
]
export const CALL_TIMEOUT_MS = 120_000
const MAX_PAGES = 10_000
const PLUGIN_VERSION = '0.1.1'

// The ChatGPT.app bundled codex first, then `codex` on PATH (and common install folders).
export function findCodexBinary({ pathEnv = process.env.PATH || '', exists = existsSync } = {}) {
  if (exists(BUNDLED_CODEX)) return BUNDLED_CODEX
  const dirs = [...pathEnv.split(':').filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin', join(HOME, '.local/bin')]
  for (const d of dirs) {
    const p = join(d, 'codex')
    if (exists(p)) return p
  }
  throw new Error(
    'Codex was not found. Install the ChatGPT desktop app in /Applications (it bundles codex), or put `codex` on PATH.'
  )
}

export class CodexClient {
  // send(msg) writes one JSON-RPC message to the server. Feed replies with receive(); call end() on EOF.
  constructor(send) {
    this._send = send
    this.nextId = 1
    this.pending = new Map()
    this.eof = false
    this.child = null
  }

  receive(msg) {
    if (!msg || typeof msg !== 'object') return
    if ('method' in msg && 'id' in msg) {
      // A server-initiated request: refuse it, this client never acts on one.
      try {
        this._send({ id: msg.id, error: { code: -32601, message: 'not supported by cleanup client' } })
      } catch {
        // The server is gone; the EOF path reports it.
      }
      return
    }
    if (!('id' in msg) || !('result' in msg || 'error' in msg)) return // a notification
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if ('error' in msg) {
      const e = msg.error
      p.reject(new Error(`${p.method}: ${(e && e.message) || JSON.stringify(e)}`))
    } else {
      p.resolve(msg.result)
    }
  }

  // The server's stdout ended. Every waiting call fails, and every later call fails at once.
  end() {
    this.eof = true
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error(`codex app-server exited during ${p.method}`))
      this.pending.delete(id)
    }
  }

  call(method, params = null, timeoutMs = CALL_TIMEOUT_MS) {
    if (this.eof) return Promise.reject(new Error(`codex app-server is gone (before ${method})`))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method}: no reply from codex app-server in ${Math.round(timeoutMs / 1000)}s`))
      }, timeoutMs)
      this.pending.set(id, { method, resolve, reject, timer })
      try {
        this._send({ id, method, params })
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`${method}: could not send to codex app-server: ${e.message || e}`))
      }
    })
  }

  async paged(method, params) {
    const out = []
    let cursor = null
    for (let i = 0; i < MAX_PAGES; i++) {
      const r = await this.call(method, { ...params, cursor })
      if (!r || !Array.isArray(r.data)) {
        throw new Error(`${method}: unexpected reply shape ${JSON.stringify(Object.keys(r || {}).sort())}`)
      }
      out.push(...r.data)
      cursor = r.nextCursor
      if (!cursor) return out
    }
    throw new Error(`${method}: pagination did not end`)
  }

  // Claude Code import provenance: one entry per (source session file -> thread).
  async importSessions(claudeProjects = CLAUDE_PROJECTS) {
    const r = await this.call('externalAgentConfig/import/readHistories', null)
    if (!r || !Array.isArray(r.data)) {
      throw new Error(`readHistories: unexpected reply shape ${JSON.stringify(Object.keys(r || {}).sort())}`)
    }
    return filterImports(r.data, claudeProjects)
  }

  async threads(archived) {
    const rows = await this.paged('thread/list', {
      archived, limit: 100, sourceKinds: ALL_SOURCE_KINDS, modelProviders: [], useStateDbOnly: true
    })
    return rows.map((t) => toThread(t, archived))
  }

  async threadsById(ids) {
    const found = {}
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100)
      for (const archived of [false, true]) {
        const rows = await this.paged('thread/list', {
          includedThreadIds: chunk, archived, sourceKinds: ALL_SOURCE_KINDS, modelProviders: [],
          limit: 100, useStateDbOnly: true
        })
        for (const t of rows) found[t.id] = toThread(t, archived)
      }
    }
    return found
  }

  async projects() {
    const rows = await this.paged('project/list', { limit: 100 })
    return rows.map((p) => ({ id: p.id, name: p.name, roots: (p.roots || []).map((r) => canon(r.path)) }))
  }

  async close() {
    const child = this.child
    if (!child) return
    this.child = null
    try {
      child.stdin.end()
    } catch {
      // Already closed.
    }
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
        resolve()
      }, 10_000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  kill() {
    if (this.child) {
      try {
        this.child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
      this.child = null
    }
  }
}

// Only Claude Code imports: provider claude-code, a SESSIONS item, source under
// ~/.claude/projects/ ending .jsonl, and a target thread and cwd.
export function filterImports(histories, claudeProjects = CLAUDE_PROJECTS) {
  const prefix = claudeProjects.replace(/\/+$/, '') + '/'
  const seen = new Set()
  const out = []
  for (const h of histories) {
    if (!h || h.providerId !== IMPORT_PROVIDER) continue
    for (const s of h.successes || []) {
      const { source: src, target: tgt, cwd } = s || {}
      if (s.itemType !== 'SESSIONS' || !(src && tgt && cwd)) continue
      if (!(src.startsWith(prefix) && src.endsWith('.jsonl'))) continue
      const key = src + '\0' + tgt
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ source: src, thread_id: tgt, cwd: canon(cwd), title: s.title ?? null })
    }
  }
  return out
}

function toThread(t, archived) {
  return {
    id: t.id,
    cwd: canon(t.cwd),
    archived,
    parent: t.parentThreadId ?? null,
    project_id: t.projectId ?? null,
    name: t.name || String(t.preview || '').slice(0, 60)
  }
}

// Start a private app-server with CODEX_HOME=<home>/.codex and the experimental API.
export async function startCodex({ bin = findCodexBinary(), codexHome = CODEX_HOME } = {}) {
  const child = spawn(bin, ['app-server'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CODEX_HOME: codexHome }
  })
  child.stdin.on('error', () => {})
  const client = new CodexClient((msg) => {
    if (client.eof || !child.stdin.writable) throw new Error('stdin closed')
    child.stdin.write(JSON.stringify(msg) + '\n')
  })
  client.child = child
  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    client.receive(msg)
  })
  rl.on('close', () => client.end())
  child.on('error', () => client.end())
  try {
    await client.call(
      'initialize',
      {
        clientInfo: { name: 'codex-import-cleanup', title: null, version: PLUGIN_VERSION },
        capabilities: { experimentalApi: true, requestAttestation: false }
      },
      60_000
    )
    client._send({ method: 'initialized' })
  } catch (e) {
    client.kill()
    throw e
  }
  return client
}
