/**
 * Pure Client-half tests: no network, no DSH, no credentials.
 *
 * Loads the real client.js with a minimal hooks runtime and a synthetic
 * snapshot, runs the plugin's `apply(fakeCtx)`, and renders the registered
 * panel. Verifies:
 *   - the snapshot URL is resolved against `document.baseURI` (web root,
 *     a sub-path mount, and the Desktop static-page scheme);
 *   - `__DSH_TRANSPORT__.fetch` is used when a shell provides it, native fetch
 *     otherwise;
 *   - the agy card lists the 5-hour window above the weekly window in every
 *     model group, regardless of the order the Host payload carries them in;
 *   - all four cards render without NaN / undefined / Invalid Date.
 *
 *   node test/client-render.mjs
 */

import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/* ------------------------------------------------------- synthetic snapshot */

const T0 = Date.UTC(2026, 11, 22, 8, 0, 0)
const SNAPSHOT = {
  generatedAt: T0,
  providers: [
    {
      id: 'deepseek', ok: true, available: true, expiresAt: null, fetchedAt: T0,
      balances: [{ currency: 'CNY', total: 128, granted: 0, toppedUp: 128 }],
      primary: { currency: 'CNY', total: 128, granted: 0, toppedUp: 128 },
    },
    {
      id: 'opencode', ok: true, subscription: true, expiresAt: T0 + 30 * 86_400_000, fetchedAt: T0,
      windows: [
        { key: 'rolling', label: '5 小时', percent: 12, resetsAt: T0 + 3_600_000, limited: false },
        { key: 'weekly', label: '每周', percent: 34, resetsAt: T0 + 5 * 86_400_000 },
        { key: 'monthly', label: '本月', percent: 56, resetsAt: T0 + 28 * 86_400_000 },
      ],
    },
    {
      id: 'codex', ok: true, planType: 'pro', expiresAt: T0 + 5 * 86_400_000, fetchedAt: T0,
      windows: [
        { key: 'primary', label: '5 小时', percent: 7, resetsAt: T0 + 3_600_000 },
        { key: 'secondary', label: '每周', percent: 21, resetsAt: T0 + 5 * 86_400_000 },
      ],
      credits: { hasCredits: false, unlimited: false, balance: '0' },
    },
    {
      id: 'agy', ok: true, fetchedAt: T0,
      groups: [
        {
          name: 'Gemini Models', weeklyResetsAt: T0 + 5 * 86_400_000,
          // Deliberately weekly-first: the card must still show 5h first.
          windows: [
            { key: 'gemini-weekly', kind: 'weekly', label: '每周', percent: 43, resetsAt: T0 + 5 * 86_400_000 },
            { key: 'gemini-5h', kind: '5h', label: '5 小时', percent: 12, resetsAt: T0 + 3_600_000 },
          ],
        },
        {
          name: 'Claude and GPT models', weeklyResetsAt: T0 + 4 * 86_400_000,
          windows: [
            { key: '3p-weekly', kind: 'weekly', label: '每周', percent: 22, resetsAt: T0 + 4 * 86_400_000 },
            { key: '3p-5h', kind: '5h', label: '5 小时', percent: 0, resetsAt: null },
          ],
        },
      ],
    },
  ],
}

const jsonResponse = () => new Response(JSON.stringify(SNAPSHOT), {
  status: 200,
  headers: { 'content-type': 'application/json' },
})

/* ------------------------------------------------------------ hooks runtime */

