/**
 * Request-trust unit tests for the Host snapshot route: Host loopback fence,
 * Origin same-authority fence (with `null` and non-http(s) refused) and the
 * Sec-Fetch-Site marker. Pure function, no server, no network.
 *
 *   node test/request-trust.mjs
 */

import assert from 'node:assert/strict'
import { internals } from '../index.js'

const trusted = internals.isLoopbackRequest
let passed = 0
let failed = 0

function check(name, headers, expected) {
  const actual = trusted({ headers })
  try {
    assert.equal(actual, expected)
    passed += 1
    console.log(`PASS  ${name}`)
  } catch {
    failed += 1
    console.log(`FAIL  ${name}  — expected ${expected}, got ${actual}`)
  }
}

/* Host fence */
check('loopback IPv4 host, no Origin, no Fetch-Metadata (curl-like)', { host: '127.0.0.1:3080' }, true)
check('localhost host', { host: 'localhost:3080' }, true)
check('IPv6 loopback host', { host: '[::1]:3080' }, true)
check('only 127.0.0.1 is allowlisted, not the whole 127/8 range', { host: '127.0.0.2:3080' }, false)
check('non-loopback host is refused', { host: 'evil.example:3080' }, false)
check('missing Host is refused', {}, false)
check('host that only starts with 127. is refused', { host: '127.0.0.1.evil.example' }, false)

/* Origin fence */
check('exact same IPv4 origin', { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, true)
check('exact same localhost origin', { host: 'localhost:3080', origin: 'http://localhost:3080' }, true)
check('exact same IPv6 origin', { host: '[::1]:3080', origin: 'http://[::1]:3080' }, true)
check('same host, different port is refused', { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:9999' }, false)
check('different host is refused', { host: '127.0.0.1:3080', origin: 'http://localhost:3080' }, false)
check('Origin: null (opaque, e.g. file: page) is refused', { host: '127.0.0.1:3080', origin: 'null' }, false)
check('empty Origin header is refused', { host: '127.0.0.1:3080', origin: '' }, false)
check('non-http(s) origin is refused', { host: '127.0.0.1:3080', origin: 'dsh-app://app' }, false)
check('file: origin is refused', { host: '127.0.0.1:3080', origin: 'file:///index.html' }, false)
check('unparsable Origin is refused', { host: '127.0.0.1:3080', origin: 'not a url' }, false)

/* Fetch-Metadata fence */
check('Sec-Fetch-Site cross-site is refused', { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' }, false)
check('Sec-Fetch-Site same-origin is allowed', { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' }, true)
check('Sec-Fetch-Site same-site is allowed', { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-site' }, true)
check('Sec-Fetch-Site none is allowed', { host: '127.0.0.1:3080', 'sec-fetch-site': 'none' }, true)
check('Sec-Fetch-Site cross-site is refused even with same-origin Origin', { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'cross-site' }, false)

console.log(`\n${passed}/${passed + failed} checks passed`)
process.exit(failed === 0 ? 0 : 1)
