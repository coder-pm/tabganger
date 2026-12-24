import assert from 'node:assert/strict'
import { crc32, deflateSync, inflateSync } from 'node:zlib'

/** Pixels without any filter, row after row. */
export interface Pixels {
  width: number
  height: number
  /** 3 for RGB and 4 for RGBA. */
  channels: number
  bytes: Buffer
}

/** The value a filter takes away from a byte, from its neighbours on the left, above and above left. */
function predicted(filter: number, left: number, up: number, corner: number): number {
  switch (filter) {
    case 0:
      return 0
    case 1:
      return left
    case 2:
      return up
    case 3:
      return (left + up) >> 1
    case 4: {
      const [toLeft, toUp, toCorner] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)]
      if (toLeft <= toUp && toLeft <= toCorner) return left
      return toUp <= toCorner ? up : corner
    }
  }
  throw new Error(`no filter has the number ${filter}`)
}

export function decodePng(file: Buffer): Pixels {
  assert.equal(file.toString('latin1', 0, 8), '\x89PNG\r\n\x1a\n')
  const chunks: Array<{ type: string; body: Buffer }> = []
  for (let at = 8; at < file.length; ) {
    const end = at + 12 + file.readUInt32BE(at)
    assert.ok(end <= file.length, 'a chunk is longer than the file')
    assert.equal(crc32(file.subarray(at + 4, end - 4)), file.readUInt32BE(end - 4), 'the checksum of a chunk')
    chunks.push({ type: file.toString('latin1', at + 4, at + 8), body: file.subarray(at + 8, end - 4) })
    at = end
  }
  assert.equal(chunks[0]?.type, 'IHDR')
  assert.equal(chunks.at(-1)?.type, 'IEND')
  const header = chunks[0].body
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)]
  assert.deepEqual([header[8], header[10], header[11], header[12]], [8, 0, 0, 0])
  const channels = header[9] === 6 ? 4 : 3
  const data = inflateSync(Buffer.concat(chunks.filter(({ type }) => type === 'IDAT').map(({ body }) => body)))
  const row = width * channels
  assert.equal(data.length, (row + 1) * height, 'the number of pixels fits the header')
  const bytes = Buffer.alloc(row * height)
  for (let y = 0; y < height; y++) {
    const filter = data[y * (row + 1)] ?? 0
    for (let x = 0; x < row; x++) {
      const at = y * row + x
      const left = x < channels ? 0 : (bytes[at - channels] ?? 0)
      const up = y === 0 ? 0 : (bytes[at - row] ?? 0)
      const corner = x < channels || y === 0 ? 0 : (bytes[at - row - channels] ?? 0)
      bytes[at] = (data[y * (row + 1) + 1 + x] ?? 0) + predicted(filter, left, up, corner)
    }
  }
  return { width, height, channels, bytes }
}

function chunk(type: string, body: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), body])
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
  length.writeUInt32BE(body.length)
  sum.writeUInt32BE(crc32(typed))
  return Buffer.concat([length, typed, sum])
}

/** Writes a PNG with one filter for all rows. `extra` is a chunk of its own before the pixels. */
export function encodePng({ width, height, channels, bytes }: Pixels, filter: number, extra?: Buffer): Buffer {
  const row = width * channels
  const data = Buffer.alloc((row + 1) * height)
  for (let y = 0; y < height; y++) {
    data[y * (row + 1)] = filter
    for (let x = 0; x < row; x++) {
      const at = y * row + x
      const left = x < channels ? 0 : (bytes[at - channels] ?? 0)
      const up = y === 0 ? 0 : (bytes[at - row] ?? 0)
      const corner = x < channels || y === 0 ? 0 : (bytes[at - row - channels] ?? 0)
      data[y * (row + 1) + 1 + x] = (bytes[at] ?? 0) - predicted(filter, left, up, corner)
    }
  }
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, channels === 4 ? 6 : 2, 0, 0, 0])
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  const packed = deflateSync(data)
  const half = packed.length >> 1
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    ...(extra ? [chunk('tEXt', extra)] : []),
    // Browsers write more than one of these.
    chunk('IDAT', packed.subarray(0, half)),
    chunk('IDAT', packed.subarray(half)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

export function pixel({ width, height, channels, bytes }: Pixels, x: number, y: number): string {
  assert.ok(x >= 0 && x < width && y >= 0 && y < height, `the pixel ${x},${y} is outside of the picture`)
  const at = (y * width + x) * channels
  return [...bytes.subarray(at, at + 3)].join()
}

/** The runs of rows that have this colour in one column, as [first row, number of rows]. */
export function runs(image: Pixels, x: number, colour: string): Array<[number, number]> {
  const found: Array<[number, number]> = []
  for (let y = 0; y < image.height; y++) {
    if (pixel(image, x, y) !== colour) continue
    const last = found.at(-1)
    if (last && last[0] + last[1] === y) last[1]++
    else found.push([y, 1])
  }
  return found
}
