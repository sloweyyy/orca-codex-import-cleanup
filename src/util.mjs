// Path helpers shared by every module.
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, normalize, resolve } from 'node:path'

export const HOME = homedir()

export function expandHome(p) {
  if (p === '~') return HOME
  if (typeof p === 'string' && p.startsWith('~/')) return join(HOME, p.slice(2))
  return p
}

// Canonical absolute path. Symlinks are resolved in the deepest folder that still exists,
// so a removed folder keeps the same string it had while it existed (/tmp -> /private/tmp).
export function canon(path) {
  let p = resolve(expandHome(String(path)))
  const tail = []
  while (!existsSync(p) && dirname(p) !== p) {
    tail.push(basename(p))
    p = dirname(p)
  }
  let base
  try {
    base = realpathSync(p)
  } catch {
    base = p
  }
  for (const name of tail.reverse()) base = join(base, name)
  return normalize(base)
}

// True when child is parent or inside it. Not a plain string prefix: /a/wt-bar is not in /a/wt.
export function isWithin(child, parent) {
  return child === parent || child.startsWith(parent.replace(/\/+$/, '') + '/')
}

// Case-insensitive variant (APFS default). Used only where a wider match is the safer answer.
export function isWithinCi(child, parent) {
  return isWithin(child.toLowerCase(), parent.toLowerCase())
}

export function sameCi(a, b) {
  return a.toLowerCase() === b.toLowerCase()
}

// Parts of `path` below `root`, or [] when path is not strictly inside root.
export function relParts(path, root) {
  if (!isWithin(path, root) || path === root) return []
  return path.slice(root.replace(/\/+$/, '').length + 1).split('/').filter(Boolean)
}

export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function errText(e) {
  return e && e.message ? e.message : String(e)
}
