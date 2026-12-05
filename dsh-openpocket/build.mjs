// Production hosts load the resulting plain ESM, never a TypeScript loader.
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'

async function compile(source, output) {
  await mkdir(output, { recursive: true })
  const entries = await readdir(source, {withFileTypes: true})
  const expected = new Map(entries.flatMap(e => e.isDirectory() ? [[e.name, 'directory']] :
    e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') ? [[e.name.replace(/\.ts$/, '.js'), 'file']] : []))
  for (const old of await readdir(output, {withFileTypes:true})) {
    if (expected.get(old.name) !== (old.isFile() ? 'file' : old.isDirectory() ? 'directory' : 'unexpected'))
      throw Error('Unexpected generated package member. Use a clean build directory before packaging.')
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await compile(new URL(entry.name + '/', source), new URL(entry.name + '/', output))
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      const code = await readFile(new URL(entry.name, source), 'utf8')
      await writeFile(new URL(entry.name.replace(/\.ts$/, '.js'), output), stripTypeScriptTypes(code))
    }
  }
}
await compile(new URL('./src/', import.meta.url), new URL('./lib/', import.meta.url))

// Every declared package entry must resolve in the freshly built tree.
const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
for (const entry of Object.values(manifest.exports)) {
  for (const path of typeof entry === 'string' ? [entry] : Object.values(entry)) {
    await access(new URL(path, import.meta.url))
  }
}
