import { UserError } from '../shared/errors.ts'

export const MAX_MEMORY_IMAGE_BYTES = 128 * 1024
const MAX_DIMENSION = 4096
const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex')
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex')
const JPEG_FRAME = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

export interface MemoryImage {
  mediaType: 'image/png' | 'image/jpeg'
  data: string
  bytes: number
}

function boundedDimensions(width: number, height: number): boolean {
  return width > 0 && width <= MAX_DIMENSION && height > 0 && height <= MAX_DIMENSION
}

// Validate bounded raster envelopes. Image decoding stays with the configured provider.
function isPng(data: Buffer): boolean {
  if (data.length < 45 || !data.subarray(0, 8).equals(PNG_HEADER) || data.readUInt32BE(8) !== 13
    || data.toString('ascii', 12, 16) !== 'IHDR' || !data.subarray(-12).equals(PNG_END)
    || !boundedDimensions(data.readUInt32BE(16), data.readUInt32BE(20))) return false
  let foundImageData = false
  for (let offset = 33; offset + 12 <= data.length;) {
    const length = data.readUInt32BE(offset)
    const next = offset + 12 + length
    if (next > data.length) return false
    const type = data.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT' && length > 0) foundImageData = true
    if (type === 'IEND') return foundImageData && next === data.length && length === 0
    offset = next
  }
  return false
}

function isJpeg(data: Buffer): boolean {
  if (data.length < 16 || data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) return false
  let foundFrame = false
  for (let offset = 2; offset + 4 < data.length;) {
    if (data[offset++] !== 0xff) return false
    while (data[offset] === 0xff) offset++
    const marker = data[offset++]
    if (marker === undefined || offset + 2 >= data.length) return false
    const length = data.readUInt16BE(offset)
    if (length < 2 || offset + length >= data.length - 2) return false
    if (JPEG_FRAME.has(marker)) {
      if (length < 8 || !boundedDimensions(data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3))) return false
      foundFrame = true
    }
    if (marker === 0xda) return foundFrame && length >= 6
    offset += length
  }
  return false
}

export function memoryImage(path: string, bytes: Buffer): MemoryImage {
  if (bytes.length > MAX_MEMORY_IMAGE_BYTES) throw new UserError('Memory images may contain up to 128 KiB')
  const mediaType = /\.png$/i.test(path) && isPng(bytes) ? 'image/png'
    : /\.jpe?g$/i.test(path) && isJpeg(bytes) ? 'image/jpeg' : undefined
  if (!mediaType) throw new UserError('Use a valid PNG or JPEG matching the path extension, up to 4096 pixels per side')
  return { mediaType, data: bytes.toString('base64'), bytes: bytes.length }
}
