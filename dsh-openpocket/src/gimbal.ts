import { boundedAngle, motionLimits } from './commands.js'
import type { ApprovedCommand, CameraControlCommand, GimbalLimitAxis, ReadCommand } from './commands.js'
import { activeLimitAxes } from './telemetry.js'
import type { Attitude } from './telemetry.js'

export interface Pose extends Attitude { atMs: number }
export type Motion = Exclude<ApprovedCommand, ReadCommand | CameraControlCommand>

export interface GimbalLimitDetail {
  axes: readonly GimbalLimitAxis[]
  yawRelativeDeg: number
  pitchDeg: number
  rollDeg: number
  requested?: { yawDeg: number; pitchDeg: number; rollDeg: number }
  moved?: { yawDeg: number; pitchDeg: number; rollDeg: number }
  guidance: string
}

const round1 = (value: number) => {
  const rounded = Math.round(value * 10) / 10
  return rounded === 0 ? 0 : rounded
}

export function levelPitchDeg(p: Pick<Attitude, 'pitchDeg' | 'i16At20Deg'>): number {
  const raw = p.i16At20Deg !== undefined ? round1(-p.i16At20Deg) : round1(p.pitchDeg)
  return raw === 0 ? 0 : raw
}

const failures = {
  missing: 'Fresh 04/05 telemetry required',
  stale: 'Fresh 04/05 telemetry required (telemetry gap)',
  motor: 'Gimbal telemetry reports motor not ready',
  blocked: 'Gimbal telemetry reports blocked',
  limit: 'Gimbal telemetry reports a limit',
  reset: 'Gimbal telemetry reports resetting',
  busy: 'Gimbal action already in progress',
  brake: 'Brake unconfirmed. Retry pocket_stop_gimbal before requesting motion.',
  throttle: 'Gimbal throttled',
  link: 'Selected live control link unavailable',
  write: 'Gimbal transport write failed or timed out',
  ack: 'Gimbal acknowledgement timed out',
  rejected: 'Device rejected gimbal action',
  malformed: 'Invalid gimbal acknowledgement',
  settle: 'Gimbal settling timed out',
  drift: 'New movement after settling',
} as const

type MotionPose = { atMs: number; yawRelativeDeg: number; pitchDeg: number; rollDeg: number }
export interface MotionReceipt {
  outcome: 'partial'
  code: 'drift'
  movementApplied: true | null
  settledOnce: true
  frameStatus: 'unconfirmed'
  retryMotion: false
  reason: 'resetting' | 'outside_target' | 'pose_changed'
  atSettle: MotionPose
  lastObserved: MotionPose
  guidance: string
}

export class GimbalFault extends Error {
  readonly code: keyof typeof failures
  readonly status?: number
  readonly limitDetail?: GimbalLimitDetail
  readonly motionReceipt?: MotionReceipt
  constructor(
    code: keyof typeof failures,
    status?: number,
    detail?: { message?: string; limitDetail?: GimbalLimitDetail; motionReceipt?: MotionReceipt },
  ) {
    super(detail?.message ?? failures[code])
    this.code = code
    if (typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 255) this.status = status
    if (detail?.limitDetail) this.limitDetail = detail.limitDetail
    if (detail?.motionReceipt) this.motionReceipt = detail.motionReceipt
  }
}

export interface MotionContext {
  origin: Pose
  requested?: { yawDeg: number; pitchDeg: number; rollDeg: number }
  acknowledged?: boolean
}

