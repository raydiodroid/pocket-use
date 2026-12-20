import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StartupError } from '../lib/startup-diagnostics.js'
import { privateAddress } from '../lib/panel-validate.js'
import { validBitrateKbps } from '../lib/stream-config.js'
import { validWifiSsid } from '../lib/wifi-networks.js'

export function defaultSavedWifiDir(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'openpocket')
  }
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'openpocket')
}

function hashSsid(ssid) {
  return createHash('sha256').update('openpocket-ssid-v1\0' + ssid, 'utf8').digest('hex')
}

function sanitizeReconnectProfile(raw, expectedSsidHash) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (raw.v !== undefined && raw.v !== 1) return null
  const deviceKey = typeof raw.deviceKey === 'string' ? raw.deviceKey.trim() : ''
  if (!deviceKey || deviceKey.length > 128 || /[\x00-\x1f\x7f]/.test(deviceKey)) return null
  const ssidHash = typeof raw.ssidHash === 'string' ? raw.ssidHash : ''
  if (!/^[a-f0-9]{64}$/.test(ssidHash) || (expectedSsidHash && ssidHash !== expectedSsidHash)) return null
  const resolution = raw.resolution
  if (resolution !== '480p' && resolution !== '720p' && resolution !== '1080p') return null
  const controlRoute = raw.controlRoute
  if (controlRoute !== 'ble' && controlRoute !== 'sta') return null
  const savedAt = typeof raw.savedAt === 'string' && Number.isFinite(Date.parse(raw.savedAt)) ? raw.savedAt : ''
  if (!savedAt) return null
  const deviceName = typeof raw.deviceName === 'string'
    ? raw.deviceName.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 64) || 'Pocket 3'
    : 'Pocket 3'
  const out = { deviceKey, deviceName, ssidHash, resolution, controlRoute, savedAt }
  if (raw.localAddress !== undefined) {
    if (!privateAddress(raw.localAddress)) return null
    out.localAddress = raw.localAddress
  }
  if (raw.publisher !== undefined) {
    if (!privateAddress(raw.publisher)) return null
    out.publisher = raw.publisher
  }
  if (raw.bitrateKbps !== undefined) {
    if (!validBitrateKbps(raw.bitrateKbps)) return null
    out.bitrateKbps = raw.bitrateKbps
  }
  if (raw.fps !== undefined) {
    if (raw.fps !== 25 && raw.fps !== 30) return null
    out.fps = raw.fps
  }
  if (raw.bitrateAdaptive !== undefined) {
    if (typeof raw.bitrateAdaptive !== 'boolean') return null
    out.bitrateAdaptive = raw.bitrateAdaptive
  }
  if (raw.copy2Sd !== undefined) {
    if (typeof raw.copy2Sd !== 'boolean') return null
    out.copy2Sd = raw.copy2Sd
  }
  if (raw.maximumDelayMs !== undefined) {
    if (typeof raw.maximumDelayMs !== 'number' || !Number.isFinite(raw.maximumDelayMs) ||
        raw.maximumDelayMs < 1 || raw.maximumDelayMs > 60000) return null
    out.maximumDelayMs = raw.maximumDelayMs
  }
  return out
}

/** Use the local platform credential store. No disk fallback for Wi-Fi secrets.
 * File paths are retained solely to detect and remove obsolete v2 records, plus one
 * non-secret single-record STA reconnect profile bound by SHA-256(ssid) and opaque deviceKey. */
export function createSavedWifiStore(baseDir = defaultSavedWifiDir(), keychain, {legacy = true} = {}) {
  const filePath = join(baseDir, 'saved-wifi.json')
  const keyPath = join(baseDir, '.saved-wifi.key')
  const reconnectFilePath = join(baseDir, 'reconnect-profile.json')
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

  async function removeReconnectFile() {
    try { await unlink(reconnectFilePath) }
    catch (error) { if (error?.code !== 'ENOENT') throw error }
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
    filePath, keyPath, reconnectFilePath,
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
        await removeReconnectFile()
        await request({ action:'clear' })
      })
    },
    loadReconnectProfile(expectedSsid) {
      return enqueue(undefined, async () => {
        if (!validWifiSsid(expectedSsid)) return null
        let text
        try { text = await readFile(reconnectFilePath, 'utf8') }
        catch (error) {
          if (error?.code === 'ENOENT') return null
          throw error
        }
        try {
          return sanitizeReconnectProfile(JSON.parse(text), hashSsid(expectedSsid))
        } catch {
          return null
        }
      })
    },
    saveReconnectProfile(ssid, profile) {
      return enqueue(undefined, async () => {
        if (!validWifiSsid(ssid)) throw new Error('Invalid Wi-Fi SSID for reconnect profile')
        const ssidHash = hashSsid(ssid)
        const clean = sanitizeReconnectProfile({
          ...profile,
          ssidHash,
          savedAt: profile?.savedAt ?? new Date().toISOString(),
        }, ssidHash)
        if (!clean) throw new Error('Invalid reconnect profile')
        // Security invariant: never persist Wi-Fi SSID, Wi-Fi password, AP mode, or multi-device history.
        // Only the single latest STA profile bound to OS-vault saved Wi-Fi via ssidHash is retained.
        const payload = JSON.stringify({ v: 1, ...clean }, null, 2) + '\n'
        await mkdir(baseDir, { recursive: true, mode: 0o700 })
        const tmp = join(baseDir, `.reconnect-profile.${randomUUID()}.tmp`)
        const handle = await open(tmp, 'wx', 0o600)
        try {
          try { await handle.writeFile(payload, 'utf8') }
          finally { await handle.close() }
          await rename(tmp, reconnectFilePath)
        } catch (error) {
          await unlink(tmp).catch(() => {})
          throw error
        }
        return clean
      })
    },
    clearReconnectProfile() {
      return enqueue(undefined, async () => {
        await removeReconnectFile()
      })
    },
  }
}
