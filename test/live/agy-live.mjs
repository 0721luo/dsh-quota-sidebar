/**
 * agy live smoke test: runs the real `agy usage --json` through fetchAgy().
 * Optional — needs the CLI installed and logged in, and takes ~10 s.
 *
 *   node test/agy-live.mjs
 */

import { internals } from '../../index.js'

const started = Date.now()
const result = await internals.fetchAgy()
const elapsed = Date.now() - started
console.log(`elapsed=${elapsed} ms`)
if (result.ok !== true) {
  console.log(`FAIL  ${result.code}: ${result.error}`)
  console.log(`      hint: ${result.hint ?? ''}`)
  process.exit(1)
}
for (const group of result.groups) {
  console.log(`PASS  group "${group.name}" weeklyResetsAt=${group.weeklyResetsAt === null ? '—' : new Date(group.weeklyResetsAt).toISOString()}`)
  for (const window of group.windows) {
    console.log(`        ${window.kind.padEnd(6)} used=${window.percent === null ? '—' : `${window.percent}%`} resetsAt=${window.resetsAt === null ? '—' : new Date(window.resetsAt).toISOString()}`)
  }
}
if (result.groups.length === 0) {
  console.log('FAIL  no groups')
  process.exit(1)
}
console.log('PASS  agy live')
