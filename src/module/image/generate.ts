import { extname } from 'node:path';
import { writeFileAtomic } from '../../lib/fs/atomic.js';
import type { ImageClient } from '../../lib/image/openai-images.js';
import { validateImageBytes, type ImageInfo } from '../../lib/image/validate.js';
import type { ChatContext } from '../../lib/llm/types.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import type { execProcess } from '../../lib/process/exec.js';
import { resolveAiLogoRefs } from './ai-logos.js';

export interface GeneratedImage extends ImageInfo {
  path: string;
  aiLogoRefs?: string[];
}

export interface GenerateImageOptions {
  referenceImages?: string[];
  resolveAiLogos?: boolean;
  aiLogoBaseUrl?: string;
  aiLogoCompanies?: readonly string[];
  preferDataUri?: boolean;
  curlBinary?: string;
  logger?: JsonlLogger;
  fetchImpl?: typeof fetch;
  exec?: typeof execProcess;
  signal?: AbortSignal;
}

const EXTENSIONS: Record<ImageInfo['mime'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

/**
 * Generates one image, automatically attaching matching
 * `https://ailogo.yldm.ai/png/light/<ai-company>.png` reference logos if the
 * prompt mentions AI companies/models, validates the bytes, and writes atomically.
 */
export async function generateImage(
  imageClient: ImageClient,
  prompt: string,
  outPath: string,
  context: ChatContext,
  opts?: GenerateImageOptions,
): Promise<GeneratedImage> {
  const aiRefs =
    opts?.resolveAiLogos === false
      ? []
      : await resolveAiLogoRefs({
          text: prompt,
          ...(opts?.aiLogoCompanies ? { explicitSlugs: opts.aiLogoCompanies } : {}),
          ...(opts?.aiLogoBaseUrl ? { baseUrl: opts.aiLogoBaseUrl } : {}),
          ...(opts?.curlBinary ? { curlBinary: opts.curlBinary } : {}),
          ...(opts?.logger ? { logger: opts.logger } : {}),
          ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
          ...(opts?.exec ? { exec: opts.exec } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
          stage: context.stage,
        });

  const resolvedRefInputs = aiRefs.map((ref) =>
    !opts?.preferDataUri && ref.url.startsWith('https://') ? ref.url : ref.dataUri,
  );
  const referenceImages = [...resolvedRefInputs, ...(opts?.referenceImages ?? [])];

  const response = await imageClient.generate({
    prompt,
    ...(referenceImages.length > 0 ? { referenceImages } : {}),
    context,
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
  const info = validateImageBytes(response.bytes);
  const path = extname(outPath) === '' ? `${outPath}.${EXTENSIONS[info.mime]}` : outPath;
  await writeFileAtomic(path, response.bytes);
  return {
    path,
    ...info,
    ...(aiRefs.length > 0 ? { aiLogoRefs: aiRefs.map((ref) => ref.url) } : {}),
  };
}
