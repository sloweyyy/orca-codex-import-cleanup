// Renders assets/src/*.html to the PNGs the manifest uses, with headless Chrome.
// Prints each image's pixel size and bytes, and exits 1 if a limit Orca sets is broken.
// Usage: node scripts/render-assets.mjs   (CHROME=<path> to use another Chrome binary)
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const KB = 1024

// Limits from Orca's manifest reference.
const ICON = { square: true, minW: 128, minH: 128, maxBytes: 256 * KB }
const COVER = { minW: 800, minH: 500, maxBytes: 1024 * KB }
const SHOT = { minW: 1280, minH: 800, maxW: 2560, maxH: 1600, maxBytes: 1536 * KB }
const MAX_TOTAL = 8 * KB * KB

const JOBS = [
  { src: 'icon.html', out: 'icon.png', w: 512, h: 512, limits: ICON, transparent: true },
  { src: 'cover.html', out: 'cover.png', w: 1600, h: 1000, limits: COVER },
  { src: '01-before-after.html', out: 'screenshots/01-before-after.png', w: 1600, h: 1000, limits: SHOT },
  { src: '02-how-it-works.html', out: 'screenshots/02-how-it-works.png', w: 1600, h: 1000, limits: SHOT },
  { src: '03-safety.html', out: 'screenshots/03-safety.png', w: 1600, h: 1000, limits: SHOT }
]

function pngSize(file) {
  const b = readFileSync(file)
  if (b.length < 24 || b.toString('latin1', 1, 4) !== 'PNG') throw new Error(`${file} is not a PNG`)
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), bytes: b.length }
}

function check(job, s) {
  const l = job.limits
  const bad = []
  if (s.width !== job.w || s.height !== job.h) bad.push(`expected ${job.w}x${job.h}`)
  if (l.square && s.width !== s.height) bad.push('not square')
  if (s.width < l.minW || s.height < l.minH) bad.push(`smaller than ${l.minW}x${l.minH}`)
  if (l.maxW && (s.width > l.maxW || s.height > l.maxH)) bad.push(`larger than ${l.maxW}x${l.maxH}`)
  if (s.bytes > l.maxBytes) bad.push(`over ${l.maxBytes / KB} KB`)
  return bad
}

if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}. Set CHROME to its path.`)
  process.exit(1)
}

// A throwaway profile, so the user's own Chrome profile is never touched.
const profile = mkdtempSync(join(tmpdir(), 'render-assets-'))
let failed = false
let total = 0
try {
  for (const job of JOBS) {
    const src = join(ROOT, 'assets/src', job.src)
    const out = join(ROOT, 'assets', job.out)
    mkdirSync(dirname(out), { recursive: true })
    rmSync(out, { force: true })
    const args = [
      '--headless=new',
      '--hide-scrollbars',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--force-device-scale-factor=1',
      `--user-data-dir=${profile}`,
      `--window-size=${job.w},${job.h}`,
      `--screenshot=${out}`
    ]
    if (job.transparent) args.push('--default-background-color=00000000')
    args.push(pathToFileURL(src).href)
    execFileSync(CHROME, args, { stdio: 'pipe', timeout: 60_000 })
    const s = pngSize(out)
    total += s.bytes
    const bad = check(job, s)
    if (bad.length) failed = true
    console.log(
      `${bad.length ? 'FAIL' : 'ok  '} ${relative(ROOT, out)}  ${s.width}x${s.height}  ${(s.bytes / KB).toFixed(1)} KB` +
        (bad.length ? `  (${bad.join(', ')})` : '')
    )
  }
} finally {
  rmSync(profile, { recursive: true, force: true })
}
const over = total > MAX_TOTAL
if (over) failed = true
console.log(`${over ? 'FAIL' : 'ok  '} total ${(total / KB).toFixed(1)} KB (limit ${MAX_TOTAL / KB / KB} MB)`)
process.exit(failed ? 1 : 0)
