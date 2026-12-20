#!/usr/bin/env node
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readJsonConfig, requireEnv } from '../src/lib/config/load.js';
import { createOpenAiImageClient } from '../src/lib/image/openai-images.js';
import { resolveEnvImageProfile, resolveEnvProfile } from '../src/lib/llm/config.js';
import { createOpenAiCompatibleClient } from '../src/lib/llm/openai-compatible.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import { resolveExecutable } from '../src/lib/process/exec.js';
import { formatTopicPeriod } from '../src/module/article/write-topic.js';
import { generateAndSplitTitleImage } from '../src/module/image/title-image.js';
import { resolveConfigPaths, xhotpostsConfigSchema } from '../src/pipeline/xhotposts/config.js';

const { values } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: false,
  strict: true,
  options: {
    config: { type: 'string' },
    'out-dir': { type: 'string' },
    topic: { type: 'string' },
    'title-en': { type: 'string' },
    'title-zh': { type: 'string' },
    prompt: { type: 'string' },
    companies: { type: 'string' },
    'skip-llm-translate': { type: 'boolean' },
  },
});

const rawConfigPath = resolve(values.config ?? 'config/xhotposts.json');
const rawConfig = await readJsonConfig(rawConfigPath, xhotpostsConfigSchema);
const config = resolveConfigPaths(rawConfig, dirname(rawConfigPath));

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = resolve(values['out-dir'] ?? join(config.storage.root, 'title-images', stamp));
await mkdir(outDir, { recursive: true });

await Promise.all([
  resolveExecutable(config.titleImage.curlBinary, 'titleImage.curlBinary'),
  resolveExecutable(config.titleImage.sipsBinary, 'titleImage.sipsBinary'),
  resolveExecutable(config.titleImage.ffmpegBinary, 'titleImage.ffmpegBinary'),
]);

const imageProfile = resolveEnvImageProfile(config.titleImage.image, 'title-image');
const apiKey = requireEnv(config.titleImage.apiKeyEnv);

const logPath = join(outDir, 'events.jsonl');
const logger = new JsonlLogger({ file: logPath, runId: stamp, pipelineId: 'title-image', mirror: true });

try {
  const topic = values.topic?.trim() || 'AI Agents & Top X Posts';
  const period = formatTopicPeriod(new Date());
  const aiLogoSlugs = values.companies
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const llm =
    values['skip-llm-translate'] || (values['title-en'] && values['title-zh'])
      ? undefined
      : createOpenAiCompatibleClient(resolveEnvProfile(config.llm, 'title-image'), logger);

  const result = await generateAndSplitTitleImage({
    imageClient: createOpenAiImageClient(imageProfile, logger),
    ...(llm ? { llm } : {}),
    ...(values['title-en'] ? { titleEn: values['title-en'] } : {}),
    ...(values['title-zh'] ? { titleZh: values['title-zh'] } : {}),
    ...(values.prompt ? { promptContext: values.prompt } : {}),
    ...(aiLogoSlugs && aiLogoSlugs.length > 0 ? { aiLogoSlugs } : {}),
    ...(config.titleImage.aiLogoBaseUrl ? { aiLogoBaseUrl: config.titleImage.aiLogoBaseUrl } : {}),
    topic,
    period,
    apiKey,
    logoEndpoint: config.titleImage.logoEndpoint,
    maxLogos: config.titleImage.maxLogos,
    footageOutPath: join(outDir, 'logos-footage.png'),
    squareOutPath: join(outDir, 'title-image-square.png'),
    enOutPath: join(outDir, 'title-image-en.png'),
    zhOutPath: join(outDir, 'title-image-zh.png'),
    curlBinary: config.titleImage.curlBinary,
    sipsBinary: config.titleImage.sipsBinary,
    ffmpegBinary: config.titleImage.ffmpegBinary,
    timeoutMs: config.titleImage.timeoutMs,
    maxTokens: 1500,
    stage: 'title-image',
    logger,
  });

  process.stdout.write(
    `${JSON.stringify(
      {
        outDir,
        titleEn: result.titleEn,
        titleZh: result.titleZh,
        logosIncluded: result.footage.logos.length,
        aiLogoRefs: result.footage.aiLogoRefs,
        footage: result.footage.collagePath,
        square: { path: result.square.path, width: result.square.width, height: result.square.height },
        enBanner: { path: result.split.top.path, width: result.split.top.width, height: result.split.top.height },
        zhBanner: { path: result.split.bottom.path, width: result.split.bottom.width, height: result.split.bottom.height },
      },
      null,
      2,
    )}\n`,
  );
} finally {
  logger.close();
}
