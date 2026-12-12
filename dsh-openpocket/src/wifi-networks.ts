export interface PanelWifiNetwork {
  ssid: string
  current: boolean
  saved: true
}

export interface PanelWifiPicker {
  networks: readonly PanelWifiNetwork[]
  security: 'wpa2'|'wpa3'|'unknown'
  currentHidden: boolean
  keychainAvailable?: boolean
  autoWifiAvailable?: boolean
}

const utf8 = new TextEncoder()

export function validWifiSsid(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 32 || utf8.encode(value).length > 32) return false
  const label = value.trim()
  return label.length > 0 && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value) &&
    !/^(?:<redacted>|\(null\)|you are not associated with an (?:airport|wi-fi) network\.?)$/i.test(label)
}

/** Only the private picker response contains these names. Keep spelling and significant spaces intact. */
export function pickerNetworks(rows: readonly PanelWifiNetwork[]): PanelWifiNetwork[] {
  let current: string | undefined
  const saved = new Set<string>()
  for (const row of rows) {
    if (row?.saved !== true || !validWifiSsid(row.ssid) || typeof row.current !== 'boolean') continue
    const ssid = row.ssid
    if (row.current && current === undefined) current = ssid
    if (saved.size < 64) saved.add(ssid)
  }
  if (current !== undefined) saved.delete(current)
  const names = current === undefined ? [...saved] : [current, ...saved]
  return names.slice(0, 64).map(ssid => ({ssid, current:ssid === current, saved:true}))
}
