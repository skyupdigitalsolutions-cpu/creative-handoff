// File: src/lib/file-type.ts

/**
 * Real file type from the first bytes (FF-11, AC-21.4): a ".png" that is really an ".exe"
 * is refused. Only the types allowed by CFG-24 are recognised; everything else is "unknown".
 */

export type DetectedType =
  'jpg' | 'png' | 'gif' | 'webp' | 'pdf' | 'mp4' | 'mov' | 'webm' | 'psd' | 'zip' | 'unknown';

const startsWith = (buf: Buffer, bytes: number[], offset = 0) =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);

const ascii = (buf: Buffer, start: number, end: number) => buf.subarray(start, end).toString('latin1');

export function detectFileType(head: Buffer): DetectedType {
  if (startsWith(head, [0xff, 0xd8, 0xff])) return 'jpg';
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (ascii(head, 0, 6) === 'GIF87a' || ascii(head, 0, 6) === 'GIF89a') return 'gif';
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 12) === 'WEBP') return 'webp';
  if (ascii(head, 0, 5) === '%PDF-') return 'pdf';
  if (ascii(head, 0, 4) === '8BPS') return 'psd';
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04]) || startsWith(head, [0x50, 0x4b, 0x05, 0x06])) return 'zip';
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) return 'webm';
  if (ascii(head, 4, 8) === 'ftyp') return ascii(head, 8, 10) === 'qt' ? 'mov' : 'mp4';
  // Older QuickTime files start with other atoms.
  if (['moov', 'mdat', 'wide', 'free', 'skip'].includes(ascii(head, 4, 8))) return 'mov';
  return 'unknown';
}

/** Which detected types are acceptable for each allowed extension. */
const ACCEPTS: Record<string, DetectedType[]> = {
  jpg: ['jpg'],
  jpeg: ['jpg'],
  png: ['png'],
  gif: ['gif'],
  webp: ['webp'],
  pdf: ['pdf'],
  // MP4 and MOV share the ISO container; browsers and cameras mix the brands freely.
  mp4: ['mp4', 'mov'],
  mov: ['mov', 'mp4'],
  webm: ['webm'],
  psd: ['psd'],
  // Adobe Illustrator files are PDF-compatible, or PostScript for very old ones.
  ai: ['pdf', 'unknown'],
  zip: ['zip'],
};

export function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(dot + 1).toLowerCase() : '';
}

export function contentMatchesExtension(extension: string, head: Buffer): boolean {
  const detected = detectFileType(head);
  if (extension === 'ai' && detected === 'unknown') return head.subarray(0, 4).toString('latin1') === '%!PS';
  return (ACCEPTS[extension] ?? []).includes(detected);
}

/** MIME type stored with the object and used in download headers. */
export function mimeTypeFor(extension: string): string {
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    pdf: 'application/pdf',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    psd: 'image/vnd.adobe.photoshop',
    ai: 'application/postscript',
    zip: 'application/zip',
  };
  return map[extension] ?? 'application/octet-stream';
}
