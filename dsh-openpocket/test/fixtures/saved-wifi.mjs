import { createSavedWifiStore } from '../../native/saved-wifi-store.mjs'

/** In-memory substitute for the local Apple Keychain operation. */
export function fakeSavedWifiStore(dir) {
  let entry
  return createSavedWifiStore(dir, async request => {
    if (request.action === 'clear') {
      entry = undefined
      return {ok:true}
    }
    if (request.action === 'password') {
      return entry?.ssid === request.ssid ? {ok:true,password:entry.password} : {ok:false}
    }
    if (request.action === 'save') {
      entry = {ssid:request.ssid, password:request.password, savedAt:new Date().toISOString()}
    } else if (request.action !== 'metadata') throw new Error('Unknown keychain operation')
    return entry ? {ok:true,ssid:entry.ssid,hasPassword:entry.password.length > 0,savedAt:entry.savedAt}
      : {ok:true,empty:true}
  })
}
