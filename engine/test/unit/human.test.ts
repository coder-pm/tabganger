import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Point } from '../../src/human.ts'
import { isOver, keyPauses, MAX_MOUSE_STEP, mousePath, pointBeside, seededRandom, wheelSteps } from '../../src/human.ts'

const WINDOW = { width: 1200, height: 800 }
const sum = (numbers: number[]): number => numbers.reduce((total, one) => total + one, 0)
const steps = (path: Point[]): number[] => path.slice(1).map((point, n) => Math.hypot(point.x - (path[n]?.x ?? 0), point.y - (path[n]?.y ?? 0)))

test('a way of the mouse keeps its ends, stays in the window and never jumps', () => {
  const ends: Array<[Point, Point]> = [
    [{ x: 0, y: 0 }, { x: 1199, y: 799 }],
    [{ x: 1199, y: 0 }, { x: 0, y: 0 }],
    [{ x: 0, y: 799 }, { x: 0, y: 3.25 }],
    [{ x: 600, y: 400 }, { x: 612.5, y: 391.75 }],
    [{ x: 5, y: 5 }, { x: 5, y: 5 }],
  ]
  for (const [from, to] of ends) {
    for (let seed = 0; seed < 200; seed++) {
      const path = mousePath(from, to, WINDOW, seededRandom(seed))
      assert.deepEqual([path[0], path.at(-1)], [from, to])
      assert.ok(path.every(({ x, y }) => x >= 0 && y >= 0 && x < WINDOW.width && y < WINDOW.height), `seed ${seed}`)
      assert.ok(Math.max(...steps(path)) <= MAX_MOUSE_STEP, `seed ${seed}`)
    }
  }
})

test('a way of the mouse is curved and uneven and depends on the seed alone', () => {
  const [from, to] = [{ x: 100, y: 100 }, { x: 900, y: 100 }]
  const way = (seed: number): Point[] => mousePath(from, to, WINDOW, seededRandom(seed))
  assert.deepEqual(way(1), way(1))
  assert.notDeepEqual(way(1), way(2))
  for (let seed = 0; seed < 50; seed++) {
    const path = way(seed)
    assert.ok(Math.max(...path.map(({ y }) => Math.abs(y - 100))) > 10)
    const lengths = steps(path)
    // Slow at both ends.
    const middle = lengths.slice(lengths.length / 3, (lengths.length * 2) / 3)
    assert.ok((lengths[0] ?? 0) < sum(middle) / middle.length)
    assert.ok((lengths.at(-1) ?? 0) < sum(middle) / middle.length)
  }
})

test('the pauses between keys have bounds and get shorter in a long text', () => {
  const total = (count: number, seed: number): number => sum(keyPauses(count, seededRandom(seed)))
  for (let seed = 0; seed < 50; seed++) {
    for (const count of [1, 20, 300]) {
      const pauses = keyPauses(count, seededRandom(seed))
      assert.equal(pauses.length, count)
      assert.ok(pauses.every((pause) => pause >= 40 && pause <= 120))
    }
    assert.ok(total(300, seed) > 20_000 && total(300, seed) < 28_000)
    assert.ok(total(5_000, seed) > 20_000 && total(5_000, seed) < 28_000)
  }
  assert.ok(Math.max(...keyPauses(5_000, seededRandom(1))) < 10)
  assert.deepEqual(keyPauses(0, seededRandom(1)), [])
  assert.deepEqual(keyPauses(9, seededRandom(7)), keyPauses(9, seededRandom(7)))
})

test('the turns of the wheel are uneven and add up', () => {
  for (const distance of [1, -1, 37, 900, -900, 100_000]) {
    const turns = wheelSteps(distance, seededRandom(distance))
    assert.equal(sum(turns), distance)
    assert.ok(turns.length <= 40 && turns.every((turn) => Math.sign(turn) === Math.sign(distance)))
  }
  assert.ok(new Set(wheelSteps(900, seededRandom(3))).size > 3)
  assert.deepEqual(wheelSteps(0, seededRandom(3)), [])
})

test('a point beside a box is in the window and off the box', () => {
  const at = { x: 300, y: 400 }
  const box = { left: 200, top: 390, right: 400, bottom: 410 }
  assert.deepEqual(pointBeside(at, box, WINDOW, 100), { x: 412, y: 400 })
  assert.deepEqual(pointBeside(at, { ...box, right: 1_195 }, WINDOW, 100), { x: 188, y: 400 })
  const wide = { ...box, left: 0, right: 1_200 }
  assert.deepEqual(pointBeside(at, wide, WINDOW, 100), { x: 300, y: 522 })
  assert.deepEqual(pointBeside(at, { ...wide, bottom: 790 }, WINDOW, 100), { x: 300, y: 278 })
  assert.equal(pointBeside(at, { ...wide, top: 0, bottom: 800 }, WINDOW, 0), null)
  assert.deepEqual([isOver(at, box), isOver({ x: 412, y: 400 }, box, 100), isOver({ x: 300, y: 480 }, box), isOver({ x: 300, y: 480 }, box, 100)], [true, false, false, true])
})