function createHarness({ baseURI, transport }) {
  const Fragment = Symbol('Fragment')
  const hooks = { cursor: 0, states: {}, refs: {}, memos: {}, effects: {}, pending: [] }
  let dirty = false

  const depsChanged = (previous, next) => {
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

  /* module load */
  let loaded = null
  const fakeWindow = { __ModuleLoader__: { load(entry) { loaded = entry } } }
  // eslint-disable-next-line no-new-func
  new Function('window', code)(fakeWindow)
  assert.ok(loaded !== null, 'client.js must call window.__ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-quota-sidebar', 'client module id equals the package name')
  const plugin = loaded.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require(${name})`)
  })

  /* fake ctx */
  const zh = new Map()
  let panel = null
  let tabDef = null
  const translate = (key, params) => {
    let text = zh.get(key)
    if (text === undefined) return key
    if (params !== undefined) {
      text = text.replace(/\{(\w+)\}/g, (all, name) => (name in params ? String(params[name]) : all))
    }
    return text
  }
  plugin.apply({
    locale: {
      bind: () => translate,
      register: (_ns, dicts) => { for (const [key, value] of Object.entries(dicts.zh)) zh.set(key, value); return () => {} },
    },
    effect: (fn) => { fn() },
    slots: {
      inject: (_key, callback) => callback(),
      register: (options, component) => {
        if (options.name === 'sidebar.right.pane.tab') panel = component
        return () => {}
      },
    },
    sidebarRight: { mounted: { getSnapshot: () => 'session-1' }, tabsIn: () => [], openTab() {}, focus() {} },
    sidebarRightTabs: { register: (definition) => { tabDef = definition; return () => {} } },
  })
  assert.ok(panel !== null, 'client must register the sidebar.right.pane.tab body')
  assert.ok(tabDef !== null, 'client must register the tab type')
  assert.equal(tabDef.kind, 'quota')

  /* fake document + fetch, installed AFTER apply (apply's style effect skips without a DOM) */
  const fetchCalls = []
  const transportCalls = []
  const realFetch = globalThis.fetch
  const realTransport = globalThis.__DSH_TRANSPORT__
  globalThis.document = {
    baseURI,
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.fetch = async (input, init) => {
    fetchCalls.push({ input: String(input), init })
    return jsonResponse()
  }
  if (transport === undefined) delete globalThis.__DSH_TRANSPORT__
  else {
    const shell = {
      ownsHost: true,
      streamBaseUrl: `${new URL(baseURI).origin}`,
      fetch: async (input, init) => {
        transportCalls.push({ input: String(input), init })
        return jsonResponse()
      },
    }
    Object.assign(shell, transport)
    globalThis.__DSH_TRANSPORT__ = shell
  }

  /* render loop */
  let tree = null
  const expand = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(expand).filter(item => item !== null)
    if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }))
    if (node.type === Fragment) return node.children.map(expand).filter(item => item !== null)
    return { type: node.type, props: node.props ?? {}, children: node.children.map(expand).filter(item => item !== null) }
  }
  const render = () => {
    hooks.cursor = 0
    hooks.pending = []
    tree = expand(panel({ t: translate }))
    for (const index of hooks.pending) {
      const entry = hooks.effects[index]
      if (typeof entry.cleanup === 'function') entry.cleanup()
      const cleanup = entry.fn()
      entry.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  return {
    async settle(ms = 200) {
      render()
      render()
      const end = Date.now() + ms
      while (Date.now() < end) {
        if (dirty) { dirty = false; render() }
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      return tree
    },
    fetchCalls,
    transportCalls,
    cleanup() {
      for (const entry of Object.values(hooks.effects)) {
        if (typeof entry.cleanup === 'function') entry.cleanup()
      }
      globalThis.fetch = realFetch
      if (realTransport === undefined) delete globalThis.__DSH_TRANSPORT__
      else globalThis.__DSH_TRANSPORT__ = realTransport
      delete globalThis.document
    },
  }
}

/* --------------------------------------------------------------- tree utils */

function collectText(node, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string') { out.push(node); return out }
  if (Array.isArray(node)) { for (const item of node) collectText(item, out); return out }
  for (const child of node.children ?? []) collectText(child, out)
  return out
}

function collectBy(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node === 'string') return out
  if (Array.isArray(node)) { for (const item of node) collectBy(item, predicate, out); return out }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) collectBy(child, predicate, out)
  return out
}

const isBar = node => node.props?.role === 'progressbar'
const isCard = node => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('dqs-card')

/* ----------------------------------------------------------------- tests   */

const cases = [
  {
    name: 'web root: relative route resolves to the Host origin',
    baseURI: 'http://127.0.0.1:3080/',
    expectedUrl: 'http://127.0.0.1:3080/dsh-quota/snapshot',
  },
  {
    name: 'web under a sub-path mount: route stays inside the mount',
    baseURI: 'https://example.test/tools/dsh/',
    expectedUrl: 'https://example.test/tools/dsh/dsh-quota/snapshot',
  },
  {
    name: 'desktop static page: relative route resolves on the page scheme (native fetch)',
    baseURI: 'dsh-app://app/',
    expectedUrl: 'dsh-app://app/dsh-quota/snapshot',
  },
]

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${name}  — ${error.message}`)
  }
}

