import { access, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StartupError } from '../lib/startup-diagnostics.js'
import { validWifiSsid } from '../lib/wifi-networks.js'

export function defaultSavedWifiDir(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'openpocket')
  }
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'openpocket')
}

/** Use the local platform credential store. No disk fallback.
 * File paths are retained solely to detect and remove obsolete v2 records. */
export function createSavedWifiStore(baseDir = defaultSavedWifiDir(), keychain, {legacy = true} = {}) {
  const filePath = join(baseDir, 'saved-wifi.json')
  const keyPath = join(baseDir, '.saved-wifi.key')
  const oldFiles = legacy ? [keyPath, filePath] : []
  let chain = Promise.resolve()

  function enqueue(signal, work) {
    const next = chain.then(async () => {
      try {
        signal?.throwIfAborted()
        const result = await work()
        signal?.throwIfAborted()
        return result
      } catch {
        throw new StartupError(signal?.aborted ? 'START_CANCELLED' : 'WIFI_SAVED_UNAVAILABLE')
      }
    })
    chain = next.catch(() => {})
    return next
  }

  async function removeLegacy() {
    for (const path of oldFiles) {
      try { await unlink(path) }
      catch (error) { if (error?.code !== 'ENOENT') throw error }
    }
  }

  async function request(input, signal) {
    const result = await keychain(input, signal)
    if (result?.ok !== true) throw new Error('Keychain unavailable')
    return result
  }
  function metadata(value) {
    if (!validWifiSsid(value.ssid) || typeof value.hasPassword !== 'boolean' ||
        typeof value.savedAt !== 'string' || !Number.isFinite(Date.parse(value.savedAt))) {
      throw new Error('Invalid Wi-Fi metadata')
    }
    return { ssid: value.ssid, hasPassword: value.hasPassword, savedAt: value.savedAt }
  }
  const passwordOK = password => typeof password === 'string' && Buffer.byteLength(password, 'utf8') <= 255

  return {
    filePath, keyPath,
    loadMeta() {
      return enqueue(undefined, async () => {
        for (const path of oldFiles) {
          if (await access(path).then(() => true, () => false)) {
            // Do not decrypt, auto-import or advertise the old SSID.
            return { legacy:true, ssid:'', hasPassword:false, savedAt:'' }
          }
        }
        const result = await request({ action:'metadata' })
        return result.empty === true ? null : metadata(result)
      })
    },
    save(ssid, password, signal) {
      return enqueue(signal, async () => {
        if (!validWifiSsid(ssid) || !passwordOK(password)) throw new Error()
        const saved = metadata(await request({ action:'save', ssid, password }, signal))
        if (saved.ssid !== ssid || saved.hasPassword !== (password.length > 0)) throw new Error()
        await removeLegacy()
        return saved
      })
    },
    readPassword(ssid, signal) {
      return enqueue(signal, async () => {
        if (!validWifiSsid(ssid)) throw new Error()
        const { password } = await request({ action:'password', ssid }, signal)
        if (!passwordOK(password)) throw new Error()
        return password
      })
    },
    clear() {
      return enqueue(undefined, async () => {
        await removeLegacy()
        await request({ action:'clear' })
      })
    },
  }
}
