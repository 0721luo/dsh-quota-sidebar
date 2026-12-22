/**
 * Transport smoke test: proves the direct-then-tunnel path can reach Codex, and
 * exercises proxy discovery and the HTTP response parser, without needing a
 * running Harness or a plugin reload.
 *
 *   node test/transport-smoke.mjs
 *
 * It reads the real local credentials (Codex auth.json only; no API key is
 * printed) and makes one request per endpoint. Exit code is non-zero on failure.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { internals } from '../../index.js'

const results = []

function record(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`)
}

/** 1. Proxy discovery must find the Windows per-user proxy on this machine. */
const proxy = await internals.resolveProxy()
record('proxy discovery', proxy !== null, proxy === null ? 'no proxy found' : `${proxy.host}:${proxy.port}`)

/** 2. The response parser must handle a chunked body and a plain one. */
const chunked = Buffer.from(
  'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nretry-after: 7\r\ntransfer-encoding: chunked\r\n\r\n'
  + '5\r\n{"a":\r\n' + '4\r\n"ok"\r\n' + '1\r\n}\r\n' + '0\r\n\r\n',
)
const parsedChunked = internals.parseHttpResponse(chunked)
record(
  'chunked parse',
  parsedChunked.status === 200 && parsedChunked.body !== null && parsedChunked.body.a === 'ok' && parsedChunked.retryAfterMs === 7000,
  JSON.stringify(parsedChunked.body),
)

const plain = Buffer.from('HTTP/1.1 429 Too Many\r\ncontent-length: 9\r\n\r\n{"x":true')
const parsedPlain = internals.parseHttpResponse(plain)
record(
  'content-length parse',
  parsedPlain.status === 429 && parsedPlain.body === null,
  `status=${parsedPlain.status}`,
)

/** 3. The three real endpoints, through the same preference logic the plugin uses. */
const codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')
const auth = JSON.parse(await readFile(join(codexHome, 'auth.json'), 'utf8'))
const codexHeaders = {
  authorization: `Bearer ${auth.tokens.access_token}`,
  accept: 'application/json',
  'user-agent': 'dsh-quota-sidebar/1.0 (+local DSH plugin)',
}
if (typeof auth.tokens.account_id === 'string' && auth.tokens.account_id !== '') {
  codexHeaders['chatgpt-account-id'] = auth.tokens.account_id
}

const cases = [
  ['codex', 'https://chatgpt.com/backend-api/wham/usage', { headers: codexHeaders }, body => typeof body.plan_type === 'string'],
  ['deepseek', 'https://api.deepseek.com/user/balance', { headers: { authorization: `Bearer ${await readDeepSeekKey()}`, accept: 'application/json' } }, body => Array.isArray(body.balance_infos)],
  ['opencode', 'https://opencode.ai/zen/go/v1/usage', { headers: { authorization: `Bearer ${await readOpenCodeKey()}`, accept: 'application/json' } }, body => body.usage !== undefined],
]

for (const [name, url, init, accept] of cases) {
  const started = Date.now()
  try {
    const response = await internals.requestJson(name, url, init)
    record(`${name} request`, response.status === 200 && accept(response.body === null ? {} : response.body), `HTTP ${response.status} in ${Date.now() - started} ms`)
  } catch (error) {
    record(`${name} request`, false, `${error instanceof Error ? error.message : String(error)} after ${Date.now() - started} ms`)
  }
}

/** Read a key from the DSH credential file only for this test; never printed. */
async function readCredentialValue(name) {
  const file = join(homedir(), '.dsh', '.credentials.yaml')
  const text = await readFile(file, 'utf8')
  const match = new RegExp(`^  ${name}:\\s*(\\S+)\\s*$`, 'm').exec(text)
  return match === null ? '' : match[1]
}

async function readDeepSeekKey() {
  return readCredentialValue('DEEPSEEK_API_KEY')
}

async function readOpenCodeKey() {
  return readCredentialValue('OPENCODE_API_KEY')
}

const failed = results.filter(entry => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
