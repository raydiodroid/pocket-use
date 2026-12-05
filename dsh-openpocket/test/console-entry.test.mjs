import assert from 'node:assert/strict'
import test from 'node:test'
import {spawnSync} from 'node:child_process'
import {mkdtemp, rm, symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

test('a symlink to the Mac console runs its command-line entry point', {skip:process.platform==='win32'}, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'openpocket-entry-'))
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const name=join(directory,'openpocket-console')
  await symlink(fileURLToPath(new URL('../bin/openpocket-console.mjs',import.meta.url)),name)
  const run=spawnSync(process.execPath,[name,'--invalid-option'],{encoding:'utf8',timeout:5000})
  assert.equal(run.status,2)
  assert.match(run.stderr,/Usage: node openpocket-console/)
})
