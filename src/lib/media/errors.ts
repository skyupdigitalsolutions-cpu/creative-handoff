// File: src/lib/media/errors.ts

/**
 * A preview can never be made for this file (corrupt, unsupported, password-protected, too
 * big to preview). Not retried: the version goes straight to "Available, no preview" (AC-22.2).
 */
export class MediaUnreadableError extends Error {
  constructor(
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(`Preview not possible: ${reason}`, options);
    this.name = 'MediaUnreadableError';
  }
}

/** ffmpeg/ffprobe isn't installed or not on PATH (FFMPEG_PATH / FFPROBE_PATH). */
export class MediaToolMissingError extends MediaUnreadableError {
  constructor(tool: string) {
    super(`${tool} not found; install FFmpeg or set ${tool === 'ffprobe' ? 'FFPROBE_PATH' : 'FFMPEG_PATH'}`);
    this.name = 'MediaToolMissingError';
  }
}