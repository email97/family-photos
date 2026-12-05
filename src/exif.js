// Minimal EXIF date reader. Finds the "Exif\0\0" TIFF block (JPEG APP1, HEIC item, etc.)
// and returns DateTimeOriginal -> DateTimeDigitized -> DateTime.
const MAX_SCAN = 1024 * 1024;

function findTiff(bytes) {
  const n = Math.min(bytes.length, MAX_SCAN);
  for (let i = 0; i + 10 < n; i++) {
    if (bytes[i] === 0x45 && bytes[i + 1] === 0x78 && bytes[i + 2] === 0x69 && bytes[i + 3] === 0x66 &&
        bytes[i + 4] === 0 && bytes[i + 5] === 0) {
      const t = i + 6;
      const a = bytes[t], b = bytes[t + 1];
      if ((a === 0x49 && b === 0x49 && bytes[t + 2] === 0x2a) || (a === 0x4d && b === 0x4d && bytes[t + 3] === 0x2a)) return t;
    }
  }
  return -1;
}

export function readExifDate(buf) {
  try {
    const bytes = new Uint8Array(buf);
    const t = findTiff(bytes);
    if (t < 0) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset + t, Math.min(bytes.length - t, MAX_SCAN));
    const le = dv.getUint8(0) === 0x49;
    const u16 = (o) => dv.getUint16(o, le);
    const u32 = (o) => dv.getUint32(o, le);
    const readIfd = (off) => {
      const tags = {};
      if (off <= 0 || off + 2 > dv.byteLength) return tags;
      const count = u16(off);
      for (let k = 0; k < count && k < 400; k++) {
        const e = off + 2 + k * 12;
        if (e + 12 > dv.byteLength) break;
        tags[u16(e)] = { type: u16(e + 2), count: u32(e + 4), valueOff: e + 8 };
      }
      return tags;
    };
    const ascii = (tag) => {
      if (!tag || tag.type !== 2) return null;
      const off = tag.count > 4 ? u32(tag.valueOff) : tag.valueOff;
      let s = '';
      for (let i = 0; i < tag.count - 1 && off + i < dv.byteLength; i++) s += String.fromCharCode(dv.getUint8(off + i));
      return s;
    };
    const ifd0 = readIfd(u32(4));
    const exifPtr = ifd0[0x8769];
    const exif = exifPtr ? readIfd(u32(exifPtr.valueOff)) : {};
    const raw = ascii(exif[0x9003]) || ascii(exif[0x9004]) || ascii(ifd0[0x0132]);
    if (!raw) return null;
    const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(raw.trim());
    if (!m) return null;
    const year = +m[1];
    if (year < 1900 || year > new Date().getUTCFullYear() + 1) return null;
    return { year, takenAt: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` };
  } catch {
    return null;
  }
}