// Report evidence from this operation only. An ACK, a later status lookup or
// a target inside the no-op tolerance alone cannot prove physical movement.
export function driftFault(ctx: MotionContext | undefined, settled: Pose, next: Pose, outsideTarget = false) {
  if (!ctx?.requested) return new GimbalFault('drift')
  const { origin, requested: req } = ctx
  const distance = Math.hypot(req.yawDeg, req.pitchDeg, req.rollDeg)
  const forward = distance > 0 ? (
    yawDeltaWithinTravel(settled.yawRelativeDeg, origin.yawRelativeDeg) * req.yawDeg +
    (levelPitchDeg(settled) - levelPitchDeg(origin)) * req.pitchDeg +
    angleDifference(settled.rollDeg, origin.rollDeg) * req.rollDeg
  ) / distance : 0
  const observed = !!ctx.acknowledged && forward > motionLimits.jitterDeg + 1e-9
  const sample = (p: Pose): MotionPose => ({
    atMs: p.atMs, yawRelativeDeg: round1(normalizeYawTravel(p.yawRelativeDeg)),
    pitchDeg: levelPitchDeg(p), rollDeg: round1(p.rollDeg),
  })
  const guidance = (observed ? 'Movement observed.' : 'Movement not independently confirmed.') +
    ' Pose changed after settling. No verified image. Do not repeat the motion. Check pocket_status and use pocket_look once stable.'
  return new GimbalFault('drift', undefined, { motionReceipt: {
    outcome: 'partial', code: 'drift', movementApplied: observed ? true : null,
    settledOnce: true, frameStatus: 'unconfirmed', retryMotion: false,
    reason: next.resetting ? 'resetting' : outsideTarget ? 'outside_target' : 'pose_changed',
    atSettle: sample(settled), lastObserved: sample(next), guidance,
  } })
}

export function makeLimitFault(
  p: Pose,
  requested?: { yawDeg: number; pitchDeg: number; rollDeg: number },
  origin?: Pose,
): GimbalFault {
  const axes = activeLimitAxes(p)
  const yawRelativeDeg = round1(normalizeYawTravel(p.yawRelativeDeg))
  const pitchDeg = levelPitchDeg(p)
  const rollDeg = round1(p.rollDeg)
  const moved = origin
    ? {
        yawDeg: round1(yawDeltaWithinTravel(p.yawRelativeDeg, origin.yawRelativeDeg)),
        pitchDeg: round1(pitchDeg - levelPitchDeg(origin)),
        rollDeg: round1(angleDifference(p.rollDeg, origin.rollDeg)),
      }
    : undefined
  const hints: string[] = []
  if (axes.includes('yaw')) {
    hints.push(yawRelativeDeg >= 0
      ? 'yaw 已到左侧机械限位（可向右退回：pocket_move_gimbal 用正值 +yaw_delta_deg，或设更小的 target_yaw_relative_deg）'
      : 'yaw 已到右侧机械限位（可向左退回：pocket_move_gimbal 用负值 -yaw_delta_deg，或设更大的 target_yaw_relative_deg）')
  }
  if (axes.includes('pitch')) {
    hints.push(pitchDeg >= 0
      ? 'pitch 已到上仰机械限位（可向下俯退回：pocket_move_gimbal 用负值 -pitch_delta_deg，或设更小的 target_pitch_deg）'
      : 'pitch 已到下俯机械限位（可向上仰退回：pocket_move_gimbal 用正值 +pitch_delta_deg，或设更大的 target_pitch_deg）')
  }
  if (axes.includes('roll')) {
    hints.push(rollDeg >= 0
      ? 'roll 已到正限位（可向负方向 -roll_delta_deg 退回）'
      : 'roll 已到负限位（可向正方向 +roll_delta_deg 退回）')
  }
  const guidance = (hints.length ? hints.join('；') + '。' : '云台已触发机械限位。') +
    'Pocket 3 已自动停转保护，可向反方向转动、调用 pocket_recenter 或 pocket_look。'
  const axesLabel = axes.length ? axes.join('+') : 'unspecified'
  const movedSummary = moved
    ? ` (moved yaw=${moved.yawDeg}°, pitch=${moved.pitchDeg}°, roll=${moved.rollDeg}°)`
    : ''
  return new GimbalFault('limit', undefined, {
    message: `${failures.limit} [axes=${axesLabel}; pose yawRel=${yawRelativeDeg}°, pitch=${pitchDeg}°, roll=${rollDeg}°${movedSummary}; ${guidance}]`,
    limitDetail: {
      axes,
      yawRelativeDeg,
      pitchDeg,
      rollDeg,
      ...(requested ? { requested } : {}),
      ...(moved ? { moved } : {}),
      guidance,
    },
  })
}

