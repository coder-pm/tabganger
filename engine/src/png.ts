import type { FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { crc32, createDeflate, createInflate } from 'node:zlib'

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const HEADER_LENGTH = 13
/** Bytes per pixel for the two colour types that browsers write: RGB and RGBA. */
const PIXEL_BYTES: Record<number, number> = { 2: 3, 6: 4 }

interface Image {
  width: number
  height: number
  pixelBytes: number
  /** The body of the first chunk. */
  header: Buffer
  /** Whole chunks between the header and the pixels, for example a colour profile. */
  extras: Buffer[]
  /** The compressed pixels. */
  data: Buffer
}

/**
 * Joins PNG images of one width into one, from top to bottom, and writes it to an empty file. Each
 * image is asked for when the one before it is written, and its rows pass through in small parts.
 */
export async function joinPngs(
  images: AsyncIterable<Buffer>,
  file: FileHandle,
): Promise<{ width: number; height: number; size: number }> {
  let first: Image | undefined
  let height = 0

  async function* rows(): AsyncGenerator<Buffer> {
    for await (const bytes of images) {
      const image = readPng(bytes)
      first ??= image
      if (image.width !== first.width || image.pixelBytes !== first.pixelBytes) {
        throw new Error('the images differ in width or colour type')
      }
      yield* filteredRows(image)
      height += image.height
    }
  }
  // Nothing comes out of the compressor before the first image has gone in.
  async function* chunks(parts: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    let started = false
    for await (const part of parts) {
      if (!started && first) yield Buffer.concat([start(first, first.height), ...first.extras])
      started = true
      yield chunk('IDAT', part)
    }
    yield chunk('IEND', Buffer.alloc(0))
  }

  // A stream on the file would keep it from being closed later.
  await pipeline(rows, createDeflate(), chunks, (parts: AsyncIterable<Buffer>) => file.writeFile(parts))
  if (!first) throw new Error('there are no images to join')
  // The height is known only now.
  await file.write(start(first, height), 0, undefined, 0)
  return { width: first.width, height, size: (await file.stat()).size }
}

function start({ header }: Image, height: number): Buffer {
  const body = Buffer.from(header)
  body.writeUInt32BE(height, 4)
  return Buffer.concat([SIGNATURE, chunk('IHDR', body)])
}

function chunk(type: string, body: Buffer): Buffer {
  const result = Buffer.alloc(body.length + 12)
  result.writeUInt32BE(body.length, 0)
  result.write(type, 4, 'latin1')
  body.copy(result, 8)
  result.writeUInt32BE(crc32(result.subarray(4, -4)), body.length + 8)
  return result
}

function readPng(file: Buffer): Image {
  if (!file.subarray(0, SIGNATURE.length).equals(SIGNATURE)) throw damaged()
  let header: Buffer | undefined
  const extras: Buffer[] = []
  const data: Buffer[] = []
  for (let at = SIGNATURE.length, type = ''; type !== 'IEND'; ) {
    if (at + 12 > file.length) throw damaged()
    const end = at + 12 + file.readUInt32BE(at)
    if (end > file.length) throw damaged()
    if (crc32(file.subarray(at + 4, end - 4)) !== file.readUInt32BE(end - 4)) throw damaged()
    type = file.toString('latin1', at + 4, at + 8)
    const body = file.subarray(at + 8, end - 4)
    if (type === 'IHDR') header = body
    else if (type === 'IDAT') data.push(body)
    else if (data.length === 0) extras.push(file.subarray(at, end))
    at = end
  }
  if (header?.length !== HEADER_LENGTH) throw damaged()
  const [depth, colourType = -1, , , interlaced] = header.subarray(8)
  const pixelBytes = PIXEL_BYTES[colourType]
  if (depth !== 8 || !pixelBytes || interlaced !== 0) throw new Error('the image has a format the engine does not read')
  return {
    width: header.readUInt32BE(0),
    height: header.readUInt32BE(4),
    pixelBytes,
    header,
    extras,
    data: Buffer.concat(data),
  }
}

/** The rows as the file has them: one byte with the number of the filter, then the filtered pixels. */
async function* filteredRows({ width, height, pixelBytes, data }: Image): AsyncGenerator<Buffer> {
  const rowLength = width * pixelBytes + 1
  const inflate = createInflate()
  inflate.end(data)
  // A filter stores a row as its difference to the row above. In the joined image that is so for
  // every row but the first, which gets another row above it.
  let top: Buffer | null = Buffer.alloc(0)
  let length = 0
  for await (const part of inflate as AsyncIterable<Buffer>) {
    length += part.length
    if (top === null) {
      yield part
      continue
    }
    top = Buffer.concat([top, part])
    if (top.length < rowLength) continue
    detachRow(top.subarray(0, rowLength), pixelBytes)
    yield top
    top = null
  }
  if (length !== rowLength * height) throw damaged()
}

/** Changes a filtered row that has no row above it, so that it means the same below any other. */
function detachRow(row: Buffer, pixelBytes: number): void {
  const filter = row[0] ?? 0
  // Without a row above, Up stores the pixels as they are and Paeth is the same as Sub.
  if (filter === 2) row[0] = 0
  else if (filter === 4) row[0] = 1
  else if (filter === 3) {
    // Average, here of the pixel on the left and nothing.
    row[0] = 0
    for (let at = 1 + pixelBytes; at < row.length; at++) {
      row[at] = (row[at] ?? 0) + ((row[at - pixelBytes] ?? 0) >> 1)
    }
  } else if (filter > 4) throw damaged()
}

function damaged(): Error {
  return new Error('the image is damaged')
}
