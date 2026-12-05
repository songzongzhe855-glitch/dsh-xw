/**
 * Screenshot helpers for `screen_batch` snapshots.
 *
 * The plan runner returns screenshots as base64 data; `index.js` decides how
 * they reach the model (inline image blocks, a file path, or both). This module
 * holds the parts that must be testable without a filesystem or a Host:
 *
 *   - `pngDimensions()` reads width/height out of a PNG IHDR without decoding
 *     the pixels, so a saved file can be reported as `路径 + 尺寸`.
 *   - `dedupeSnapshotFrames()` drops CONSECUTIVE pixel-identical frames, which
 *     is what a settle/change plan actually produces when nothing moved.
 *   - `snapshotFileName()` builds one safe, stable file name for the state
 *     directory.
 *
 * @module dsh-plugin-drawers/lib/screen-shot
 */

/** PNG magic bytes. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** The byte view of a Buffer, Uint8Array, ArrayBuffer or base64 string. */
function bytesOf(input) {
  if (input === null || input === undefined) return undefined
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (typeof input === 'string' && input !== '') {
    try {
      return Buffer.from(input, 'base64')
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Read the pixel dimensions of a PNG.
 *
 * PNG puts a fixed 8-byte signature, a 4-byte length, `IHDR`, then width and
 * height as big-endian uint32. That is enough to report a saved screenshot's
 * size without loading an image decoder.
 * @param input - PNG bytes (Buffer/Uint8Array) or base64 data (as CUA returns).
 * @returns `{ width, height }`, or undefined when the bytes are not a PNG.
 */
export function pngDimensions(input) {
  const bytes = bytesOf(input)
  if (bytes === undefined || bytes.length < 24) return undefined
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) return undefined
  }
  // IHDR chunk type must be "IHDR"; invalid files are reported, not guessed.
  const type = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15])
  if (type !== 'IHDR') return undefined
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = ((view[16] << 24) | (view[17] << 16) | (view[18] << 8) | view[19]) >>> 0
  const height = ((view[20] << 24) | (view[21] << 16) | (view[22] << 8) | view[23]) >>> 0
  if (width === 0 || height === 0) return undefined
  return { width, height }
}

/**
 * Compare frame data byte-for-byte.
 *
 * The CUA tools return base64 PNG data; two captures of an unchanged screen
 * are byte-identical (same encoder, same pixels), so comparing the encoded
 * string is both exact and cheap enough for at most four snapshots.
 * @param left - first base64 payload.
 * @param right - second base64 payload.
 * @returns whether the two payloads are identical.
 */
export function sameFrame(left, right) {
  return typeof left === 'string' && typeof right === 'string' && left === right
}

/**
 * Mark CONSECUTIVE pixel-identical snapshot frames as duplicates.
 *
 * Only adjacency is collapsed: `A A B A` keeps two files (the second A is a
 * genuinely different moment after B), which is the rule the product asks for
 * ("连续两帧像素完全相同就去重只保留一张"). A run of identical frames keeps
 * the first one and points every later duplicate at it, so a report can say
 * which saved file already covers that moment.
 * @param images - snapshot entries with a base64 `data` field, in step order.
 * @returns one entry per input frame: `{ image, index, duplicateOf }`, where
 *   `duplicateOf` is the 0-based index of the kept frame it duplicates.
 */
export function dedupeSnapshotFrames(images) {
  const list = Array.isArray(images) ? images : []
  const out = []
  let keptIndex = -1
  for (const [index, image] of list.entries()) {
    const data = image !== null && typeof image === 'object' ? image.data : undefined
    if (keptIndex >= 0) {
      const kept = list[keptIndex]
      if (kept !== null && typeof kept === 'object' && sameFrame(kept.data, data)) {
        out.push({ image, index, duplicateOf: keptIndex })
        continue
      }
    }
    keptIndex = index
    out.push({ image, index, duplicateOf: undefined })
  }
  return out
}

/**
 * One filesystem-safe file name for a saved snapshot.
 * @param order - 1-based snapshot order inside the batch.
 * @param label - model-provided caption, sanitized and truncated.
 * @param extension - file extension without the dot (default `png`).
 * @returns a file name, e.g. `001-登录后首页.png`.
 */
export function snapshotFileName(order, label, extension = 'png') {
  const safeLabel = String(label ?? '')
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  const prefix = String(Math.max(0, Math.floor(Number(order) || 0))).padStart(3, '0')
  return `${prefix}-${safeLabel || 'shot'}.${extension}`
}
