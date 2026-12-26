import {networkInterfaces} from 'node:os'
import {directInterface, USB_PEER} from '../lib/stream-config.js'

// A subnet match is only a candidate. The selected peer still has to pass the DUML handshake.
export function usbRndisInterfaces(interfaces=networkInterfaces()) {
  const rows=privateInterfaces(interfaces)
  if (rows.some(row=>row.address===USB_PEER)) return []
  return rows.filter(({name,address})=>directInterface(address,USB_PEER) &&
    interfaces[name].some(item=>item.address===address && !item.internal &&
      (!item.netmask || item.netmask==='255.255.255.0') && (!item.cidr || item.cidr===address+'/24')))
}

export function privateInterfaces(interfaces=networkInterfaces(), includeHotspot=false) {
  const rows=[]
  for (const [name,addresses] of Object.entries(interfaces)) {
    for (const item of addresses ?? []) {
      if (item.internal || !['IPv4',4].includes(item.family)) continue
      const bytes=item.address.split('.').map(Number)
      if (bytes.length!==4 || !bytes.every(x=>Number.isInteger(x)&&x>=0&&x<=255)) continue
      const [a,b]=bytes
      if (a===10 || a===192 && b===168 || a===172 && b>=16 && b<=31) rows.push({name,address:item.address})
    }
  }
  if (includeHotspot && !rows.some(row => row.address.startsWith('172.20.10.'))) {
    rows.push({name:'bridge100',address:'172.20.10.1'})
  }
  const rank=row=>/^(utun|tun|tap|wg|vbox|vmnet)/i.test(row.name) ? 3 :
    row.address.startsWith('172.20.10.') || row.address.startsWith('192.168.2.') ? 0 : /^(en|bridge)/.test(row.name) ? 1 : 2
  return rows.sort((a,b)=>rank(a)-rank(b)||a.name.localeCompare(b.name)||a.address.localeCompare(b.address))
}
