import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { cleanPresetPoses } from '../lib/presets.js'
import { defaultSavedWifiDir } from './saved-wifi-store.mjs'

/** Data directory used before the OpenPocket -> PocketUse rename. Read only, never written. */
export function legacyPresetDir(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'OpenPocket')
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'openpocket')
}

async function readPresetFile(path) {
  const info = await lstat(path)
  if (!info.isFile() || info.size > 16384) return undefined
  const doc = JSON.parse(await readFile(path, 'utf8'))
  return doc?.v === 1 ? cleanPresetPoses(doc.presets) : undefined
}

// Serialise reads and atomic replacements, including overlapping console lifetimes.
const writers = new Map()
export function createPresetStore(baseDir = defaultSavedWifiDir(), legacyDir = baseDir === defaultSavedWifiDir() ? legacyPresetDir() : undefined) {
  const filePath = join(baseDir, 'gimbal-presets.json')
  const legacyPath = legacyDir ? join(legacyDir, 'gimbal-presets.json') : undefined
  function enqueue(work) {
    const next = (writers.get(filePath) ?? Promise.resolve()).then(work)
    const finish = () => { if (writers.get(filePath) === tail) writers.delete(filePath) }
    const tail = next.then(finish, finish)
    writers.set(filePath, tail)
    return next
  }

  return {
    filePath,
    load() {
      return enqueue(async () => {
        try {
          return await readPresetFile(filePath) ?? {}
        } catch (error) {
          // Carry the named poses over once from the pre-rename directory. The next save
          // writes the new file; the old one is left untouched.
          if (error?.code !== 'ENOENT' || !legacyPath) return {}
          try { return await readPresetFile(legacyPath) ?? {} } catch { return {} }
        }
      })
    },
    save(poses, signal) {
      const payload = JSON.stringify({ v: 1, presets: cleanPresetPoses(poses) }) + '\n'
      return enqueue(async () => {
        signal?.throwIfAborted()
        await mkdir(baseDir, { recursive: true, mode: 0o700 })
        const tmp = join(baseDir, `.gimbal-presets.${randomUUID()}.tmp`)
        const handle = await open(tmp, 'wx', 0o600)
        try {
          try {
            await handle.writeFile(payload, 'utf8')
            await handle.sync()
          } finally { await handle.close() }
          signal?.throwIfAborted()
          await rename(tmp, filePath)
        } catch (err) {
          await unlink(tmp).catch(() => {})
          throw err
        }
      })
    },
  }
}
