/**
 * agy payload mapping tests: pure functions, fixtures only, no network and no
 * CLI spawn. Covers the success shape plus the awkward ones the real CLI can
 * produce (missing reset_time, missing/out-of-range remaining_fraction,
 * unknown window, non-SUCCESS status, malformed JSON, missing groups).
 *
 *   node test/agy-mapping.mjs
 */

import assert from 'node:assert/strict'
import { internals } from '../index.js'

const { mapAgyOutput, classifyAgyError } = internals

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${name}  — ${error.message}`)
  }
}

/** Synthetic v1.5.30-shaped payload: no account data, fixed numbers and times. */
const FIXTURE = {
  conversation_id: '',
  status: 'SUCCESS',
  response: 'table text ignored',
  command: {
    name: 'usage',
    data: {
      description: '...',
      groups: [
        {
          name: 'Gemini Models',
          description: '...',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-12-23T00:00:00Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-22T12:00:00Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: '...',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-12-24T00:00:00Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
}

check('success shape: groups, windows, used percent, reset times', () => {
  const out = mapAgyOutput(JSON.stringify(FIXTURE))
  assert.equal(out.id, 'agy')
  assert.equal(out.ok, true)
  assert.equal(out.groups.length, 2)
  const [gemini, third] = out.groups
  assert.equal(gemini.name, 'Gemini Models')
  assert.equal(gemini.windows.length, 2)
  assert.equal(gemini.windows[0].kind, 'weekly')
  assert.equal(gemini.windows[0].percent, 10) // 1 - 0.9 = 0.1 -> 10%
  assert.equal(gemini.windows[0].resetsAt, Date.parse('2026-12-23T00:00:00Z'))
  assert.equal(gemini.windows[1].kind, '5h')
  assert.equal(gemini.windows[1].percent, 25)
  assert.equal(gemini.weeklyResetsAt, Date.parse('2026-12-23T00:00:00Z'))
  assert.equal(third.name, 'Claude and GPT models')
  assert.equal(third.windows[0].percent, 20) // 1 - 0.8 = 0.2 -> 20%
  assert.equal(third.weeklyResetsAt, Date.parse('2026-12-24T00:00:00Z'))
  // missing reset_time stays null, never NaN/Invalid Date
  assert.equal(third.windows[1].resetsAt, null)
  assert.equal(third.windows[1].percent, 0)
})

check('missing / null / out-of-range fraction yields percent null or clamped, never NaN', () => {
  const payload = {
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{
          name: 'G',
          buckets: [
            { id: 'a', window: 'weekly', remaining_fraction: null, reset_time: '2026-12-20T02:21:58Z' },
            { id: 'b', window: 'weekly', remaining_fraction: 1.7 },
            { id: 'c', window: '5h', remaining_fraction: -3 },
            { id: 'd', window: '5h' },
          ],
        }],
      },
    },
  }
  const out = mapAgyOutput(JSON.stringify(payload))
  assert.equal(out.ok, true)
  const [w1, w2, w3, w4] = out.groups[0].windows
  assert.equal(w1.percent, null)
  assert.equal(w2.percent, 0) // clamped to remaining 1
  assert.equal(w3.percent, 100) // clamped to remaining 0
  assert.equal(w4.percent, null)
  for (const window of out.groups[0].windows) {
    assert.ok(window.percent === null || Number.isFinite(window.percent))
    assert.ok(window.resetsAt === null || Number.isFinite(window.resetsAt))
  }
})

check('unknown window kinds and junk buckets are skipped; all-unknown fails as BAD_OUTPUT', () => {
  const partial = {
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{
          name: 'G',
          buckets: [
            { window: 'monthly', remaining_fraction: 0.5 },
            null,
            'junk',
            { window: 'weekly', remaining_fraction: 0.5, reset_time: 'not-a-date' },
          ],
        }, { name: 'empty', buckets: [] }, null],
      },
    },
  }
  const out = mapAgyOutput(JSON.stringify(partial))
  assert.equal(out.ok, true)
  assert.equal(out.groups.length, 1)
  assert.equal(out.groups[0].windows.length, 1)
  assert.equal(out.groups[0].windows[0].kind, 'weekly')
  assert.equal(out.groups[0].windows[0].resetsAt, null)

  const none = mapAgyOutput(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ name: 'G', buckets: [{ window: 'monthly' }] }] } } }))
  assert.equal(none.ok, false)
  assert.equal(none.code, 'BAD_OUTPUT')
})

check('non-SUCCESS status -> AGY_STATUS', () => {
  const out = mapAgyOutput(JSON.stringify({ status: 'FAILED', command: { data: {} } }))
  assert.equal(out.ok, false)
  assert.equal(out.code, 'AGY_STATUS')
  assert.match(out.error, /FAILED/)
})

check('malformed JSON, non-object, missing groups -> BAD_OUTPUT', () => {
  for (const text of ['not json', '', '[]', 'null', '42', JSON.stringify({ status: 'SUCCESS' }), JSON.stringify({ status: 'SUCCESS', command: { data: {} } })]) {
    const out = mapAgyOutput(text)
    assert.equal(out.ok, false, `input ${text}`)
    assert.equal(out.code, 'BAD_OUTPUT', `input ${text}`)
  }
})

check('failure objects carry static hints only (no stdout/stderr text)', () => {
  const out = mapAgyOutput('garbage with token-looking secret xyz123')
  assert.equal(out.ok, false)
  assert.equal(out.error.includes('xyz123'), false)
  assert.equal(JSON.stringify(out).includes('xyz123'), false)
})

check('classifyAgyError maps ENOENT / signal / numeric exit code without stderr', () => {
  assert.deepEqual(classifyAgyError(Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })), { kind: 'ENOENT' })
  assert.deepEqual(classifyAgyError({ code: null, killed: true, signal: 'SIGTERM' }), { kind: 'TIMEOUT' })
  assert.deepEqual(classifyAgyError({ code: 3 }), { kind: 'EXIT', code: 3 })
  assert.deepEqual(classifyAgyError({ code: null, killed: false }), { kind: 'EXIT', code: null })
})

console.log(`\n${passed}/${passed + failed} checks passed`)
process.exit(failed === 0 ? 0 : 1)
