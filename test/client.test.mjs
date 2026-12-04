// Ported reference cases: the JSON-RPC client (2 cases), plus provenance and paging guards.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CodexClient, filterImports, findCodexBinary } from '../src/codex-client.mjs'

test('a timeout message is clear', async () => {
  const c = new CodexClient(() => {})
  await assert.rejects(c.call('thread/list', {}, 200), /no reply/)
})

test('a server request is refused and EOF is reported to every later call', async () => {
  const sent = []
  const c = new CodexClient((m) => sent.push(m))
  const first = c.call('x', {}, 2000)
  c.receive({ id: 99, method: 'account/chatgptAuthTokens/refresh', params: {} })
  c.end()
  await assert.rejects(first)
  assert.ok(sent.some((m) => m.id === 99 && m.error && m.error.code === -32601))
  await assert.rejects(c.call('y', {}, 2000)) // EOF is visible to later calls too
})

test('only Claude Code session imports from the projects folder count', () => {
  const ok = { itemType: 'SESSIONS', source: '/h/.claude/projects/a/s1.jsonl', target: 't1', cwd: '/w/a' }
  const out = filterImports(
    [
      { providerId: 'claude-code', successes: [ok, ok, { ...ok, target: null }, { ...ok, cwd: null }] },
      { providerId: 'claude-code', successes: [{ ...ok, source: '/h/elsewhere/s2.jsonl', target: 't2' }] },
      { providerId: 'claude-code', successes: [{ ...ok, source: '/h/.claude/projects/a/s3.json', target: 't3' }] },
      { providerId: 'claude-code', successes: [{ ...ok, itemType: 'SKILLS', target: 't4' }] },
      { providerId: 'other', successes: [{ ...ok, target: 't5' }] }
    ],
    '/h/.claude/projects'
  )
  assert.deepEqual(out.map((s) => s.thread_id), ['t1'])
})

test('pagination that never ends is stopped', async () => {
  const c = new CodexClient((m) => {
    if (m.id) queueMicrotask(() => c.receive({ id: m.id, result: { data: [], nextCursor: 'again' } }))
  })
  await assert.rejects(c.paged('thread/list', {}), /pagination did not end/)
})

test('a missing Codex binary fails with a clear message', () => {
  assert.throws(() => findCodexBinary({ pathEnv: '/nowhere', exists: () => false }), /Codex was not found/)
})