for (const testCase of cases) {
  await check(testCase.name, async () => {
    const harness = createHarness({ baseURI: testCase.baseURI })
    try {
      const tree = await harness.settle()
      assert.equal(harness.fetchCalls.length, 1, 'exactly one initial snapshot request')
      assert.equal(harness.fetchCalls[0].input, testCase.expectedUrl)
      assert.equal(harness.fetchCalls[0].init.headers.accept, 'application/json')
      assert.ok(harness.fetchCalls[0].init.signal instanceof AbortSignal, 'request carries an abort signal')
      assert.equal(harness.transportCalls.length, 0, 'native fetch is used without a carrier')

      const text = collectText(tree).join('\n')
      assert.ok(text.includes('Antigravity（agy）'), 'agy card title rendered')
      assert.ok(text.includes('Gemini Models') && text.includes('Claude and GPT models'), 'both agy groups rendered')
      assert.ok(text.includes('每周窗口重置'), 'agy group expiry row rendered')
      assert.ok(!/undefined|NaN|Invalid Date/.test(text), 'no undefined/NaN/Invalid Date in the tree')

      const bars = collectBy(tree, isBar)
      const values = bars.map(bar => Number(bar.props['aria-valuenow']))
      assert.equal(bars.length, 9, `expected 9 meters, got ${bars.length}`)
      assert.deepEqual(values, [12, 34, 56, 7, 21, 12, 43, 0, 22], 'meter values follow the synthetic snapshot')

      // agy order: inside the agy card, each group lists 5 小时 before 每周.
      const agyCard = collectBy(tree, isCard).find(card => collectText(card).includes('Antigravity（agy）'))
      assert.ok(agyCard !== undefined, 'agy card node found')
      const agyLabels = collectBy(agyCard, isBar).map(bar => String(bar.props['aria-label']))
      assert.deepEqual(agyLabels, ['5 小时 12%', '每周 43%', '5 小时 0%', '每周 22%'],
        `agy windows must show 5h above weekly, got ${JSON.stringify(agyLabels)}`)
    } finally {
      harness.cleanup()
    }
  })
}

await check('older shell carrier: __DSH_TRANSPORT__.fetch is preferred over native fetch', async () => {
  const harness = createHarness({ baseURI: 'dsh-app://app/', transport: {} })
  try {
    const tree = await harness.settle()
    assert.equal(harness.transportCalls.length, 1, 'carrier used once')
    assert.equal(harness.fetchCalls.length, 0, 'native fetch untouched when a carrier exists')
    assert.equal(harness.transportCalls[0].input, 'dsh-app://app/dsh-quota/snapshot')
    const text = collectText(tree).join('\n')
    assert.ok(text.includes('Antigravity（agy）'), 'panel renders through the carrier')
  } finally {
    harness.cleanup()
  }
})

console.log(`\n${passed}/${passed + failed} checks passed`)
process.exit(failed === 0 ? 0 : 1)
