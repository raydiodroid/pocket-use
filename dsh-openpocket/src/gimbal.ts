import { boundedAngle, motionLimits } from './commands.js'
import type { ApprovedCommand, Attitude, CameraControlCommand, ReadCommand } from './commands.js'

export interface Pose extends Attitude { atMs: number }
export type Motion = Exclude<ApprovedCommand, ReadCommand | CameraControlCommand>

const failures = {
  missing: 'Fresh 04/05 telemetry required',
  stale: 'Fresh 04/05 telemetry required (telemetry gap)',
  motor: 'Gimbal telemetry reports motor not ready',
  blocked: 'Gimbal telemetry reports blocked',
  limit: 'Gimbal telemetry reports a limit',
  reset: 'Gimbal telemetry reports resetting',
  busy: 'Gimbal action already in progress',
  throttle: 'Gimbal throttled',
  link: 'Selected live control link unavailable',
  write: 'Gimbal transport write failed or timed out',
  ack: 'Gimbal acknowledgement timed out',
  rejected: 'Device rejected gimbal action',
  malformed: 'Invalid gimbal acknowledgement',
  settle: 'Gimbal settling timed out',
  drift: 'New movement after settling',
} as const

export class GimbalFault extends Error {
  readonly code: keyof typeof failures
  readonly status?: number
  constructor(code: keyof typeof failures, status?: number) {
    super(failures[code])
    this.code = code
    if (typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 255) this.status = status
  }
}

/** Operator feedback is built exclusively from registered operations and bounded status bytes. */
export function manualFailure(error: unknown, command: Motion, route: 'sta'|'ble'): string {
  const channel = route === 'sta' ? 'STA UDP:9004' : 'BLE'
  const operation = command.kind === 'recenter' ? '04/4C' : '04/14'
  const retry = route === 'ble' ? '可停播后改选 STA UDP:9004 通道重试。' : '请核对发布者地址和相机状态。'
  if (!(error instanceof GimbalFault)) return '云台动作未获确认。请检查控制通道与相机状态。'
  switch (error.code) {
    case 'missing': case 'stale':
      return (error.code === 'missing' ? '未收到 04/05 云台姿态。' : '04/05 云台姿态已超过 500 毫秒。') +
        (route === 'ble' ? 'BLE 通道在直播中可能不推送姿态，请停播后改选 STA UDP:9004 通道重试。' : '请检查相机是否持续通过 STA UDP:9004 上报姿态。')
    case 'motor': return '云台电机未就绪（motor_ready=false）。请检查机身，待电机就绪后重试。'
    case 'blocked': return '04/05 报告云台堵转。请清除阻挡并核对机身状态。'
    case 'limit': return '04/05 报告云台已到限位，可向反方向转动或点击「回中」恢复。'
    case 'reset': return '云台正在复位。请等 04/05 复位标志清除后重试。'
    case 'busy': return '上一次云台动作仍在执行，请等待其完成。'
    case 'throttle': return '云台动作间隔过短，请稍后重试。'
    case 'link': return channel+' 控制通道或直播已断开。请重新建立连接。'
    case 'write': return channel+' 未确认发送 '+operation+'。'+retry
    case 'ack': return channel+' 已发送 '+operation+'，等待相机 ACK 超时。'+retry
    case 'rejected': return channel+' '+operation+' 被相机拒绝'+(error.status === undefined ? '' : '（状态 0x'+error.status.toString(16).padStart(2,'0')+'）')+'。'+retry
    case 'malformed': return channel+' '+operation+' 应答格式无法确认。'+retry
    case 'settle': return channel+' '+operation+' 已收到成功 ACK，等候 04/05 确认转稳超时。请核对实际姿态。'
    case 'drift': return '云台转稳后姿态再次变化。请等机身稳定后重试。'
  }
}

export function angleDifference(a: number, b: number): number {
  return ((a - b + 540) % 360 + 360) % 360 - 180
}

// On Pocket 3 (01.07.05.01), 04/05 payload[6] bit 1 stays 0 even when actively
// stabilizing during livestream. Enforce real fault bits (blocked/limit/resetting)
// plus ACK and post-motion 04/05 displacement verification instead.
export function unsafePose(p: Pose) {
  return p.blocked || p.limit
}

export function poseFault(p: Pose) {
  if (p.blocked) return new GimbalFault('blocked')
  if (p.limit) return new GimbalFault('limit')
}

/** Check whether starting `command` from `p` is blocked or pushing further into an active axis limit.
 * Escaping an active limit (recenter, or moving opposite the limit edge) is permitted so the gimbal never traps. */
