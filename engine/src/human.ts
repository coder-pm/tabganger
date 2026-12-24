/** Numbers from 0 up to 1. */
export type Random = () => number

export interface Point {
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/** The farthest the mouse goes in one step, in CSS pixels. */
export const MAX_MOUSE_STEP = 60

const SLOWEST_KEY_MS = 120
const FASTEST_KEY_MS = 40
/** A longer text takes as long as one of this length. */
const EVEN_PACE_LENGTH = 300

const WHEEL_STEP = 100
/** From the edge of a box to the mouse that is moved off it. */
const GAP = 12
const MAX_WHEEL_STEPS = 40

/** The same seed gives the same numbers (mulberry32). */
export function seededRandom(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

export function between(low: number, high: number, random: Random): number {
  return low + (high - low) * random()
}

/**
 * The places of the mouse on its way, with both ends: a curve that starts and ends slowly. Both ends
 * must be inside the window.
 */
export function mousePath(from: Point, to: Point, window: Size, random: Random): Point[] {
  const [dx, dy] = [to.x - from.x, to.y - from.y]
  const distance = Math.hypot(dx, dy)
  if (distance < 1) return [from, to]
  const side = random() < 0.5 ? -1 : 1
  /** A point beside the straight line that pulls the curve to it. */
  const pull = (part: number): Point => {
    const bend = side * between(0.05, 0.2, random)
    return { x: from.x + dx * part - dy * bend, y: from.y + dy * part + dx * bend }
  }
  const [first, second] = [pull(between(0.2, 0.4, random)), pull(between(0.6, 0.8, random))]
  const inside = (value: number, size: number): number => Math.min(Math.max(Math.round(value), 0), size - 1)
  const at = (t: number): Point => {
    const [a, b, c, d] = [(1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t ** 2, t ** 3]
    return {
      x: inside(a * from.x + b * first.x + c * second.x + d * to.x, window.width),
      y: inside(a * from.y + b * first.y + c * second.y + d * to.y, window.height),
    }
  }
  for (let count = Math.max(3, Math.ceil(distance / 25)); ; count = Math.ceil(count * 1.3)) {
    const speeds = Array.from({ length: count }, (_, n) => (0.35 + Math.sin((Math.PI * (n + 0.5)) / count)) * between(0.7, 1.3, random))
    const total = speeds.reduce((sum, speed) => sum + speed, 0)
    let done = 0
    const middle = speeds.slice(0, -1).map((speed) => at((done += speed) / total))
    const path = [from, ...middle, to]
    if (longestStep(path) <= MAX_MOUSE_STEP) return path
  }
}

function longestStep(path: Point[]): number {
  return Math.max(...path.slice(1).map((point, n) => Math.hypot(point.x - (path[n]?.x ?? 0), point.y - (path[n]?.y ?? 0))))
}

/** Whether the point is over the box or less than the margin above or below it. */
export function isOver({ x, y }: Point, { left, top, right, bottom }: Box, margin = 0): boolean {
  return x > left - 1 && x < right + 1 && y > top - margin - 1 && y < bottom + margin + 1
}

/**
 * A point in the window close to this one and not over the box. It is beside the box if there is room,
 * because the box moves up and down with the page. Null when the box fills the window.
 */
export function pointBeside({ x, y }: Point, box: Box, window: Size, margin: number): Point | null {
  const places = [
    { x: box.right + GAP, y },
    { x: box.left - GAP, y },
    { x, y: box.bottom + margin + GAP },
    { x, y: box.top - margin - GAP },
  ].map((place) => ({ x: Math.round(place.x), y: Math.round(place.y) }))
  return places.find((place) => place.x >= 0 && place.y >= 0 && place.x < window.width && place.y < window.height) ?? null
}

/** For each key the time until the next one, in milliseconds. */
export function keyPauses(count: number, random: Random): number[] {
  const faster = Math.min(1, EVEN_PACE_LENGTH / count)
  return Array.from({ length: count }, () => between(FASTEST_KEY_MS, SLOWEST_KEY_MS, random) * faster)
}

/** Uneven turns of the wheel that add up to the distance. */
export function wheelSteps(distance: number, random: Random): number[] {
  const count = Math.min(Math.ceil(Math.abs(distance) / WHEEL_STEP), MAX_WHEEL_STEPS)
  const parts = Array.from({ length: count }, () => between(0.6, 1.4, random))
  const total = parts.reduce((sum, part) => sum + part, 0)
  let done = 0
  let turned = 0
  return parts.map((part, n) => {
    done += part
    const until = n === count - 1 ? distance : Math.round((distance * done) / total)
    const step = until - turned
    turned = until
    return step
  })
}