/** Operator feedback is built exclusively from registered operations and bounded status bytes. */
export function manualFailure(error: unknown, command: Motion, route: 'sta'|'ble'): string {
  const channel = route === 'sta' ? 'STA UDP:9004' : 'BLE'
  const operation = command.kind === 'recenter' ? '04/4C' : command.kind === 'gimbalVelocity' ? '04/0C' : '04/14'
  const retry = route === 'ble' ? '可停播后改选 STA UDP:9004 通道重试。' : '请核对发布者地址和相机状态。'
  if (!(error instanceof GimbalFault)) return '云台动作未获确认。请检查控制通道与相机状态。'
  switch (error.code) {
    case 'missing': case 'stale':
      return (error.code === 'missing' ? '未收到 04/05 云台姿态。' : '04/05 云台姿态已超过 500 毫秒。') +
        (route === 'ble' ? 'BLE 通道在直播中可能不推送姿态，请停播后改选 STA UDP:9004 通道重试。' : '请检查相机是否持续通过 STA UDP:9004 上报姿态。')
    case 'motor': return '云台电机未就绪（motor_ready=false）。请检查机身，待电机就绪后重试。'
    case 'blocked': return '04/05 报告云台堵转。请清除阻挡并核对机身状态。'
    case 'limit': {
      const detail = error.limitDetail
      if (detail) {
        const axisNames = detail.axes.map(a => a === 'yaw' ? '水平(yaw)' : a === 'pitch' ? '俯仰(pitch)' : '横滚(roll)').join('、')
        return `04/05 报告${axisNames || '云台'}已到达物理限位（当前 yaw=${detail.yawRelativeDeg}°, pitch=${detail.pitchDeg}°, roll=${detail.rollDeg}°），机身已自动保护停转，可向反方向转动或点击「回中」恢复。`
      }
      return '04/05 报告云台已到限位，可向反方向转动或点击「回中」恢复。'
    }
    case 'reset': return '云台正在复位。请等 04/05 复位标志清除后重试。'
    case 'busy': return '上一次云台动作仍在执行，请等待其完成。'
    case 'brake': return '云台制动未确认，请先重试停止。'
    case 'throttle': return '云台动作间隔过短，请稍后重试。'
    case 'link': return channel+' 控制通道或直播已断开。请重新建立连接。'
    case 'write': return channel+' 未确认发送 '+operation+'。'+retry
    case 'ack': return channel+' 已发送 '+operation+'，等待相机 ACK 超时。'+retry
    case 'rejected': return channel+' '+operation+' 被相机拒绝'+(error.status === undefined ? '' : '（状态 0x'+error.status.toString(16).padStart(2,'0')+'）')+'。'+retry
    case 'malformed': return channel+' '+operation+' 应答格式无法确认。'+retry
    case 'settle': return channel+' '+operation+' 已收到成功 ACK，等候 04/05 确认转稳超时。请核对实际姿态。'
    case 'drift': return '云台曾转稳，随后姿态又发生变化。请先核对姿态，待稳定后重新取景，勿直接重复移动。'
  }
}

export function angleDifference(a: number, b: number): number {
  return ((a - b + 540) % 360 + 360) % 360 - 180
}

/** Pocket 3 physical pan travel relative to handle is [-235°, +58°], with an impassable
 * mechanical dead-zone across (+58°, +125°). Unwrap angles > +110° (inside the dead-zone,
 * leaving 52° past +58° and 15° past -235°/raw +125°) into (-250°, -180°]. */
export function normalizeYawTravel(deg: number): number {
  if (deg <= -180 && deg >= -250) return deg
  const v = ((deg + 180) % 360 + 360) % 360 - 180
  return v > 110 ? v - 360 : v
}

export function yawDeltaWithinTravel(targetYawRel: number, currentYawRel: number): number {
  return normalizeYawTravel(targetYawRel) - normalizeYawTravel(currentYawRel)
}

