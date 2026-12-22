/**
 * Dictionary parity check: the zh and en dictionaries in client.js must have
 * exactly the same keys (en is checked against the zh key set).
 *
 *   node test/dict-parity.mjs
 */

import { readFileSync } from 'node:fs'

// Normalize CRLF so the dictionary end marker matches on Windows clones too.
const text = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function dictionaryKeys(name) {
  const start = text.indexOf(`const ${name} = {`)
  if (start < 0) throw new Error(`dictionary ${name} not found`)
  const end = text.indexOf('\n    }\n', start)
  const block = text.slice(start, end)
  return [...block.matchAll(/^\s+'([^']+)':/gm)].map(match => match[1])
}

const zh = dictionaryKeys('zh')
const en = dictionaryKeys('en')
const zhSet = new Set(zh)
const enSet = new Set(en)
const missingInEn = zh.filter(key => !enSet.has(key))
const missingInZh = en.filter(key => !zhSet.has(key))

if (missingInEn.length > 0 || missingInZh.length > 0) {
  console.log(`FAIL  zh=${zh.length} en=${en.length}`)
  if (missingInEn.length > 0) console.log(`      missing in en: ${missingInEn.join(', ')}`)
  if (missingInZh.length > 0) console.log(`      missing in zh: ${missingInZh.join(', ')}`)
  process.exit(1)
}
console.log(`PASS  dictionaries match (${zhSet.size} keys each)`)
