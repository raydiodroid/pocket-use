// Production hosts load the resulting plain ESM, never a TypeScript loader.
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'

const file = name => new URL(name, import.meta.url)
const manifest = JSON.parse(await readFile(file('package.json'), 'utf8'))
const { version, files } = manifest
if (manifest.private !== true || manifest.name !== 'dsh-openpocket' || typeof version !== 'string' ||
    !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version)) {
  throw Error('Expected a private OpenPocket package with an X.Y.Z release version')
}
const members = new Set(files)
const release = 'lib/release.js'
if (members.size !== files.length || !members.has(release) || !members.has('package.json') ||
    files.some(name => !/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/.test(name))) {
  throw Error('Expected explicit relative package file names')
}

// npm implicitly includes certain root files even with an explicit "files" list.
for (const entry of await readdir(file('.'))) {
  if (/^(?:readme|licen[cs]e|copying|notice|changelog|history|changes)(?:\.|$)/i.test(entry) && !members.has(entry)) {
    throw Error('Unlisted top-level package documentation')
  }
}
async function checkTree(dir) {
  if (dir.startsWith('lib')) await mkdir(file(dir), { recursive: true })
  if (!(await lstat(file(dir))).isDirectory()) throw Error('Expected regular package directory')
  for (const entry of await readdir(file(dir), { withFileTypes: true })) {
    const name = dir + '/' + entry.name
    if (entry.isDirectory() && files.some(path => path.startsWith(name + '/'))) {
      await checkTree(name)
    } else if (!entry.isFile() || !members.has(name) || (await lstat(file(name))).nlink !== 1) {
      throw Error('Unexpected generated package member or input. Use a clean build directory before packaging.')
    }
  }
}
for (const dir of ['src', 'lib', 'bin', 'native', 'web']) await checkTree(dir)

for (const source of files.filter(name => name.startsWith('src/') && !name.endsWith('.d.ts'))) {
  const output = 'lib/' + source.slice(4).replace(/\.ts$/, '.js')
  if (!members.has(output)) throw Error('Missing generated package member for ' + source)
  await mkdir(new URL('.', file(output)), { recursive: true })
  await writeFile(file(output), stripTypeScriptTypes(await readFile(file(source), 'utf8')))
}

// Hash shipped bytes (including compiled code) in a stable order. Length prefixes
// delimit payloads. The generated identifier is the only self-reference excluded.
const hash = createHash('sha256').update('OpenPocket/plugin/v1\0')
for (const name of [...members].sort()) {
  if (name === release) continue
  if (!(await lstat(file(name))).isFile()) throw Error('Expected regular package file: ' + name)
  const bytes = await readFile(file(name))
  hash.update(name + '\0' + bytes.length + '\0').update(bytes)
}
const buildId = hash.digest('hex').slice(0, 20)
await writeFile(file(release), 'export const version = "' + version + '"\nexport const buildId = "' + buildId + '"\n')

for (const entry of [manifest.main, manifest.bin, ...Object.values(manifest.exports)]) {
  for (const path of typeof entry === 'string' ? [entry] : Object.values(entry)) {
    if (!members.has(path.replace(/^\.\//, ''))) throw Error('Unlisted package entry: ' + path)
  }
}
