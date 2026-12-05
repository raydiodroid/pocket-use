/** DJI DUML wire format. Keys and payload byte order mirror tools/duml.py. */
export interface DumlFrame {
  version?: number
  sender: number
  receiver: number
  seq: number
  flags: number
  cmdSet: number
  cmdId: number
  payload: Uint8Array
}

export function crc8(bytes: Uint8Array): number {
  let crc = 0x77
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0x8c : 0)
  }
  return crc
}

export function crc16(bytes: Uint8Array): number {
  let crc = 0x3692
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0x8408 : 0)
  }
  return crc
}

function uint(n: number, max: number): number {
  if (!Number.isInteger(n) || n < 0 || n > max) throw new RangeError('DUML field out of range')
  return n
}

export function encodeDuml(f: DumlFrame): Uint8Array {
  if (!(f.payload instanceof Uint8Array) || f.payload.length > 1010) throw new RangeError('Invalid DUML payload')
  const data = new Uint8Array(13 + f.payload.length)
  const view = new DataView(data.buffer)
  data[0] = 0x55
  view.setUint16(1, data.length | (uint(f.version ?? 1, 63) << 10), true)
  data[3] = crc8(data.subarray(0, 3))
  data[4] = uint(f.sender, 255)
  data[5] = uint(f.receiver, 255)
  view.setUint16(6, uint(f.seq, 65535), true)
  data[8] = uint(f.flags, 255)
  data[9] = uint(f.cmdSet, 255)
  data[10] = uint(f.cmdId, 255)
  data.set(f.payload, 11)
  view.setUint16(data.length - 2, crc16(data.subarray(0, -2)), true)
  return data
}

export function decodeDuml(data: Uint8Array): DumlFrame {
  if (data.length < 13 || data[0] !== 0x55) throw new Error('Invalid DUML header')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const format = view.getUint16(1, true)
  if (data.length !== (format & 1023) || crc8(data.subarray(0, 3)) !== data[3] ||
      crc16(data.subarray(0, -2)) !== view.getUint16(data.length - 2, true)) {
    throw new Error('Invalid DUML length or checksum')
  }
  return { version: format >>> 10, sender: data[4], receiver: data[5], seq: view.getUint16(6, true),
    flags: data[8], cmdSet: data[9], cmdId: data[10], payload: data.slice(11, -2) }
}

/** One GATT characteristic/device/epoch per decoder. Retain at most one partial frame. */
export class DumlStream {
  private tail = new Uint8Array()

  push(chunk: Uint8Array): DumlFrame[] {
    const data = new Uint8Array(this.tail.length + chunk.length)
    data.set(this.tail)
    data.set(chunk, this.tail.length)
    const frames: DumlFrame[] = []
    let i = 0
    while (i < data.length) {
      if (data[i] !== 0x55) { i++; continue }
      if (data.length - i < 4) break
      const size = data[i + 1] | ((data[i + 2] & 3) << 8)
      if (size < 13 || data[i + 3] !== crc8(data.subarray(i, i + 3))) { i++; continue }
      if (data.length - i < size) break
      try {
        frames.push(decodeDuml(data.subarray(i, i + size)))
        i += size
      } catch { i++ }
    }
    this.tail = data.slice(i)
    return frames
  }
}
