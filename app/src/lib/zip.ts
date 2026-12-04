/**
 * A small ZIP writer: files stored as they are (method 0, no compression), UTF-8 names, no ZIP64 (so under
 * 4 GB in all, far more than annotation files need). Used by "Download All Annotations" in the web build.
 * Also the CRC-32 that ZIP and PNG share.
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (IEEE 802.3, as ZIP and PNG use): crc32("123456789") = 0xcbf43926 */
export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const v of b) c = CRC_TABLE[(c ^ v) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipFile {
  /** path inside the archive ("VMS104.ndpi.ndpa"); "/" separates folders */
  name: string;
  data: Uint8Array | string;
}

/** MS-DOS date and time (local time, 2-second steps, from 1980) */
function dosTime(d: Date): { time: number; date: number } {
  const y = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** a ZIP archive holding `files`, uncompressed, each dated `modified` */
export function zipStore(files: ZipFile[], modified: Date = new Date()): Uint8Array {
  const enc = new TextEncoder();
  const { time, date } = dosTime(modified);
  const entries = files.map((f) => {
    const name = enc.encode(f.name);
    const data = typeof f.data === "string" ? enc.encode(f.data) : f.data;
    if (name.length > 0xffff) throw new Error(`file name too long: ${f.name}`);
    return { name, data, crc: crc32(data) };
  });
  const localSize = entries.reduce((n, e) => n + 30 + e.name.length + e.data.length, 0);
  const centralSize = entries.reduce((n, e) => n + 46 + e.name.length, 0);
  if (localSize + centralSize + 22 > 0xffffffff || entries.length > 0xffff) throw new Error("too much for a ZIP without ZIP64");
  const out = new Uint8Array(localSize + centralSize + 22);
  const dv = new DataView(out.buffer);
  const FLAGS = 0x0800; // bit 11: names are UTF-8
  let o = 0;
  const offsets: number[] = [];
  for (const e of entries) {
    offsets.push(o);
    dv.setUint32(o, 0x04034b50, true);
    dv.setUint16(o + 4, 10, true); // version needed: 1.0 (stored)
    dv.setUint16(o + 6, FLAGS, true);
    dv.setUint16(o + 8, 0, true); // method: stored
    dv.setUint16(o + 10, time, true);
    dv.setUint16(o + 12, date, true);
    dv.setUint32(o + 14, e.crc, true);
    dv.setUint32(o + 18, e.data.length, true); // compressed size
    dv.setUint32(o + 22, e.data.length, true); // uncompressed size
    dv.setUint16(o + 26, e.name.length, true);
    dv.setUint16(o + 28, 0, true); // extra field length
    out.set(e.name, o + 30);
    out.set(e.data, o + 30 + e.name.length);
    o += 30 + e.name.length + e.data.length;
  }
  const centralStart = o;
  entries.forEach((e, i) => {
    dv.setUint32(o, 0x02014b50, true);
    dv.setUint16(o + 4, 20, true); // version made by: 2.0, MS-DOS attributes
    dv.setUint16(o + 6, 10, true);
    dv.setUint16(o + 8, FLAGS, true);
    dv.setUint16(o + 10, 0, true);
    dv.setUint16(o + 12, time, true);
    dv.setUint16(o + 14, date, true);
    dv.setUint32(o + 16, e.crc, true);
    dv.setUint32(o + 20, e.data.length, true);
    dv.setUint32(o + 24, e.data.length, true);
    dv.setUint16(o + 28, e.name.length, true);
    // extra, comment, disk number, internal and external attributes: 0
    dv.setUint32(o + 42, offsets[i], true);
    out.set(e.name, o + 46);
    o += 46 + e.name.length;
  });
  dv.setUint32(o, 0x06054b50, true);
  dv.setUint16(o + 8, entries.length, true); // entries on this disk
  dv.setUint16(o + 10, entries.length, true); // entries in all
  dv.setUint32(o + 12, o - centralStart, true);
  dv.setUint32(o + 16, centralStart, true);
  return out;
}