export function motionPoseFault(p: Pose, command: Motion): GimbalFault | undefined {
  if (p.blocked) return new GimbalFault('blocked')
  if (!p.limit) return undefined
  if (command.kind === 'recenter') return undefined
  const yawLimit = p.yawLimit ?? p.limit
  const pitchLimit = p.pitchLimit ?? p.limit
  const rollLimit = p.rollLimit ?? false
  if (rollLimit) return new GimbalFault('limit')
  // Pocket 3 04/05 wire signs: left limit has yawRelativeDeg > 0 (+wireYaw pushes left);
  // top pitch limit has i16At20Deg < 0 (-wirePitch pushes up). Same sign => pushing into limit.
  if (yawLimit && command.yawDeg !== 0) {
    if (Math.abs(p.yawRelativeDeg) < 15 || command.yawDeg * p.yawRelativeDeg > 0) return new GimbalFault('limit')
  }
  if (pitchLimit && command.pitchDeg !== 0) {
    if (p.i16At20Deg === undefined || Math.abs(p.i16At20Deg) < 15 || command.pitchDeg * p.i16At20Deg > 0) {
      return new GimbalFault('limit')
    }
  }
  return undefined
}

export function posesNear(a: Pose, b: Pose) {
  return Math.abs(angleDifference(a.yawRelativeDeg, b.yawRelativeDeg)) <= motionLimits.jitterDeg &&
    Math.abs(angleDifference(a.pitchDeg, b.pitchDeg)) <= motionLimits.jitterDeg &&
    Math.abs(angleDifference(a.rollDeg, b.rollDeg)) <= motionLimits.jitterDeg
}

/** Only distinct, monotonically stamped 04/05 pushes are passed here. */
export class MotionWitness {
  private origin: Pose
  private command: Motion
  private stableSince: Pose | null = null
  private samples = 0
  private lastMs: number
  private earliest: number

  constructor(origin: Pose, command: Motion, sentAtMs: number) {
    this.origin = origin
    this.command = command
    this.lastMs = origin.atMs
    this.earliest = sentAtMs + (command.kind === 'angle'
      ? 100 * boundedAngle(command.yawDeg, command.pitchDeg, command.maxRateDps).durationTicks : 0)
  }

  observe(p: Pose): boolean {
    if (p.blocked) throw new GimbalFault('blocked')
    // If we began off-limit and hit a limit mid-move, halt this action cleanly.
    // If we began ON a limit and are moving away (recenter or opposite angle), allow the limit flag to clear.
    if (p.limit && !this.origin.limit) throw new GimbalFault('limit')
    if (p.atMs <= this.lastMs) return false
    if (p.atMs - this.lastMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
    this.lastMs = p.atMs
    // Don't count samples accrued while the 04/14 trajectory was still scheduled to run.
    if (p.atMs < this.earliest) return false
    const yaw = angleDifference(p.yawRelativeDeg, this.origin.yawRelativeDeg)
    const pitch = angleDifference(p.pitchDeg, this.origin.pitchDeg)
    const command = this.command
    let arrived: boolean
    if (command.kind === 'angle') {
      const matches = (observed: number, requested: number) => requested === 0 ?
        Math.abs(observed) <= 1.5 :
        observed * requested > 0 && Math.abs(observed - requested) <= Math.abs(requested) * 0.25
      arrived = matches(yaw, command.yawDeg) && matches(pitch, command.pitchDeg)
    } else {
      // Firmware chooses its own trajectory. Never infer a completed movement from only an ACK.
      const frontDistance = Math.abs(angleDifference(p.yawRelativeDeg, 0))
      if (command.mode === 'selfie') {
        // 04/4C FE 09 toggles 180° in both directions (forward <-> selfie).
        const startedRear = Math.abs(angleDifference(this.origin.yawRelativeDeg, 0)) >= 90
        const snapTarget = startedRear ? 0 : 180
        const relativeTarget = angleDifference(this.origin.yawRelativeDeg + 180, 0)
        const nearTarget = Math.abs(angleDifference(p.yawRelativeDeg, snapTarget)) <= 25 ||
          Math.abs(angleDifference(p.yawRelativeDeg, relativeTarget)) <= 25
        arrived = Math.abs(yaw) >= 120 && nearTarget
      } else {
        // Pocket 3 handheld gimbal reports level pitch near ±180° (inverted relative to drone gimbals at 0°).
        const flippedPitchFrame = Math.abs(this.origin.pitchDeg) > 90
        const levelRef = flippedPitchFrame ? 180 : 0
        const levelTolerance = flippedPitchFrame ? 15 : 3
        const originPitchErr = Math.abs(angleDifference(this.origin.pitchDeg, levelRef))
        const currentPitchErr = Math.abs(angleDifference(p.pitchDeg, levelRef))
        const approachedCenter = Math.abs(angleDifference(this.origin.yawRelativeDeg, 0)) - frontDistance >= 2
        const leveled = currentPitchErr <= levelTolerance && originPitchErr - currentPitchErr >= 2
        const startedAtCenter = Math.abs(angleDifference(this.origin.yawRelativeDeg, 0)) <= 3 &&
          originPitchErr <= levelTolerance
        arrived = frontDistance <= 3 && (startedAtCenter ? currentPitchErr <= levelTolerance : approachedCenter || leveled)
      }
    }
    if (!arrived || p.resetting) {
      this.stableSince = null
      this.samples = 0
      return false
    }
    if (this.stableSince === null || !posesNear(this.stableSince, p)) {
      this.stableSince = p
      this.samples = 1
      return false
    }
    this.samples++
    return this.samples >= 3 && p.atMs - this.stableSince.atMs >= motionLimits.dwellMs
  }
}
