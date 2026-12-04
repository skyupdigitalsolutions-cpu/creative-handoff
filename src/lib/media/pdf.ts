// File: src/lib/media/pdf.ts

import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';

import { createCanvas } from '@napi-rs/canvas';

import { MediaUnreadableError } from './errors.js';

/**
 * PDF thumbnail of page 1 (P-22 step 5) with pdf.js, drawn on a native canvas. No browser,
 * no system packages: both libraries ship prebuilt binaries for Windows, macOS and Linux.
 */

const require = createRequire(import.meta.url);
/**
 * pdf.js wants this folder with a trailing "/" and builds font paths by adding file names to it.
 * On Windows the path has backslashes ("D:\\…\\standard_fonts\\"), which pdf.js rejects, so use
 * forward slashes everywhere; Node's fs reads "D:/…/standard_fonts/FoxitSans.pfb" fine.
 */
export const STANDARD_FONTS = `${join(dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts')
  .split(sep)
  .join('/')}/`;

/** Renders page 1 to PNG with its longest side at most `maxPx`. */
export async function renderPdfFirstPage(
  data: Buffer,
  maxPx: number,
): Promise<{ png: Buffer; pages: number }> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({
    data: new Uint8Array(data),
    standardFontDataUrl: STANDARD_FONTS,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  try {
    let doc;
    try {
      doc = await task.promise;
    } catch (error) {
      const name = (error as { name?: string }).name;
      throw new MediaUnreadableError(
        name === 'PasswordException' ? 'password-protected PDF' : 'PDF could not be read',
        {
          cause: error,
        },
      );
    }
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(4, maxPx / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(
      Math.max(1, Math.ceil(viewport.width)),
      Math.max(1, Math.ceil(viewport.height)),
    );
    const context = canvas.getContext('2d');
    // White background: PDFs assume paper, and transparent pages look broken in thumbnails.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    // pdf.js is typed for browser canvases (DOM types); @napi-rs/canvas implements the same
    // drawing API, so the casts only bridge the type names.
    await page.render({ canvas: canvas as never, canvasContext: context as never, viewport }).promise;
    return { png: canvas.toBuffer('image/png'), pages: doc.numPages };
  } finally {
    await task.destroy();
  }
}