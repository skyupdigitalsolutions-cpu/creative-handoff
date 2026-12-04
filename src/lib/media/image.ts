// File: src/lib/media/image.ts

import sharp from 'sharp';

import { MediaUnreadableError } from './errors.js';

/**
 * Image previews (P-22 step 5, CFG-35): a thumbnail and a web preview, both WebP and never
 * larger than the original. Animated GIFs: the thumbnail is the first frame, the preview keeps
 * the animation. Photos are turned upright using their EXIF orientation.
 */

export interface PreviewSizes {
  thumbnailPx: number;
  previewPx: number;
}

export interface ImageDerivatives {
  thumbnail: Buffer;
  preview: Buffer;
  width: number;
  height: number;
  frames: number;
}

const fit = (px: number) => ({ width: px, height: px, fit: 'inside' as const, withoutEnlargement: true });

export async function makeImageDerivatives(input: Buffer, sizes: PreviewSizes): Promise<ImageDerivatives> {
  let meta: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;
  try {
    meta = await sharp(input).metadata();
  } catch (error) {
    throw new MediaUnreadableError('image could not be read', { cause: error });
  }
  const frames = meta.pages ?? 1;
  const upright = meta.autoOrient;
  const width = upright.width;
  const height = upright.height;

  try {
    const thumbnail = await sharp(input)
      .autoOrient()
      .resize(fit(sizes.thumbnailPx))
      .webp({ quality: 80 })
      .toBuffer();
    const preview =
      frames > 1
        ? await sharp(input, { animated: true }).resize(fit(sizes.previewPx)).webp({ quality: 82 }).toBuffer()
        : await sharp(input).autoOrient().resize(fit(sizes.previewPx)).webp({ quality: 85 }).toBuffer();
    return { thumbnail, preview, width, height, frames };
  } catch (error) {
    throw new MediaUnreadableError('image could not be converted', { cause: error });
  }
}

/** Thumbnail and large still from a rendered frame or page (video poster, PDF page 1). */
export async function makeStillDerivatives(
  png: Buffer,
  sizes: PreviewSizes,
): Promise<{ thumbnail: Buffer; still: Buffer }> {
  try {
    const thumbnail = await sharp(png).resize(fit(sizes.thumbnailPx)).webp({ quality: 80 }).toBuffer();
    const still = await sharp(png).resize(fit(sizes.previewPx)).webp({ quality: 85 }).toBuffer();
    return { thumbnail, still };
  } catch (error) {
    throw new MediaUnreadableError('frame could not be converted', { cause: error });
  }
}