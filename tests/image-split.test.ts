import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { ImageError } from '../src/lib/errors.js';
import { validateImageBytes } from '../src/lib/image/validate.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import { splitSquareImage } from '../src/module/image/split.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

const exec = promisify(execFile);

after(async () => {
  await cleanupTmpDirs();
});

async function makeLogger(dir: string): Promise<JsonlLogger> {
  return new JsonlLogger({ file: join(dir, 'events.jsonl'), runId: 'split-test', pipelineId: 'xhotposts' });
}

describe('splitSquareImage', () => {
  it('cuts a 1:1 square image via ffmpeg into two exact 2:1 top and bottom images', async (t) => {
    const dir = await makeTmpDir('image-split');
    const logger = await makeLogger(dir);
    t.after(() => logger.close());

    const squarePath = join(dir, 'square.png');
    const topPath = join(dir, 'title-en.png');
    const bottomPath = join(dir, 'title-zh.png');

    // Generate a 240x240 PNG (>1 KB) whose top 240x120 half is red-tinted and bottom 240x120 half is blue-tinted.
    await exec('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=240x120:d=1',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=240x120:d=1',
      '-filter_complex',
      "[0:v]format=rgb24,geq=r='210+mod(X*3+Y,40)':g='mod(X+Y,25)':b='10'[t];" +
        "[1:v]format=rgb24,geq=r='10':g='mod(X+Y,25)':b='210+mod(X*3+Y,40)'[b];" +
        '[t][b]vstack=inputs=2[out]',
      '-map',
      '[out]',
      '-frames:v',
      '1',
      squarePath,
    ]);

    const result = await splitSquareImage({
      inputPath: squarePath,
      topOutPath: topPath,
      bottomOutPath: bottomPath,
      logger,
    });

    assert.equal(result.source.width, 240);
    assert.equal(result.source.height, 240);
    assert.equal(result.top.width, 240);
    assert.equal(result.top.height, 120);
    assert.equal(result.bottom.width, 240);
    assert.equal(result.bottom.height, 120);

    const topInfo = validateImageBytes(await readFile(topPath));
    const bottomInfo = validateImageBytes(await readFile(bottomPath));
    assert.equal(topInfo.width / topInfo.height, 2);
    assert.equal(bottomInfo.width / bottomInfo.height, 2);

    // Inspect raw RGB pixels of each half to confirm top is red and bottom is blue.
    const { stdout: topRgb } = await exec('ffmpeg', ['-v', 'error', '-i', topPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], {
      encoding: 'buffer',
    });
    const { stdout: bottomRgb } = await exec(
      'ffmpeg',
      ['-v', 'error', '-i', bottomPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { encoding: 'buffer' },
    );
    assert.ok(topRgb[0]! > 200 && topRgb[2]! < 50, 'top half should remain red');
    assert.ok(bottomRgb[2]! > 200 && bottomRgb[0]! < 50, 'bottom half should remain blue');
  });

  it('rejects non-square images cleanly with IMAGE_INVALID_DIMENSIONS', async (t) => {
    const dir = await makeTmpDir('image-split-bad');
    const logger = await makeLogger(dir);
    t.after(() => logger.close());

    const rectPath = join(dir, 'rect.png');
    await exec('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=240x160:d=1',
      '-frames:v',
      '1',
      rectPath,
    ]);

    await assert.rejects(
      splitSquareImage({
        inputPath: rectPath,
        topOutPath: join(dir, 'a.png'),
        bottomOutPath: join(dir, 'b.png'),
        logger,
      }),
      (err: unknown) => err instanceof ImageError && err.code === 'IMAGE_INVALID_DIMENSIONS',
    );

    const corruptPath = join(dir, 'bad.png');
    await writeFile(corruptPath, Buffer.from('not an image at all'));
    await assert.rejects(
      splitSquareImage({
        inputPath: corruptPath,
        topOutPath: join(dir, 'c.png'),
        bottomOutPath: join(dir, 'd.png'),
        logger,
      }),
      (err: unknown) => err instanceof ImageError && err.code === 'IMAGE_INVALID_BYTES',
    );
  });
});
