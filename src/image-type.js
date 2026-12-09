// Sniffs the real image format from magic bytes.
//
// The type a browser reports for a file is only a claim: a renamed HTML or SVG
// file arrives as "image/svg+xml" or "image/png" and would then be served back
// from our own origin with that content type. Storing the bytes we actually
// recognised (and refusing anything we cannot recognise) keeps a photo album
// from turning into a place to host a page.

const HEIC_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1',
]);
const AVIF_BRANDS = new Set(['avif', 'avis']);

export const SERVABLE_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif', 'image/avif',
]);

/** Returns the detected image MIME type, or null when the bytes are not an image we accept. */
export function detectImageType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  const b = bytes;

  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) return 'image/webp';

  // ISO base media file format: 4-byte size, "ftyp", then the brand.
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
    if (HEIC_BRANDS.has(brand)) return 'image/heic';
    if (AVIF_BRANDS.has(brand)) return 'image/avif';
  }
  return null;
}
