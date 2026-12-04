// Shared fakes for the tests: a fake Codex app-server client, temp folders and temp git repos.
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canon } from '../src/util.mjs'

export const W = '/Users/x/orca/workspaces/repo/wt'

export const imp = (tid, cwd) => ({ source: `/s/${tid}.jsonl`, thread_id: tid, cwd, title: null })

export const thr = (tid, cwd, { archived = false, parent = null, projectId = null } = {}) => ({
  id: tid, cwd, archived, parent, project_id: projectId, name: tid
})

export const byId = (list) => Object.fromEntries(list.map((t) => [t.id, t]))

export const ALWAYS = async () => true

export class FakeCodex {
  constructor({ live = [], imports = [], projects = [], failArchive = [] } = {}) {
    this.live = live.map((t) => ({ ...t }))
    this.imports = imports
    this.projectList = projects.map((p) => ({ ...p }))
    this.failArchive = new Set(failArchive)
    this.calls = []
    this.closed = false
  }

  async importSessions() {
    return this.imports
  }

  async projects() {
    return this.projectList.map((p) => ({ ...p }))
  }

  async threads(archived) {
    return this.live.filter((t) => !!t.archived === !!archived).map((t) => ({ ...t }))
  }

  async threadsById(ids) {
    return byId(this.live.filter((t) => ids.includes(t.id)).map((t) => ({ ...t })))
  }

  async call(method, params) {
    this.calls.push([method, params])
    if (method === 'thread/archive') {
      if (this.failArchive.has(params.threadId)) throw new Error('boom')
      for (const t of this.live) if (t.id === params.threadId) t.archived = true
    }
    if (method === 'project/delete') this.projectList = this.projectList.filter((p) => p.id !== params.projectId)
    return {}
  }

  writeCalls() {
    return this.calls.filter(([m]) => m !== 'thread/list' && m !== 'project/list')
  }

  async close() {
    this.closed = true
  }

  kill() {}
}

export function tempDir(prefix = 'cic-') {
  return canon(mkdtempSync(join(tmpdir(), prefix)))
}

export function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' })
}

export function initRepo(repo) {
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'i')
}
