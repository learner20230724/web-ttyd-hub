// Codex keeps older JSONL rollouts as Zstandard streams. Read only through
// the validated file handle, without creating an uncompressed disk copy.
const { createZstdDecompress } = require('node:zlib');
const { Readable } = require('node:stream');
const supportsZstd = typeof createZstdDecompress === 'function';
const BLOCK = 64 * 1024;

async function* compressedBlocks(file) {
  for (let offset = 0; ;) {
    const buffer = Buffer.allocUnsafe(BLOCK);
    const { bytesRead } = await file.read(buffer, 0, BLOCK, offset);
    if (!bytesRead) return;
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

// Keep only the last limit bytes up to end. The first transcript pass also
// measures the logical size, including concatenated frames of unknown size.
async function readZstdWindow(file, limit, end = Infinity, measure = false) {
  const decoder = createZstdDecompress({ chunkSize: BLOCK });
  const input = Readable.from(compressedBlocks(file), { objectMode: false });
  input.once('error', err => decoder.destroy(err));
  const chunks = [];
  let size = 0, kept = 0;
  try {
    for await (const block of input.pipe(decoder)) {
      if (size < end) {
        const part = block.subarray(0, end - size);
        chunks.push(part);
        kept += part.length;
        while (kept - chunks[0].length >= limit) kept -= chunks.shift().length;
      }
      size += block.length;
      if (!measure && size >= end) break;
    }
  } finally { input.destroy(); }
  const bytes = Buffer.concat(chunks, kept).subarray(-limit);
  return { bytes, start: Math.min(size, end) - bytes.length, size };
}

// Reuse the ordinary JSONL cursor and filtering logic. Keep a bounded window
// around this page and re-stream only when a record crosses its boundary.
async function zstdReader(file, offset, forward) {
  const window = 10 * 1024 * 1024;
  const margin = 512 * 1024;
  const end = offset === undefined ? Infinity : offset + (forward ? window - margin : margin);
  let range = await readZstdWindow(file, window, end, true);
  return {
    size: range.size,
    async read(buffer, at, length, position) {
      if (position < range.start || position + length > range.start + range.bytes.length) {
        range = await readZstdWindow(file, Math.max(window, length), position + length);
      }
      const start = position - range.start;
      if (start < 0 || start >= range.bytes.length) return { bytesRead: 0 };
      return { bytesRead: range.bytes.copy(buffer, at, start, start + length) };
    },
  };
}
module.exports = { supportsZstd, readZstdWindow, zstdReader };