/** Check whether starting `command` from `p` is blocked or pushing further into an active axis limit.
 * Escaping an active limit (recenter, or moving opposite the limit edge) is permitted so the gimbal never traps. */
export function motionPoseFault(p: Pose, command: Motion): GimbalFault | undefined {
  if (p.blocked) return new GimbalFault('blocked')
  if (!p.limit) return undefined
  if (command.kind === 'recenter') return undefined
  const req = command.kind === 'angle'
    ? { yawDeg: command.yawDeg, pitchDeg: command.pitchDeg, rollDeg: command.rollDeg ?? 0 }
    : command.kind === 'gimbalVelocity' && command.enable
      ? { yawDeg: command.yawDps, pitchDeg: command.pitchDps, rollDeg: command.rollDps ?? 0 }
      : { yawDeg: 0, pitchDeg: 0, rollDeg: 0 }
  if (req.yawDeg === 0 && req.pitchDeg === 0 && req.rollDeg === 0) return undefined
  const yawLimit = p.yawLimit ?? p.limit
  const pitchLimit = p.pitchLimit ?? p.limit
  const rollLimit = p.rollLimit ?? false
  // Pocket 3 04/05 sign conventions: unwrapped yawRelativeDeg in [-235°, +58°] (>0 at left stop, <0 at right stop);
  // levelPitchDeg (-i16@20 when present) > 0 when tilted up; rollDeg follows +roll.
  if (yawLimit && req.yawDeg !== 0) {
    const yawRel = normalizeYawTravel(p.yawRelativeDeg)
    if (Math.abs(yawRel) < 15 || req.yawDeg * yawRel > 0) return makeLimitFault(p, req)
  }
  if (pitchLimit && req.pitchDeg !== 0) {
    const pitch = levelPitchDeg(p)
    if (Math.abs(pitch) < 15 || req.pitchDeg * pitch > 0) return makeLimitFault(p, req)
  }
  if (rollLimit && req.rollDeg !== 0) {
    if (Math.abs(p.rollDeg) < 5 || req.rollDeg * p.rollDeg > 0) return makeLimitFault(p, req)
  }
  return undefined
}

