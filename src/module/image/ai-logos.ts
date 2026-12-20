import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateImageBytes } from '../../lib/image/validate.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import { execProcess } from '../../lib/process/exec.js';

export const DEFAULT_AI_LOGO_BASE_URL = 'https://ailogo.yldm.ai/png/light';

export interface AiLogoRef {
  slug: string;
  displayName: string;
  url: string;
  bytes: Buffer;
  width: number;
  height: number;
  dataUri: string;
}

interface CompanyRule {
  slug: string;
  displayName: string;
  pattern: RegExp;
}

const COMPANY_RULES: readonly CompanyRule[] = [
  { slug: 'openai', displayName: 'OpenAI', pattern: /\b(?:openai|chatgpt|gpt[-.\s]?\d*(?:\.\d+)?|sora|dall-?e)\b/i },
  { slug: 'anthropic', displayName: 'Anthropic', pattern: /\banthropic\b/i },
  { slug: 'claude', displayName: 'Claude', pattern: /\bclaude\b/i },
  { slug: 'google', displayName: 'Google', pattern: /\bgoogle\b/i },
  { slug: 'deepmind', displayName: 'DeepMind', pattern: /\bdeepmind\b/i },
  { slug: 'gemini', displayName: 'Gemini', pattern: /\bgemini\b/i },
  { slug: 'deepseek', displayName: 'DeepSeek', pattern: /\bdeepseek\b/i },
  { slug: 'meta', displayName: 'Meta', pattern: /\bmeta\b/i },
  { slug: 'xai', displayName: 'xAI', pattern: /\bx\.?ai\b/i },
  { slug: 'grok', displayName: 'Grok', pattern: /\bgrok\b/i },
  { slug: 'minimax', displayName: 'MiniMax', pattern: /\bminimax\b/i },
  { slug: 'perplexity', displayName: 'Perplexity', pattern: /\bperplexity\b/i },
  { slug: 'mistral', displayName: 'Mistral', pattern: /\bmistral\b/i },
  { slug: 'qwen', displayName: 'Qwen', pattern: /\bqwen\b/i },
  { slug: 'alibaba', displayName: 'Alibaba', pattern: /\balibaba\b/i },
  { slug: 'cohere', displayName: 'Cohere', pattern: /\bcohere\b/i },
  { slug: 'nvidia', displayName: 'Nvidia', pattern: /\bnvidia\b/i },
  { slug: 'microsoft', displayName: 'Microsoft', pattern: /\b(?:microsoft|copilot)\b/i },
  { slug: 'huggingface', displayName: 'Hugging Face', pattern: /\b(?:huggingface|hugging\s+face)\b/i },
  { slug: 'manus', displayName: 'Manus', pattern: /\bmanus\b/i },
  { slug: 'devin', displayName: 'Devin', pattern: /\b(?:devin|cognition)\b/i },
  { slug: 'kimi', displayName: 'Kimi', pattern: /\bkimi\b/i },
  { slug: 'moonshot', displayName: 'Moonshot', pattern: /\bmoonshot\b/i },
  { slug: 'apple', displayName: 'Apple', pattern: /\bapple\b/i },
  { slug: 'bytedance', displayName: 'ByteDance', pattern: /\b(?:bytedance|doubao)\b/i },
  { slug: 'zhipu', displayName: 'Zhipu', pattern: /\b(?:zhipu|glm)\b/i },
];

const DISPLAY_NAMES = new Map(COMPANY_RULES.map((rule) => [rule.slug, rule.displayName]));

/** Builds the canonical light-mode PNG logo URL for an AI company slug. */
export function buildAiLogoUrl(slug: string, baseUrl = DEFAULT_AI_LOGO_BASE_URL): string {
  return `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(slug.trim().toLowerCase())}.png`;
}

/**
 * Extracts matching `ailogo.yldm.ai` company slugs mentioned in a prompt or topic,
 * ordered by first appearance in the text.
 */
