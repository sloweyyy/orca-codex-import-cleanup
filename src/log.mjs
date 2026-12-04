// JSONL log in ~/Library/Logs, rotated to <file>.1 at 5 MB. Logging never throws.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HOME, canon, nowIso } from './util.mjs'

export const LOG_FILE = join(HOME, 'Library/Logs/codex-import-cleanup.jsonl')
export const LOG_MAX_BYTES = 5 * 1024 * 1024

export function createLog(file = LOG_FILE, maxBytes = LOG_MAX_BYTES) {
  function write(entry) {
    try {
      mkdirSync(dirname(file), { recursive: true })
      let size = 0
      try {
        size = statSync(file).size
      } catch {
        size = 0
      }
      if (size > maxBytes) renameSync(file, file + '.1')
      appendFileSync(file, JSON.stringify({ ts: nowIso(), ...entry }) + '\n')
    } catch {
      // Logging must never break a cleanup.
    }
  }

  function entries() {
    const out = []
    for (const f of [file + '.1', file]) {
      let text
      try {
        text = readFileSync(f, 'utf8')
      } catch {
        continue
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          out.push(JSON.parse(line))
        } catch {
          // Skip a broken line.
        }
      }
    }
    return out
  }

  // Paths of Orca removal events this plugin logged: one of the positive proofs.
  function loggedRemovalPaths() {
    const out = new Set()
    for (const d of entries()) {
      if (d.event === 'workspace.removed' && typeof d.path === 'string' && d.host === 'local') {
        out.add(canon(d.path))
      }
    }
    return out
  }

  return { file, write, entries, loggedRemovalPaths }
}