export function posesNear(a: Pose, b: Pose) {
  return Math.abs(angleDifference(a.yawRelativeDeg, b.yawRelativeDeg)) <= motionLimits.jitterDeg &&
    Math.abs(angleDifference(levelPitchDeg(a), levelPitchDeg(b))) <= motionLimits.jitterDeg &&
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
  private initialLimits: { yaw: boolean; pitch: boolean; roll: boolean; any: boolean }

  constructor(origin: Pose, command: Motion, sentAtMs: number) {
    this.origin = origin
    this.command = command
    this.lastMs = origin.atMs
    this.initialLimits = {
      yaw: Boolean(origin.yawLimit),
      pitch: Boolean(origin.pitchLimit),
      roll: Boolean(origin.rollLimit),
      any: Boolean(origin.limit),
    }
    this.earliest = sentAtMs + (command.kind === 'angle'
      ? 100 * boundedAngle(command.yawDeg, command.pitchDeg, command.maxRateDps, command.rollDeg ?? 0).durationTicks : 0)
  }

  observe(p: Pose): boolean {
    if (p.blocked) throw new GimbalFault('blocked')
    // Track per-axis initial limits so hitting a second axis limit mid-move always aborts immediately.
    if (!p.yawLimit) this.initialLimits.yaw = false
    if (!p.pitchLimit) this.initialLimits.pitch = false
    if (!p.rollLimit) this.initialLimits.roll = false
    if (!p.limit) this.initialLimits.any = false
    const newAxisLimit = (p.yawLimit && !this.initialLimits.yaw) ||
      (p.pitchLimit && !this.initialLimits.pitch) ||
      (p.rollLimit && !this.initialLimits.roll) ||
      (p.limit && !p.yawLimit && !p.pitchLimit && !p.rollLimit && !this.initialLimits.any)
    if (newAxisLimit) {
      const req = this.command.kind === 'angle'
        ? { yawDeg: this.command.yawDeg, pitchDeg: this.command.pitchDeg, rollDeg: this.command.rollDeg ?? 0 }
        : undefined
      throw makeLimitFault(p, req, this.origin)
    }
    if (p.atMs <= this.lastMs) return false
    if (p.atMs - this.lastMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
    this.lastMs = p.atMs
    // Don't count samples accrued while the 04/14 trajectory was still scheduled to run.
    if (p.atMs < this.earliest) return false
    const yaw = angleDifference(p.yawRelativeDeg, this.origin.yawRelativeDeg)
    const pitch = angleDifference(levelPitchDeg(p), levelPitchDeg(this.origin))
    const roll = angleDifference(p.rollDeg, this.origin.rollDeg)
    const command = this.command
    let arrived: boolean
    if (command.kind === 'angle') {
      const matches = (observed: number, requested: number) => requested === 0 ?
        Math.abs(observed) <= 1.5 :
        observed * requested > 0 && Math.abs(observed - requested) <= Math.abs(requested) * 0.25
      const reqRoll = command.rollDeg ?? 0
      arrived = matches(yaw, command.yawDeg) && matches(pitch, command.pitchDeg) &&
        (reqRoll === 0 || matches(roll, reqRoll))
    } else if (command.kind === 'recenter') {
      // Firmware chooses its own trajectory. Never infer a completed movement from only an ACK.
      const frontDistance = Math.abs(angleDifference(p.yawRelativeDeg, 0))
      const originYawDist = Math.abs(angleDifference(this.origin.yawRelativeDeg, 0))
      const flippedPitchFrame = this.origin.i16At20Deg === undefined && Math.abs(this.origin.pitchDeg) > 90
      const levelRef = flippedPitchFrame ? 180 : 0
      const levelTolerance = flippedPitchFrame ? 15 : 3
      const originPitchVal = this.origin.i16At20Deg !== undefined ? levelPitchDeg(this.origin) : this.origin.pitchDeg
      const currentPitchVal = p.i16At20Deg !== undefined ? levelPitchDeg(p) : p.pitchDeg
      const originPitchErr = Math.abs(angleDifference(originPitchVal, levelRef))
      const currentPitchErr = Math.abs(angleDifference(currentPitchVal, levelRef))
      const approachedCenter = originYawDist - frontDistance >= 2
      const yawOk = frontDistance <= 3 && (originYawDist <= 3 || approachedCenter)
      const pitchOk = currentPitchErr <= levelTolerance &&
        (originPitchErr <= levelTolerance || originPitchErr - currentPitchErr >= 2)
      if (command.mode === 'selfie') {
        // 04/4C FE 09 toggles 180° in both directions (forward <-> selfie).
        const startedRear = originYawDist >= 90
        const snapTarget = startedRear ? 0 : 180
        const relativeTarget = angleDifference(this.origin.yawRelativeDeg + 180, 0)
        const nearTarget = Math.abs(angleDifference(p.yawRelativeDeg, snapTarget)) <= 25 ||
          Math.abs(angleDifference(p.yawRelativeDeg, relativeTarget)) <= 25
        const minTravel = startedRear ? Math.max(60, originYawDist - 25) : 120
        arrived = Math.abs(yaw) >= minTravel && nearTarget
      } else if (command.mode === 'yaw_only') {
        arrived = yawOk
      } else if (command.mode === 'pitch_only') {
        arrived = pitchOk
      } else if (command.mode === 'roll_only') {
        const originRollErr = Math.abs(this.origin.rollDeg)
        const currentRollErr = Math.abs(p.rollDeg)
        arrived = currentRollErr <= 3 && (originRollErr <= 3 || originRollErr - currentRollErr >= 2)
      } else {
        const startedAtCenter = originYawDist <= 3 && originPitchErr <= levelTolerance
        arrived = frontDistance <= 3 && currentPitchErr <= levelTolerance &&
          (startedAtCenter || approachedCenter || originPitchErr - currentPitchErr >= 2)
      }
    } else {
      arrived = true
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
