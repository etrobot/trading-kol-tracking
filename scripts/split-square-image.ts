#!/usr/bin/env node
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import { splitSquareImage } from '../src/module/image/split.js';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  strict: true,
  options: {
    'out-dir': { type: 'string' },
    top: { type: 'string' },
    bottom: { type: 'string' },
    ffmpeg: { type: 'string' },
  },
});

const inputArg = positionals[0];
if (!inputArg) {
  process.stderr.write(
    'Usage: tsx scripts/split-square-image.ts <square-image> [--out-dir <dir>] [--top <path>] [--bottom <path>] [--ffmpeg <bin>]\n',
  );
  process.exit(2);
}

const inputPath = resolve(inputArg);
const outDir = resolve(values['out-dir'] ?? positionals[1] ?? dirname(inputPath));
const topOutPath = resolve(values.top ?? join(outDir, 'title-image-en.png'));
const bottomOutPath = resolve(values.bottom ?? join(outDir, 'title-image-zh.png'));

const logDir = await mkdtemp(join(tmpdir(), 'split-script-log-'));
const logger = new JsonlLogger({ file: join(logDir, 'events.jsonl'), runId: 'split-script', pipelineId: 'title-image' });

try {
  const result = await splitSquareImage({
    inputPath,
    topOutPath,
    bottomOutPath,
    ffmpegBinary: values.ffmpeg ?? 'ffmpeg',
    stage: 'script-split',
    logger,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  logger.close();
  await rm(logDir, { recursive: true, force: true });
}
