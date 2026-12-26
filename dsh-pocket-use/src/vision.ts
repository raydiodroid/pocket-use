import type { Stamp, VideoFrame } from './bridge.js'

/** The host supplies frames collected outside the gimbal motion mask.
 * now and strictlyAfterMs use the receiver's monotonic clock. */
export function selectVisionFrames(frames: readonly VideoFrame[], now: Stamp,
  strictlyAfterMs: number | null, view: 'stable' | 'recent', maxReceiptAgeMs: number): VideoFrame[] {
  if (!now.epoch || !Number.isFinite(now.atMs) || !Number.isFinite(maxReceiptAgeMs) || maxReceiptAgeMs < 0
    || (strictlyAfterMs !== null && !Number.isFinite(strictlyAfterMs))) return []

  // Decoders can deliver duplicates or frames out of presentation order.
  const pictures = new Map<number, VideoFrame>()
  for (const frame of frames) {
    const { received, captureEarliestMs, ptsMs } = frame
    if (received.epoch !== now.epoch || !Number.isFinite(received.atMs) || received.atMs > now.atMs
      || now.atMs - received.atMs > maxReceiptAgeMs || !Number.isFinite(ptsMs) || !frame.jpeg.length) continue
    if (captureEarliestMs !== null && (!Number.isFinite(captureEarliestMs) || captureEarliestMs > received.atMs)) continue
    if (strictlyAfterMs !== null && (captureEarliestMs === null || captureEarliestMs <= strictlyAfterMs)) continue
    const previous = pictures.get(ptsMs)
    if (!previous || received.atMs > previous.received.atMs) pictures.set(ptsMs, frame)
  }
  return [...pictures.values()].sort((a, b) => a.ptsMs - b.ptsMs).slice(view === 'recent' ? -8 : -1)
}

/** Opaque reference resolved within DSH. The plugin never receives API keys. */
export interface VisionEndpoint {
  model: string
  credentialRef: string
  /** Permitted only for loopback endpoints explicitly configured by the operator. */
  allowAnonymous?: boolean
}

export type CaptionFrames = (endpoint: Readonly<VisionEndpoint>, frames: readonly VideoFrame[],
  signal: AbortSignal) => Promise<string>

export type VisionInput =
  | { kind: 'image'; frames: readonly VideoFrame[] }
  | { kind: 'vl-fallback'; text: string }
  | { kind: 'unavailable'; message: string }

/** Used by Services.image and Services.wake after timestamp selection.
 * The host attaches JPEGs for image, sends text for vl-fallback and surfaces unavailable in the UI. */
export async function prepareVisionInput(frames: readonly VideoFrame[], mainAcceptsImages: boolean,
  endpoint: Readonly<VisionEndpoint> | null, caption: CaptionFrames | undefined, signal: AbortSignal): Promise<VisionInput> {
  signal.throwIfAborted()
  if (!frames.length) throw new Error('等待本次连接中符合采集时序的画面。')
  if (mainAcceptsImages) return { kind: 'image', frames }
  if (!endpoint?.model.trim() || (!endpoint.credentialRef.trim() && endpoint.allowAnonymous !== true) || !caption) {
    return { kind: 'unavailable', message: '请将 DSH 主会话切换到支持图像输入的模型，或在 DSH 中配置独立视觉模型及其凭据。' }
  }
  let text: string
  try { text = (await caption(endpoint, frames, signal)).trim() }
  catch {
    signal.throwIfAborted()
    throw new Error('独立视觉模型转述失败，请检查 DSH 中的视觉模型配置。')
  }
  signal.throwIfAborted()
  if (!text) throw new Error('独立视觉模型未返回画面转述。')
  return { kind: 'vl-fallback', text }
}
