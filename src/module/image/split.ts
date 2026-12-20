import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ImageError } from '../../lib/errors.js';
import { writeFileAtomic } from '../../lib/fs/atomic.js';
import { validateImageBytes, type ImageInfo } from '../../lib/image/validate.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import { execProcess } from '../../lib/process/exec.js';

export interface SplitSquareImageOptions {
  inputPath: string;
  topOutPath: string;
  bottomOutPath: string;
  ffmpegBinary?: string;
  timeoutMs?: number;
  stage?: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  exec?: typeof execProcess;
}

export interface SplitSquareImageResult {
  source: ImageInfo;
  top: ImageInfo & { path: string };
  bottom: ImageInfo & { path: string };
}

/**
 * Splits a 1:1 square image into two horizontal 2:1 panels (top half and
 * bottom half) using ffmpeg, validating input and output dimensions cleanly.
 */
export async function splitSquareImage(opts: SplitSquareImageOptions): Promise<SplitSquareImageResult> {
  const rawInput = await readFile(opts.inputPath);
  const source = validateImageBytes(rawInput);
  if (source.width !== source.height || source.height % 2 !== 0) {
    throw new ImageError(
      'IMAGE_INVALID_DIMENSIONS',
      `Expected an even-sized 1:1 square image for 2:1 splitting, got ${source.width}x${source.height}.`,
      { inputPath: opts.inputPath, width: source.width, height: source.height },
    );
  }

  const width = source.width;
  const halfHeight = source.height / 2;
  const workDir = await mkdtemp(join(tmpdir(), 'split-square-'));
  const runner = opts.exec ?? execProcess;

  try {
    const topTmp = join(workDir, 'top.png');
    const bottomTmp = join(workDir, 'bottom.png');
    await runner({
      binary: opts.ffmpegBinary ?? 'ffmpeg',
      args: [
        '-y',
        '-v',
        'error',
        '-i',
        opts.inputPath,
        '-filter_complex',
        `[0:v]split=2[t][b];[t]crop=${width}:${halfHeight}:0:0[top];[b]crop=${width}:${halfHeight}:0:${halfHeight}[bottom]`,
        '-map',
        '[top]',
        '-frames:v',
        '1',
        topTmp,
        '-map',
        '[bottom]',
        '-frames:v',
        '1',
        bottomTmp,
      ],
      timeoutMs: opts.timeoutMs ?? 30_000,
      label: 'ffmpeg-split',
      stage: opts.stage ?? 'image-split',
      logger: opts.logger,
      signal: opts.signal,
    });

    const topBytes = await readFile(topTmp);
    const bottomBytes = await readFile(bottomTmp);
    const topInfo = validateImageBytes(topBytes);
    const bottomInfo = validateImageBytes(bottomBytes);

    if (
      topInfo.width !== width ||
      topInfo.height !== halfHeight ||
      bottomInfo.width !== width ||
      bottomInfo.height !== halfHeight
    ) {
      throw new ImageError(
        'IMAGE_SPLIT_MISMATCH',
        `Split images had unexpected dimensions (${topInfo.width}x${topInfo.height}, ${bottomInfo.width}x${bottomInfo.height}); expected ${width}x${halfHeight}.`,
        { expectedWidth: width, expectedHeight: halfHeight, topInfo, bottomInfo },
      );
    }

    await mkdir(dirname(opts.topOutPath), { recursive: true });
    await mkdir(dirname(opts.bottomOutPath), { recursive: true });
    await writeFileAtomic(opts.topOutPath, topBytes);
    await writeFileAtomic(opts.bottomOutPath, bottomBytes);

    opts.logger.info('image:split', {
      stage: opts.stage ?? 'image-split',
      data: {
        source: `${source.width}x${source.height}`,
        topPath: opts.topOutPath,
        topSize: `${topInfo.width}x${topInfo.height}`,
        bottomPath: opts.bottomOutPath,
        bottomSize: `${bottomInfo.width}x${bottomInfo.height}`,
      },
    });

    return {
      source,
      top: { path: opts.topOutPath, ...topInfo },
      bottom: { path: opts.bottomOutPath, ...bottomInfo },
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
