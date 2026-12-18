import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { buildId, version } from 'dsh-openpocket/release'
import { createDiagnosticLog } from '../lib/diagnostic-log.js'
import { runtimeInfo } from '../native/apple-console.mjs'

const root = new URL('../', import.meta.url)
const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))

test('the public release, plugin and diagnostics share the packaged version and fingerprint', async () => {
  assert.equal(pkg.private, true)
  assert.equal(version, pkg.version)
  assert.match(version, /^\d+\.\d+\.\d+$/)
  assert.match(buildId, /^[0-9a-f]{20}$/)
  const publicEntry = await import('dsh-openpocket')
  assert.equal(publicEntry.version, version)
  assert.equal(publicEntry.buildId, buildId)
  const log = createDiagnosticLog().snapshot()
  for (const runtime of [log.runtime, await runtimeInfo(new URL('missing-helper', root))]) {
    assert.equal(runtime.version, version)
    assert.equal(runtime.buildTag, buildId)
  }
  assert.ok(log.text.includes('v' + version + ' | build=' + buildId + ' |'))
})

test('the build fingerprint covers only packaged bytes and portable relative paths', async () => {
  const digest = createHash('sha256').update('OpenPocket/plugin/v1\0')
  for (const name of [...pkg.files].sort()) {
    if (name === 'lib/release.js') continue
    const payload = await readFile(new URL(name, root))
    digest.update(name + '\0' + payload.length + '\0').update(payload)
  }
  assert.equal(digest.digest('hex').slice(0, 20), buildId)
})
