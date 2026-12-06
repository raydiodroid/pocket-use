import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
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

/**
 * Cross-platform opt-in saved Wi-Fi store (works identically on macOS, Windows, and Linux).
 * Stores { ssid, hasPassword, savedAt } plus an AES-256-GCM sealed password inside the local
 * plugin data directory (0700 dir / 0600 files). Never exposes the password to browser state or logs.
 */
export function createSavedWifiStore(baseDir = defaultSavedWifiDir()) {
  const filePath = join(baseDir, 'saved-wifi.json')
  const keyPath = join(baseDir, '.saved-wifi.key')
  let chain = Promise.resolve()

  async function ensureKey() {
    try {
      const hex = (await readFile(keyPath, 'utf8')).trim()
      if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex')
    } catch { /* generate fresh key below */ }
    await mkdir(baseDir, { recursive: true, mode: 0o700 })
    const key = randomBytes(32)
    const tmp = join(baseDir, `.saved-wifi-key.${process.pid}.${Date.now()}.tmp`)
    await writeFile(tmp, key.toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, keyPath)
    return key
  }

  async function readKey() {
    try {
      const hex = (await readFile(keyPath, 'utf8')).trim()
      if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex')
    } catch { /* missing */ }
    return null
  }

  async function readRecordRaw() {
    try {
      const text = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || parsed.v !== 2) return null
      if (typeof parsed.ssid !== 'string' || !validWifiSsid(parsed.ssid) || typeof parsed.hasPassword !== 'boolean') {
        return null
      }
      const savedAt = typeof parsed.savedAt === 'string' ? parsed.savedAt : ''
      const sealed = parsed.sealed && typeof parsed.sealed === 'object' ? parsed.sealed : null
      return { ssid: parsed.ssid, hasPassword: parsed.hasPassword, savedAt, sealed }
    } catch {
      return null
    }
  }

  function sealPassword(password, ssid, key) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(ssid, 'utf8'))
    const plain = Buffer.from(password, 'utf8')
    try {
      const ct = Buffer.concat([cipher.update(plain), cipher.final()])
      const tag = cipher.getAuthTag()
      return { iv: iv.toString('base64'), tag: tag.toString('base64'), ct: ct.toString('base64') }
    } finally {
      plain.fill(0)
    }
  }

  function unsealPassword(sealed, ssid, key) {
    if (!sealed || typeof sealed.iv !== 'string' || typeof sealed.tag !== 'string' || typeof sealed.ct !== 'string') {
      throw new StartupError('WIFI_SAVED_UNAVAILABLE')
    }
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'))
    decipher.setAAD(Buffer.from(ssid, 'utf8'))
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'))
    const plain = Buffer.concat([decipher.update(Buffer.from(sealed.ct, 'base64')), decipher.final()])
    try {
      if (plain.length < 1 || plain.length > 255) throw new StartupError('WIFI_SAVED_UNAVAILABLE')
      return new TextDecoder('utf-8', { fatal: true }).decode(plain)
    } finally {
      plain.fill(0)
    }
  }

  return {
    filePath,
    keyPath,
    loadMeta() {
      const next = chain.then(async () => {
        const rec = await readRecordRaw()
        return rec ? { ssid: rec.ssid, hasPassword: rec.hasPassword, savedAt: rec.savedAt } : null
      })
      chain = next.then(() => {}, () => {})
      return next
    },
    save(ssid, password, signal) {
      if (signal?.aborted) return Promise.reject(new StartupError('START_CANCELLED'))
      if (!validWifiSsid(ssid) || typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > 255) {
        return Promise.reject(new Error('Invalid Wi-Fi credentials'))
      }
      const next = chain.then(async () => {
        signal?.throwIfAborted?.()
        const hasPassword = password.length > 0
        await mkdir(baseDir, { recursive: true, mode: 0o700 })
        let sealed = null
        if (hasPassword) {
          const key = await ensureKey()
          try {
            sealed = sealPassword(password, ssid, key)
          } finally {
            key.fill(0)
          }
        }
        const record = {
          v: 2,
          ssid,
          hasPassword,
          savedAt: new Date().toISOString(),
          ...(sealed ? { sealed } : {}),
        }
        const tmp = join(baseDir, `.saved-wifi.${process.pid}.${Date.now()}.tmp`)
        await writeFile(tmp, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
        await rename(tmp, filePath)
        return { ssid: record.ssid, hasPassword: record.hasPassword, savedAt: record.savedAt }
      })
      chain = next.then(() => {}, () => {})
      return next
    },
    readPassword(ssid, signal) {
      if (signal?.aborted) return Promise.reject(new StartupError('START_CANCELLED'))
      if (!validWifiSsid(ssid)) return Promise.reject(new StartupError('WIFI_SAVED_UNAVAILABLE'))
      const next = chain.then(async () => {
        if (signal?.aborted) throw new StartupError('START_CANCELLED')
        const rec = await readRecordRaw()
        if (!rec || rec.ssid !== ssid) throw new StartupError('WIFI_SAVED_UNAVAILABLE')
        if (!rec.hasPassword) return ''
        const key = await readKey()
        if (!key) throw new StartupError('WIFI_SAVED_UNAVAILABLE')
        try {
          return unsealPassword(rec.sealed, ssid, key)
        } catch (err) {
          if (err instanceof StartupError) throw err
          throw new StartupError('WIFI_SAVED_UNAVAILABLE')
        } finally {
          key.fill(0)
        }
      })
      chain = next.then(() => {}, () => {})
      return next
    },
    clear() {
      const next = chain.then(async () => {
        for (const p of [filePath, keyPath]) {
          try { await unlink(p) } catch (err) {
            if (err?.code !== 'ENOENT') throw err
          }
        }
      })
      chain = next.then(() => {}, () => {})
      return next
    },
  }
}