export function detectAiCompanySlugs(text: string, maxSlugs = 6): string[] {
  const hits: Array<{ slug: string; index: number }> = [];
  const seen = new Set<string>();

  for (const rule of COMPANY_RULES) {
    const match = rule.pattern.exec(text);
    if (!match || seen.has(rule.slug)) continue;
    seen.add(rule.slug);
    hits.push({ slug: rule.slug, index: match.index });
  }

  // Also honor any explicit https://ailogo.yldm.ai/png/.../<slug>.png links embedded in text.
  for (const urlMatch of text.matchAll(/ailogo\.yldm\.ai\/png\/(?:light|dark)\/([a-z0-9-]+)\.png/gi)) {
    const slug = urlMatch[1]?.toLowerCase();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    hits.push({ slug, index: urlMatch.index ?? text.length });
  }

  hits.sort((a, b) => a.index - b.index);
  return hits.slice(0, maxSlugs).map((item) => item.slug);
}

export interface ResolveAiLogoRefsOptions {
  text: string;
  explicitSlugs?: readonly string[];
  baseUrl?: string;
  maxRefs?: number;
  curlBinary?: string;
  timeoutMs?: number;
  stage?: string;
  logger?: JsonlLogger;
  signal?: AbortSignal;
  exec?: typeof execProcess;
  fetchImpl?: typeof fetch;
}

async function fetchBytes(
  url: string,
  opts: ResolveAiLogoRefsOptions,
  workDir: string,
  index: number,
): Promise<Buffer | null> {
  if (opts.fetchImpl || !opts.logger) {
    const fetchFn = opts.fetchImpl ?? fetch;
    try {
      const response = await fetchFn(url, {
        signal: opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      if (!response.ok) return null;
      return Buffer.from(await response.arrayBuffer());
    } catch {
      return null;
    }
  }

  const outPath = join(workDir, `ailogo-${index}.png`);
  const runner = opts.exec ?? execProcess;
  const maxTimeSec = Math.max(1, Math.ceil((opts.timeoutMs ?? 10_000) / 1000));
  try {
    await runner({
      binary: opts.curlBinary ?? 'curl',
      args: ['-sSL', '--fail', '--max-time', String(maxTimeSec), url, '-o', outPath],
      timeoutMs: (opts.timeoutMs ?? 10_000) + 2000,
      label: `ailogo-${index}`,
      stage: opts.stage ?? 'image',
      logger: opts.logger,
      signal: opts.signal,
    });
    return await readFile(outPath);
  } catch {
    return null;
  }
}

/**
 * Resolves `https://ailogo.yldm.ai/png/light/<ai-company>.png` logo assets for any AI
 * companies/models needed by the prompt, validating that each downloaded asset is a real image.
 */
export async function resolveAiLogoRefs(opts: ResolveAiLogoRefsOptions): Promise<AiLogoRef[]> {
  const maxRefs = opts.maxRefs ?? 6;
  const detected = detectAiCompanySlugs(opts.text, maxRefs);
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const slug of [...(opts.explicitSlugs ?? []), ...detected]) {
    const clean = slug.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    combined.push(clean);
    if (combined.length >= maxRefs) break;
  }

  if (combined.length === 0) return [];

  const baseUrl = opts.baseUrl ?? DEFAULT_AI_LOGO_BASE_URL;
  const workDir = await mkdtemp(join(tmpdir(), 'ailogo-refs-'));
  try {
    const results = await Promise.all(
      combined.map(async (slug, index): Promise<AiLogoRef | null> => {
        const url = buildAiLogoUrl(slug, baseUrl);
        const bytes = await fetchBytes(url, opts, workDir, index);
        if (!bytes) return null;
        try {
          const info = validateImageBytes(bytes);
          return {
            slug,
            displayName: DISPLAY_NAMES.get(slug) ?? slug,
            url,
            bytes,
            width: info.width,
            height: info.height,
            dataUri: `data:${info.mime};base64,${bytes.toString('base64')}`,
          };
        } catch {
          return null;
        }
      }),
    );

    const valid = results.filter((item): item is AiLogoRef => item !== null);
    opts.logger?.info('image:ailogo-refs', {
      stage: opts.stage ?? 'image',
      data: {
        matchedSlugs: combined,
        resolvedUrls: valid.map((item) => item.url),
      },
    });
    return valid;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
