// File: src/lib/media/video.ts

import { spawn } from 'node:child_process';

import { env } from '../../config/env.js';

import { MediaToolMissingError, MediaUnreadableError } from './errors.js';

/**
 * Video details and poster frame (P-22 step 5) with ffprobe/ffmpeg. Both read the file over a
 * short-lived presigned address, so a 5 GB video is never downloaded: ffmpeg fetches only the
 * bytes it needs. No transcoding: playback uses the original (project decision).
 */

export interface VideoDetails {
  width: number | null;
  height: number | null;
  durationSec: number | null;
  codec: string | null;
  frameRate: number | null;
}

interface RunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

function run(
  command: string,
  tool: 'ffmpeg' | 'ffprobe',
  args: string[],
  timeoutMs: number,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${tool} timed out`));
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 4000) err += d.toString();
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT' ? new MediaToolMissingError(tool) : error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: err.trim() });
    });
  });
}

function parseRate(rate: unknown): number | null {
  if (typeof rate !== 'string') return null;
  const [num, den] = rate.split('/').map(Number);
  if (!num || !den) return null;
  return Math.round((num / den) * 100) / 100;
}

interface ProbeJson {
  streams?: {
    codec_name?: string;
    width?: number;
    height?: number;
    r_frame_rate?: string;
    avg_frame_rate?: string;
    duration?: string;
  }[];
  format?: { duration?: string };
}

export async function probeVideo(url: string, timeoutMs: number): Promise<VideoDetails> {
  const result = await run(
    env.FFPROBE_PATH,
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-select_streams', 'v:0', url],
    timeoutMs,
  );
  if (result.code !== 0)
    throw new MediaUnreadableError(`video could not be read (${result.stderr.slice(0, 200)})`);
  let parsed: ProbeJson;
  try {
    parsed = JSON.parse(result.stdout.toString('utf8')) as ProbeJson;
  } catch (error) {
    throw new MediaUnreadableError('video details could not be read', { cause: error });
  }
  const stream = parsed.streams?.[0];
  if (!stream) throw new MediaUnreadableError('no video stream');
  const duration = Number(stream.duration ?? parsed.format?.duration);
  return {
    width: stream.width ?? null,
    height: stream.height ?? null,
    durationSec: Number.isFinite(duration) ? Math.round(duration * 1000) / 1000 : null,
    codec: stream.codec_name ?? null,
    frameRate: parseRate(stream.avg_frame_rate) ?? parseRate(stream.r_frame_rate),
  };
}

async function frameAt(url: string, atSec: number, timeoutMs: number): Promise<Buffer> {
  const result = await run(
    env.FFMPEG_PATH,
    'ffmpeg',
    [
      '-v',
      'error',
      '-ss',
      String(atSec),
      '-i',
      url,
      '-frames:v',
      '1',
      '-f',
      'image2pipe',
      '-vcodec',
      'png',
      'pipe:1',
    ],
    timeoutMs,
  );
  if (result.code !== 0)
    throw new MediaUnreadableError(`frame could not be read (${result.stderr.slice(0, 200)})`);
  return result.stdout;
}

/** PNG of the frame at `atSec` (CFG-86); the first frame when the video is shorter than that. */
export async function posterFrame(
  url: string,
  atSec: number,
  durationSec: number | null,
  timeoutMs: number,
): Promise<Buffer> {
  const at = durationSec !== null && durationSec <= atSec ? 0 : atSec;
  let png = await frameAt(url, at, timeoutMs);
  if (png.length === 0 && at !== 0) png = await frameAt(url, 0, timeoutMs);
  if (png.length === 0) throw new MediaUnreadableError('no frame could be read');
  return png;
}