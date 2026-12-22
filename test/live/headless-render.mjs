/**
 * Headless render check for the Client half.
 *
 * Loads the real client.js module factory with a tiny hooks runtime and a fake
 * `react`, runs the plugin's `apply(fakeCtx)`, renders the registered panel
 * component against the LIVE Host snapshot (http://127.0.0.1:3080), and walks
 * the resulting tree for the agy card's text and progress bars.
 *
 * Needs a running DSH with this plugin enabled (and a warm host cache or ~10 s
 * patience for the agy CLI). No browser, no UI automation, no user tab touched.
 *
 *   node test/headless-render.mjs
 */

import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const ORIGIN = process.env.DSH_QUOTA_ORIGIN ?? 'http://127.0.0.1:3080'
const code = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')

/* ------------------------------------------------------------ hooks runtime */

const Fragment = Symbol('Fragment')
const hooks = { cursor: 0, states: {}, refs: {}, memos: {}, effects: {}, pending: [] }
let dirty = false

function depsChanged(previous, next) {
  if (previous === undefined || next === undefined) return true
  if (previous.length !== next.length) return true
  return previous.some((value, index) => !Object.is(value, next[index]))
}

const React = {
  Fragment,
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false) }
  },
  useState(initial) {
    const index = hooks.cursor++
    if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? initial() : initial
    const set = (updater) => {
      const next = typeof updater === 'function' ? updater(hooks.states[index]) : updater
      if (Object.is(next, hooks.states[index])) return
      hooks.states[index] = next
      dirty = true
    }
    return [hooks.states[index], set]
  },
  useRef(initial) {
    const index = hooks.cursor++
    if (!(index in hooks.refs)) hooks.refs[index] = { current: initial }
    return hooks.refs[index]
  },
  useCallback(fn, deps) {
    const index = hooks.cursor++
    const previous = hooks.memos[index]
    if (previous !== undefined && previous.kind === 'callback' && !depsChanged(previous.deps, deps)) return previous.value
    hooks.memos[index] = { kind: 'callback', deps, value: fn }
    return fn
  },
  useMemo(factory, deps) {
    const index = hooks.cursor++
    const previous = hooks.memos[index]
    if (previous !== undefined && previous.kind === 'memo' && !depsChanged(previous.deps, deps)) return previous.value
    const value = factory()
    hooks.memos[index] = { kind: 'memo', deps, value }
    return value
  },
  useEffect(effect, deps) {
    const index = hooks.cursor++
    const previous = hooks.effects[index]
    if (previous !== undefined && !depsChanged(previous.deps, deps)) return
    hooks.effects[index] = { deps, fn: effect, cleanup: previous?.cleanup }
    hooks.pending.push(index)
  },
}

/* ------------------------------------------------------------ module load   */

let loaded = null
globalThis.window = { __ModuleLoader__: { load(entry) { loaded = entry } } }
// eslint-disable-next-line no-new-func
new Function('window', code)(globalThis.window)
assert.ok(loaded !== null, 'client.js must call window.__ModuleLoader__.load')
assert.equal(loaded.id, 'dsh-quota-sidebar')

