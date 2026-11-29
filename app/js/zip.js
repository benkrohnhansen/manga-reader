// Minimal ZIP/CBZ reader that works on a File without loading it all into memory.
// Supports stored and deflated entries, and ZIP64 archives.

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX32 = 0xffffffff;

const utf8 = new TextDecoder("utf-8");

async function view(file, start, length) {
  return new DataView(await file.slice(start, start + length).arrayBuffer());
}

const u64 = (dv, off) => Number(dv.getBigUint64(off, true));

/** Returns { entries: [{ name, method, compressedSize, size, localOffset }], file }. */
export async function openZip(file) {
  const size = file.size;
  const tailLen = Math.min(size, 22 + 0xffff);
  const tailStart = size - tailLen;
  const tail = await view(file, tailStart, tailLen);

  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a ZIP/CBZ file (no end-of-archive record found).");

  let count = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOffset = tail.getUint32(eocd + 16, true);

  if (cdOffset === MAX32 || cdSize === MAX32 || count === 0xffff) {
    const locAt = eocd - 20;
    if (locAt < 0 || tail.getUint32(locAt, true) !== SIG_EOCD64_LOCATOR) throw new Error("Broken ZIP64 archive.");
    const eocd64Offset = u64(tail, locAt + 8);
    const z = await view(file, eocd64Offset, 56);
    if (z.getUint32(0, true) !== SIG_EOCD64) throw new Error("Broken ZIP64 archive.");
    count = u64(z, 32);
    cdSize = u64(z, 40);
    cdOffset = u64(z, 48);
  }

  const cd = await view(file, cdOffset, cdSize);
  const entries = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (cd.getUint32(p, true) !== SIG_CENTRAL) throw new Error("Corrupt ZIP central directory.");
    const method = cd.getUint16(p + 10, true);
    let compressedSize = cd.getUint32(p + 20, true);
    let size = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    let localOffset = cd.getUint32(p + 42, true);
    const name = utf8.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));

    // ZIP64 extra field holds the real values for any field set to 0xFFFFFFFF, in this order.
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = cd.getUint16(e, true);
      const len = cd.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === MAX32) { size = u64(cd, q); q += 8; }
        if (compressedSize === MAX32) { compressedSize = u64(cd, q); q += 8; }
        if (localOffset === MAX32) { localOffset = u64(cd, q); q += 8; }
      }
      e += 4 + len;
    }

    if (!name.endsWith("/")) entries.push({ name, method, compressedSize, size, localOffset });
    p = extraEnd + commentLen;
  }
  return { file, entries };
}

/** Read one entry's bytes as a Blob of the given MIME type. */
export async function readEntry(zip, entry, type = "") {
  const head = await view(zip.file, entry.localOffset, 30);
  if (head.getUint32(0, true) !== SIG_LOCAL) throw new Error(`Corrupt entry: ${entry.name}`);
  const start = entry.localOffset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  const raw = zip.file.slice(start, start + entry.compressedSize);

  if (entry.method === 0) {
    // Copy the bytes so the stored Blob doesn't depend on the picked file staying accessible.
    return new Blob([await raw.arrayBuffer()], { type });
  }
  if (entry.method === 8) {
    const stream = raw.stream().pipeThrough(new DecompressionStream("deflate-raw"));
    const buf = await new Response(stream).arrayBuffer();
    return new Blob([buf], { type });
  }
  throw new Error(`Unsupported compression (method ${entry.method}) in ${entry.name}`);
}

export async function readText(zip, entry) {
  return (await readEntry(zip, entry)).text();
}