const plugin = loaded.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require(${name})`)
})

/* ------------------------------------------------------------ fake ctx      */

const zh = new Map()
let capturedPanel = null
let capturedTabDef = null

/** Minimal translate: reads the registered zh dictionary. */
function translate(key, params) {
  let text = zh.get(key)
  if (text === undefined) return key
  if (params !== undefined) {
    text = text.replace(/\{(\w+)\}/g, (all, name) => (name in params ? String(params[name]) : all))
  }
  return text
}

const ctx = {
  locale: {
    bind: () => translate,
    register: (_ns, dicts) => { for (const [key, value] of Object.entries(dicts.zh)) zh.set(key, value); return () => {} },
  },
  effect: (fn) => { fn() },
  slots: {
    inject: (_key, callback) => callback(),
    register: (options, component) => {
      if (options.name === 'sidebar.right.pane.tab') capturedPanel = component
      return () => {}
    },
  },
  sidebarRight: { mounted: { getSnapshot: () => 'session-1' }, tabsIn: () => [], openTab() {}, focus() {} },
  sidebarRightTabs: { register: (definition) => { capturedTabDef = definition; return () => {} } },
}

plugin.apply(ctx)
// The client resolves its snapshot route against document.baseURI (web root here).
// Installed after apply() so the plugin's style effect sees no DOM, as in Node.
globalThis.document = { baseURI: ORIGIN + '/', visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
assert.ok(capturedPanel !== null, 'client must register the sidebar.right.pane.tab body')
assert.ok(capturedTabDef !== null, 'client must register the tab type')
assert.equal(capturedTabDef.kind, 'quota')

/* ------------------------------------------------------------ render       */

// Node's fetch has no relative base: prefix the live Host origin.
const realFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' && input.startsWith('/') ? `${ORIGIN}${input}` : input
  return realFetch(url, init)
}

let tree = null
function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(expand).filter(item => item !== null)
  if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }))
  if (node.type === Fragment) return node.children.map(expand).filter(item => item !== null)
  return { type: node.type, props: node.props ?? {}, children: node.children.map(expand).filter(item => item !== null) }
}

function render() {
  hooks.cursor = 0
  hooks.pending = []
  tree = expand(capturedPanel({ t: translate }))
  for (const index of hooks.pending) {
    const entry = hooks.effects[index]
    if (typeof entry.cleanup === 'function') entry.cleanup()
    const cleanup = entry.fn()
    entry.cleanup = typeof cleanup === 'function' ? cleanup : undefined
  }
}

async function settle(ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (dirty) { dirty = false; render() }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

render()
render()
await settle(Number(process.env.DSH_QUOTA_SETTLE_MS ?? 6000))

/* ------------------------------------------------------------ assertions   */

function collectText(node, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string') { out.push(node); return out }
  if (Array.isArray(node)) { for (const item of node) collectText(item, out); return out }
  for (const child of node.children ?? []) collectText(child, out)
  return out
}

function collectByRole(node, role, out = []) {
  if (node === null || node === undefined || typeof node === 'string') return out
  if (Array.isArray(node)) { for (const item of node) collectByRole(item, role, out); return out }
  if (node.props?.role === role) out.push(node)
  for (const child of node.children ?? []) collectByRole(child, role, out)
  return out
}

const text = collectText(tree)
const joined = text.join('\n')

assert.ok(joined.includes('Antigravity（agy）'), 'agy card title rendered')
assert.ok(joined.includes('Gemini Models'), 'agy Gemini group rendered')
assert.ok(joined.includes('Claude and GPT models'), 'agy Claude/GPT group rendered')
assert.ok(/已用 \d+%/.test(joined), 'usage percentages rendered')
assert.ok(joined.includes('每周窗口重置'), 'group expiry line rendered')
assert.ok(joined.includes('读取于'), 'agy fetch time rendered')
assert.ok(!/undefined|NaN|Invalid Date/.test(joined), `no undefined/NaN leaked into the tree:\n${joined}`)

const bars = collectByRole(tree, 'progressbar')
const values = bars.map(bar => Number(bar.props['aria-valuenow']))
console.log(`progressbars=${bars.length} aria-valuenow=[${values.join(', ')}]`)

// OpenCode 3 + Codex 2 + agy 2 groups × 2 windows = 9.
assert.equal(bars.length, 9, 'expected 9 usage meters (3 opencode + 2 codex + 4 agy)')
const labels = bars.map(bar => String(bar.props['aria-label']))
assert.ok(labels.some(label => label.startsWith('Gemini Models') === false && label.includes('每周')), 'agy weekly meters present')
assert.ok(labels.filter(label => label.startsWith('每周 ') || label.startsWith('5 小时 ')).length >= 4, 'agy meters use localized window names')

const agyTitles = text.filter(line => line === 'Antigravity（agy）')
assert.equal(agyTitles.length, 1, 'exactly one agy card')

console.log(`PASS  headless render: ${bars.length} meters, agy card present, no NaN/undefined`)
console.log(`      text sample: ${text.slice(0, 28).join(' | ')}`)

for (const entry of Object.values(hooks.effects)) {
  if (typeof entry.cleanup === 'function') entry.cleanup()
}
process.exit(0)
