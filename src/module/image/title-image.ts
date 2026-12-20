import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { ImageError, PipelineTemplateError } from '../../lib/errors.js';
import { writeFileAtomic } from '../../lib/fs/atomic.js';
import { curlGetWithStatus } from '../../lib/http/curl.js';
import type { ImageClient } from '../../lib/image/openai-images.js';
import { validateImageBytes, type ImageInfo } from '../../lib/image/validate.js';
import { chatJson } from '../../lib/llm/json.js';
import type { ChatContext, LlmClient } from '../../lib/llm/types.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import { execProcess } from '../../lib/process/exec.js';
import { parseCsv } from '../models/personal-agent-ranking.js';
import { detectAiCompanySlugs, resolveAiLogoRefs } from './ai-logos.js';
import { splitSquareImage, type SplitSquareImageResult } from './split.js';

export interface LogoEntry {
  name: string;
  company: string | null;
  logoUrl: string;
}

export interface NormalizedLogo extends LogoEntry {
  pngBase64: string;
}

export interface CollectLogoFootageOptions {
  apiKey: string;
  logoEndpoint: string;
  outPath: string;
  maxLogos: number;
  promptContext?: string;
  aiLogoSlugs?: readonly string[];
  aiLogoBaseUrl?: string;
  curlBinary?: string;
  sipsBinary?: string;
  ffmpegBinary?: string;
  timeoutMs?: number;
  stage: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  exec?: typeof execProcess;
  fetchImpl?: typeof fetch;
}

export interface LogoFootageResult {
  collagePath: string;
  collageInfo: ImageInfo;
  logos: NormalizedLogo[];
  aiLogoRefs: string[];
  durationMs: number;
}

export interface GenerateTitleImageOptions {
  imageClient: ImageClient;
  llm?: LlmClient;
  titleEn?: string;
  titleZh?: string;
  topic: string;
  period: string;
  promptContext?: string;
  aiLogoSlugs?: readonly string[];
  aiLogoBaseUrl?: string;
  apiKey: string;
  logoEndpoint: string;
  maxLogos: number;
  footageOutPath: string;
  squareOutPath: string;
  enOutPath: string;
  zhOutPath: string;
  curlBinary?: string;
  sipsBinary?: string;
  ffmpegBinary?: string;
  timeoutMs?: number;
  maxTokens?: number;
  stage: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  exec?: typeof execProcess;
  fetchImpl?: typeof fetch;
  sink?: (raw: string) => Promise<string>;
}

export interface TitleImageResult {
  titleEn: string;
  titleZh: string;
  prompt: string;
  footage: LogoFootageResult;
  square: ImageInfo & { path: string };
  split: SplitSquareImageResult;
}

/** Parses CSV with `name`, `company`, and `logo_url` fields from Supa-Agent. */
export function parseLogoEntriesCsv(rawCsv: string): LogoEntry[] {
  const rows = parseCsv(rawCsv);
  if (rows.length < 2) {
    throw new PipelineTemplateError(
      'SUPA_AGENT_INVALID_RESPONSE',
      'Supa-Agent logo CSV returned no rows.',
      { preview: rawCsv.slice(0, 500) },
    );
  }

  const headerIndex = new Map<string, number>();
  (rows[0] ?? []).forEach((col, index) => headerIndex.set(col.trim().toLowerCase(), index));

  const nameIdx = headerIndex.get('name');
  const logoIdx = headerIndex.get('logo_url');
  const companyIdx = headerIndex.get('company');
  if (nameIdx === undefined || logoIdx === undefined) {
    throw new PipelineTemplateError(
      'SUPA_AGENT_INVALID_RESPONSE',
      'Supa-Agent logo CSV must contain "name" and "logo_url" headers.',
      { headers: rows[0] ?? [] },
    );
  }

  const entries: LogoEntry[] = [];
  const seenUrls = new Set<string>();
  for (let i = 1; i < rows.length; i += 1) {
    const cells = rows[i] ?? [];
    const name = (cells[nameIdx] ?? '').trim();
    const logoUrl = (cells[logoIdx] ?? '').trim();
    const companyRaw = companyIdx === undefined ? '' : (cells[companyIdx] ?? '').trim();
    if (!name || !logoUrl || seenUrls.has(logoUrl)) continue;
    seenUrls.add(logoUrl);
    entries.push({
      name,
      company: companyRaw === '' ? null : companyRaw,
      logoUrl,
    });
  }

  if (entries.length === 0) {
    throw new PipelineTemplateError('SUPA_AGENT_INVALID_RESPONSE', 'Supa-Agent logo CSV had no valid logo URLs.', {});
  }
  return entries;
}

/** Infers an image file extension from magic bytes, rejecting non-image payloads like HTML. */
export function detectLogoExtension(buf: Buffer): '.png' | '.jpg' | '.webp' | '.ico' | '.gif' | '.svg' | null {
  if (buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return '.ico';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return '.gif';
  const headText = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart().toLowerCase();
  if (headText.startsWith('<svg') || (headText.startsWith('<?xml') && headText.includes('<svg'))) return '.svg';
  if (headText.startsWith('<!doctype svg')) return '.svg';
  return null;
}

function isValidPngBuffer(buf: Buffer): boolean {
  if (buf.length < 24) return false;
  if (!buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return false;
  return buf.readUInt32BE(16) > 0 && buf.readUInt32BE(20) > 0;
}

async function downloadBinaryViaCurl(
  url: string,
  opts: CollectLogoFootageOptions,
  workDir: string,
  index: number,
): Promise<{ rawPath: string; ext: NonNullable<ReturnType<typeof detectLogoExtension>> } | null> {
  const runner = opts.exec ?? execProcess;
  const maxTimeSec = Math.max(1, Math.ceil((opts.timeoutMs ?? 15_000) / 1000));
  const dlPath = join(workDir, `dl-${index}.bin`);
  try {
    await runner({
      binary: opts.curlBinary ?? 'curl',
      args: ['-sSL', '--fail', '--max-time', String(maxTimeSec), url, '-o', dlPath],
      timeoutMs: (opts.timeoutMs ?? 15_000) + 2000,
      label: `logo-dl-${index}`,
      stage: opts.stage,
      logger: opts.logger,
      signal: opts.signal,
    });
    const bytes = await readFile(dlPath);
    const ext = detectLogoExtension(bytes);
    if (!ext) return null;
    const rawPath = join(workDir, `dl-${index}${ext}`);
    await writeFile(rawPath, bytes);
    return { rawPath, ext };
  } catch {
    return null;
  }
}

async function downloadAndNormalizeLogo(
  entry: LogoEntry,
  index: number,
  opts: CollectLogoFootageOptions,
  workDir: string,
): Promise<{ entry: NormalizedLogo; pngPath: string } | null> {
  const downloaded = await downloadBinaryViaCurl(entry.logoUrl, opts, workDir, index);
  if (!downloaded) return null;

  const runner = opts.exec ?? execProcess;
  const pngPath = join(workDir, `norm-${index}.png`);
  try {
    await runner({
      binary: opts.sipsBinary ?? 'sips',
      args: ['-s', 'format', 'png', '-z', '160', '160', downloaded.rawPath, '--out', pngPath],
      timeoutMs: 15_000,
      label: `logo-sips-${index}`,
      stage: opts.stage,
      logger: opts.logger,
      signal: opts.signal,
    });
    const normalized = await readFile(pngPath);
    if (!isValidPngBuffer(normalized)) return null;
    return {
      entry: { ...entry, pngBase64: normalized.toString('base64') },
      pngPath,
    };
  } catch {
    return null;
  }
}

/**
 * Fetches Supa-Agent company & agent logos from CSV, normalizes valid logos to
 * transparent/clean 96x96 PNGs + white-backed 128x128 grid collage (`logos-footage.png`).
 */
export async function collectLogoFootage(opts: CollectLogoFootageOptions): Promise<LogoFootageResult> {
  const startedAt = Date.now();
  opts.logger.info('image:logos-start', {
    stage: opts.stage,
    data: { logoEndpoint: opts.logoEndpoint, maxLogos: opts.maxLogos },
  });

  const response = await curlGetWithStatus({
    url: opts.logoEndpoint,
    headers: { 'x-api-key': opts.apiKey },
    curlBinary: opts.curlBinary ?? 'curl',
    timeoutMs: opts.timeoutMs ?? 30_000,
    label: 'logo-csv-curl',
    stage: opts.stage,
    logger: opts.logger,
    signal: opts.signal,
    errorCode: 'SUPA_AGENT_INVALID_RESPONSE',
    exec: opts.exec,
  });

  if (response.status < 200 || response.status >= 300) {
    throw new PipelineTemplateError(
      'SUPA_AGENT_FETCH_FAILED',
      `Supa-Agent logo CSV endpoint ${opts.logoEndpoint} returned HTTP ${response.status}.`,
      { endpoint: opts.logoEndpoint, status: response.status },
    );
  }

  const candidates = parseLogoEntriesCsv(response.body);
  const workDir = await mkdtemp(join(tmpdir(), 'logo-footage-'));
  const runner = opts.exec ?? execProcess;

  try {
    const tiles: Array<{ entry: NormalizedLogo; pngPath: string }> = [];
    const coveredCompanySlugs = new Set<string>();

    // Resolve company logos from https://ailogo.yldm.ai/png/light/<ai-company>.png first if needed by the prompt.
    const aiRefs = await resolveAiLogoRefs({
      text: opts.promptContext ?? '',
      ...(opts.aiLogoSlugs ? { explicitSlugs: opts.aiLogoSlugs } : {}),
      ...(opts.aiLogoBaseUrl ? { baseUrl: opts.aiLogoBaseUrl } : {}),
      maxRefs: Math.min(opts.maxLogos, 6),
      ...(opts.curlBinary ? { curlBinary: opts.curlBinary } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      stage: opts.stage,
      logger: opts.logger,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.exec ? { exec: opts.exec } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });

    for (let i = 0; i < aiRefs.length && tiles.length < opts.maxLogos; i += 1) {
      const ref = aiRefs[i]!;
      const rawPath = join(workDir, `ailogo-raw-${i}.png`);
      const pngPath = join(workDir, `ailogo-norm-${i}.png`);
      await writeFile(rawPath, ref.bytes);
      await runner({
        binary: opts.sipsBinary ?? 'sips',
        args: ['-s', 'format', 'png', '-z', '160', '160', rawPath, '--out', pngPath],
        timeoutMs: 15_000,
        label: `ailogo-sips-${i}`,
        stage: opts.stage,
        logger: opts.logger,
        signal: opts.signal,
      });
      const norm = await readFile(pngPath);
      if (!isValidPngBuffer(norm)) continue;
      coveredCompanySlugs.add(ref.slug);
      tiles.push({
        entry: {
          name: ref.displayName,
          company: ref.displayName,
          logoUrl: ref.url,
          pngBase64: norm.toString('base64'),
        },
        pngPath,
      });
    }

    const remainingCandidates = candidates.filter((entry) => {
      const entrySlugs = detectAiCompanySlugs(`${entry.name} ${entry.company ?? ''}`, 3);
      return !entrySlugs.some((slug) => coveredCompanySlugs.has(slug));
    });

    const batchSize = 6;
    for (let i = 0; i < remainingCandidates.length && tiles.length < opts.maxLogos; i += batchSize) {
      const slice = remainingCandidates.slice(i, i + batchSize);
      const settled = await Promise.all(
        slice.map((entry, offset) => downloadAndNormalizeLogo(entry, i + offset, opts, workDir)),
      );
      for (const item of settled) {
        if (item && tiles.length < opts.maxLogos) tiles.push(item);
      }
    }

    if (tiles.length === 0) {
      throw new ImageError('IMAGE_LOGO_FOOTAGE_EMPTY', 'Failed to download and normalize any AI/agent logo images.', {
        logoEndpoint: opts.logoEndpoint,
        attemptedCount: candidates.length,
      });
    }

    const tileSize = 128;
    const cols = Math.max(1, Math.ceil(Math.sqrt(tiles.length)));
    const rowsCount = Math.ceil(tiles.length / cols);
    const totalCells = cols * rowsCount;
    const inputs: string[] = [];
    const filterSteps: string[] = [];
    const stackRefs: string[] = [];
    const layoutParts: string[] = [];

    for (let i = 0; i < tiles.length; i += 1) {
      inputs.push('-i', tiles[i]!.pngPath);
      filterSteps.push(
        `color=c=white:s=${tileSize}x${tileSize}[bg${i}];` +
          `[${i}:v]format=rgba,scale=92:92:force_original_aspect_ratio=decrease[fg${i}];` +
          `[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2[t${i}]`,
      );
      stackRefs.push(`[t${i}]`);
      const x = (i % cols) * tileSize;
      const y = Math.floor(i / cols) * tileSize;
      layoutParts.push(`${x}_${y}`);
    }

    for (let i = tiles.length; i < totalCells; i += 1) {
      filterSteps.push(`color=c=0xF1F5F9:s=${tileSize}x${tileSize}[t${i}]`);
      stackRefs.push(`[t${i}]`);
      const x = (i % cols) * tileSize;
      const y = Math.floor(i / cols) * tileSize;
      layoutParts.push(`${x}_${y}`);
    }

    const filterComplex =
      totalCells === 1
        ? `${filterSteps[0]!.replace('[t0]', '[collage]')}`
        : `${filterSteps.join(';')};${stackRefs.join('')}xstack=inputs=${totalCells}:layout=${layoutParts.join('|')}[collage]`;

    const tmpCollage = join(workDir, 'collage.png');
    await runner({
      binary: opts.ffmpegBinary ?? 'ffmpeg',
      args: ['-y', '-v', 'error', ...inputs, '-filter_complex', filterComplex, '-map', '[collage]', '-frames:v', '1', tmpCollage],
      timeoutMs: 30_000,
      label: 'ffmpeg-collage',
      stage: opts.stage,
      logger: opts.logger,
      signal: opts.signal,
    });

    const collageBytes = await readFile(tmpCollage);
    const collageInfo = validateImageBytes(collageBytes);
    await mkdir(dirname(opts.outPath), { recursive: true });
    await writeFileAtomic(opts.outPath, collageBytes);

    const durationMs = Date.now() - startedAt;
    opts.logger.info('image:logos-end', {
      stage: opts.stage,
      data: {
        collagePath: opts.outPath,
        width: collageInfo.width,
        height: collageInfo.height,
        logosIncluded: tiles.length,
        durationMs,
      },
    });

    return {
      collagePath: opts.outPath,
      collageInfo,
      logos: tiles.map((t) => t.entry),
      aiLogoRefs: aiRefs.map((r) => r.url),
      durationMs,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** Ensures both English and Chinese titles exist for the dual-banner title image. */
export async function resolveBilingualTitles(opts: {
  titleEn?: string;
  titleZh?: string;
  topic: string;
  period: string;
  llm?: LlmClient;
  maxTokens?: number;
  context: ChatContext;
  sink?: (raw: string) => Promise<string>;
}): Promise<{ titleEn: string; titleZh: string }> {
  const cleanEn = opts.titleEn?.trim() || `Top posts of ${opts.topic} in ${opts.period}`;
  const cleanZh = opts.titleZh?.trim();
  if (cleanZh) return { titleEn: cleanEn, titleZh: cleanZh };

  if (!opts.llm) {
    return { titleEn: cleanEn, titleZh: `${opts.topic} 热门推文精选 (${opts.period})` };
  }

  const schema = z
    .object({
      titleEn: z.string().trim().min(3).max(120),
      titleZh: z.string().trim().min(2).max(80),
    })
    .strict();

  return chatJson(
    opts.llm,
    {
      messages: [
        {
          role: 'system',
          content:
            'Produce a tight bilingual cover headline pair for a trending X curated-links post. ' +
            'Reply with JSON only: {"titleEn":"...","titleZh":"..."}. ' +
            'Keep "titleEn" faithful to the given English title (<= 9 words) and write a crisp, natural Simplified Chinese banner headline in "titleZh" (<= 18 characters).',
        },
        {
          role: 'user',
          content: JSON.stringify({ titleEn: cleanEn, topic: opts.topic, period: opts.period }),
        },
      ],
      maxTokens: opts.maxTokens ?? 1000,
      context: opts.context,
    },
    schema,
    opts.sink,
  );
}

/**
 * Builds the background artwork prompt for the env image model: a rich, silky-smooth,
 * vibrant aurora-mesh editorial backdrop with zero text/logos/hard boxes so bold
 * typography and large Supa-Agent logos stand out cleanly on top.
 */
export function buildDualTitleImagePrompt(opts: { titleEn: string; titleZh: string; topic: string }): string {
  return (
    'Generate ONE rich, silky-smooth 1:1 square abstract mesh-gradient artwork canvas (no harsh edges, no grain). ' +
    'Color palette: deep velvety midnight indigo and royal sapphire blending smoothly into luminous electric cyan-blue, soft violet, and warm coral-magenta aurora silk waves, like Apple macOS / Stripe dark-mode mesh wallpapers. ' +
    `Inspired subtly by modern AI ("${opts.topic}") as soft out-of-focus bokeh color light clouds. ` +
    'CRITICAL: Pure seamless silky gradient background ONLY — NO sharp geometric boxes, NO white panels, NO grid lines, NO text, NO words, NO letters, NO icons, NO logos anywhere.'
  );
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function visualUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u2e80-\u9fff\uf900-\ufaff]/.test(ch) ? 2 : 1;
  }
  return units;
}

/** Wraps either English words or CJK phrases into <=2 balanced display lines. */
export function wrapHeadline(rawText: string, maxUnitsPerLine = 26): string[] {
  const clean = rawText.trim().replace(/\s+/g, ' ');
  if (visualUnits(clean) <= maxUnitsPerLine) return [clean];

  const hasSpaces = clean.includes(' ');
  const tokens = hasSpaces ? clean.split(' ') : Array.from(clean);
  const sep = hasSpaces ? ' ' : '';

  const lines: string[] = [];
  let current = '';
  for (const token of tokens) {
    const candidate = current === '' ? token : `${current}${sep}${token}`;
    if (visualUnits(candidate) <= maxUnitsPerLine || current === '') {
      current = candidate;
    } else {
      lines.push(current);
      current = token;
    }
  }
  if (current !== '') lines.push(current);

  if (lines.length > 2) {
    return [lines[0]!, lines.slice(1).join(sep)];
  }
  return lines;
}

function renderPanelSvg(opts: {
  yOffset: number;
  fontFamily: string;
  letterSpacing: string;
  accentStart: string;
  accentEnd: string;
  accentId: string;
  textGradId: string;
  textGradEnd: string;
  headline: string;
  logos: readonly NormalizedLogo[];
}): string {
  const y0 = opts.yOffset;
  const lines = wrapHeadline(opts.headline, 18);
  const fontSize = lines.length === 1 ? (visualUnits(lines[0]!) > 14 ? 64 : 74) : 60;
  const lineHeight = Math.round(fontSize * 1.18);
  const headlineStartY = lines.length === 1 ? y0 + 162 : y0 + 114;

  const headlineShadowSvg = lines
    .map(
      (line, idx) =>
        `<text x="512" y="${headlineStartY + 6 + idx * lineHeight}" text-anchor="middle" ` +
        `font-family="${opts.fontFamily}" font-weight="900" letter-spacing="${opts.letterSpacing}" ` +
        `font-size="${fontSize}" fill="#020617" fill-opacity="0.62">${escapeXml(line)}</text>`,
    )
    .join('\n');

  const headlineSvg = lines
    .map(
      (line, idx) =>
        `<text x="512" y="${headlineStartY + idx * lineHeight}" text-anchor="middle" ` +
        `font-family="${opts.fontFamily}" font-weight="900" letter-spacing="${opts.letterSpacing}" ` +
        `font-size="${fontSize}" fill="url(#${opts.textGradId})">${escapeXml(line)}</text>`,
    )
    .join('\n');

  const displayLogos = opts.logos.slice(0, 6);
  const cardW = 132;
  const cardH = 132;
  const gap = 24;
  const totalRowW = displayLogos.length * cardW + Math.max(0, displayLogos.length - 1) * gap;
  const startX = Math.round((1024 - totalRowW) / 2);
  const cardY = y0 + 308;

  const logoCardsSvg = displayLogos
    .map((logo, idx) => {
      const cx = startX + idx * (cardW + gap);
      return (
        `<rect x="${cx}" y="${cardY + 8}" width="${cardW}" height="${cardH}" rx="28" fill="#000000" fill-opacity="0.32"/>\n` +
        `<rect x="${cx}" y="${cardY}" width="${cardW}" height="${cardH}" rx="28" fill="#FFFFFF" fill-opacity="0.97"/>\n` +
        `<image xlink:href="data:image/png;base64,${logo.pngBase64}" x="${cx + 18}" y="${cardY + 18}" width="96" height="96" preserveAspectRatio="xMidYMid meet"/>`
      );
    })
    .join('\n');

  const accentY = lines.length === 1 ? y0 + 218 : y0 + 244;

  return (
    `<defs>\n` +
    `  <linearGradient id="${opts.textGradId}" x1="0%" y1="0%" x2="0%" y2="100%">\n` +
    `    <stop offset="0%" stop-color="#FFFFFF"/>\n` +
    `    <stop offset="100%" stop-color="${opts.textGradEnd}"/>\n` +
    `  </linearGradient>\n` +
    `  <linearGradient id="${opts.accentId}" x1="0%" y1="0%" x2="100%" y2="0%">\n` +
    `    <stop offset="0%" stop-color="${opts.accentStart}"/>\n` +
    `    <stop offset="100%" stop-color="${opts.accentEnd}"/>\n` +
    `  </linearGradient>\n` +
    `</defs>\n` +
    `<rect x="0" y="${y0}" width="1024" height="512" fill="#060916" fill-opacity="0.24"/>\n` +
    `${headlineShadowSvg}\n` +
    `${headlineSvg}\n` +
    `<rect x="442" y="${accentY}" width="140" height="6" rx="3" fill="url(#${opts.accentId})"/>\n` +
    `${logoCardsSvg}`
  );
}

/** Builds the complete 1024x1024 transparent SVG overlay with real oversized logo tiles and bold bilingual typography. */
export function buildBilingualOverlaySvg(opts: {
  titleEn: string;
  titleZh: string;
  period: string;
  logos: readonly NormalizedLogo[];
}): string {
  const half = Math.ceil(opts.logos.length / 2);
  const topLogos = opts.logos.slice(0, Math.min(6, half));
  const bottomLogos =
    opts.logos.length > topLogos.length ? opts.logos.slice(topLogos.length, topLogos.length + 6) : topLogos;

  const topPanel = renderPanelSvg({
    yOffset: 0,
    fontFamily: 'Avenir Next, Impact, Arial Black, sans-serif',
    letterSpacing: '-1',
    accentStart: '#38BDF8',
    accentEnd: '#818CF8',
    accentId: 'grad-en',
    textGradId: 'text-en',
    textGradEnd: '#E0F2FE',
    headline: opts.titleEn,
    logos: topLogos,
  });

  const bottomPanel = renderPanelSvg({
    yOffset: 512,
    fontFamily: 'Lantinghei SC, Avenir Next, PingFang SC, sans-serif',
    letterSpacing: '0.5',
    accentStart: '#818CF8',
    accentEnd: '#F472B6',
    accentId: 'grad-zh',
    textGradId: 'text-zh',
    textGradEnd: '#FCE7F3',
    headline: opts.titleZh,
    logos: bottomLogos,
  });

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1024" height="1024" viewBox="0 0 1024 1024">\n` +
    `<rect width="1024" height="1024" fill="none"/>\n` +
    `${topPanel}\n` +
    `<line x1="0" y1="512" x2="1024" y2="512" stroke="#FFFFFF" stroke-width="2" stroke-opacity="0.16"/>\n` +
    `${bottomPanel}\n` +
    `</svg>`
  );
}

/**
 * Composites the crisp vector typography + pixel-exact Supa-Agent logos SVG
 * over the env image-model-generated 1024x1024 square backdrop (trimming away
 * outer edge margins so corner watermarks do not appear).
 */
export async function composeBilingualTitleSquare(opts: {
  backgroundBytes: Buffer;
  titleEn: string;
  titleZh: string;
  period: string;
  logos: readonly NormalizedLogo[];
  outPath: string;
  sipsBinary?: string;
  ffmpegBinary?: string;
  timeoutMs?: number;
  stage: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  exec?: typeof execProcess;
}): Promise<ImageInfo & { path: string }> {
  const bgInfo = validateImageBytes(opts.backgroundBytes);
  const workDir = await mkdtemp(join(tmpdir(), 'title-compose-'));
  const runner = opts.exec ?? execProcess;

  try {
    const bgPath = join(workDir, 'bg.png');
    const svgPath = join(workDir, 'overlay.svg');
    const overlayPngPath = join(workDir, 'overlay.png');
    const finalTmpPath = join(workDir, 'final.png');

    await writeFile(bgPath, opts.backgroundBytes);
    const svg = buildBilingualOverlaySvg({
      titleEn: opts.titleEn,
      titleZh: opts.titleZh,
      period: opts.period,
      logos: opts.logos,
    });
    await writeFile(svgPath, svg, 'utf8');

    await runner({
      binary: opts.sipsBinary ?? 'sips',
      args: ['-s', 'format', 'png', svgPath, '--out', overlayPngPath],
      timeoutMs: 20_000,
      label: 'sips-overlay',
      stage: opts.stage,
      logger: opts.logger,
      signal: opts.signal,
    });

    // Trim top-left 86% of square background so corner provider watermarks are excluded,
    // apply gentle gaussian blur so the aurora mesh looks silky smooth without grain,
    // then composite the crisp vector+logo overlay.
    const cropDim = Math.max(2, Math.floor(Math.min(bgInfo.width, bgInfo.height) * 0.86));
    await runner({
      binary: opts.ffmpegBinary ?? 'ffmpeg',
      args: [
        '-y',
        '-v',
        'error',
        '-i',
        bgPath,
        '-i',
        overlayPngPath,
        '-filter_complex',
        `[0:v]crop=${cropDim}:${cropDim}:0:0,scale=1024:1024:flags=lanczos,gblur=sigma=3[bg];[bg][1:v]overlay=0:0:format=auto[out]`,
        '-map',
        '[out]',
        '-frames:v',
        '1',
        finalTmpPath,
      ],
      timeoutMs: opts.timeoutMs ?? 30_000,
      label: 'ffmpeg-compose',
      stage: opts.stage,
      logger: opts.logger,
      signal: opts.signal,
    });

    const finalBytes = await readFile(finalTmpPath);
    const info = validateImageBytes(finalBytes);
    await mkdir(dirname(opts.outPath), { recursive: true });
    await writeFileAtomic(opts.outPath, finalBytes);
    return { path: opts.outPath, ...info };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Downloads Supa-Agent AI & superagent logos as footage, calls the env image
 * model to generate a bright square dual-zone backdrop, composites crisp
 * English (top) and Chinese (bottom) titles + exact real logos onto the square,
 * and splits it via ffmpeg into two 2:1 banners (`title-image-en.png`, `title-image-zh.png`).
 */
export async function generateAndSplitTitleImage(opts: GenerateTitleImageOptions): Promise<TitleImageResult> {
  const { titleEn, titleZh } = await resolveBilingualTitles({
    titleEn: opts.titleEn,
    titleZh: opts.titleZh,
    topic: opts.topic,
    period: opts.period,
    llm: opts.llm,
    maxTokens: opts.maxTokens,
    context: { stage: opts.stage, task: 'translate-title' },
    sink: opts.sink,
  });

  const combinedPromptContext = [opts.promptContext, titleEn, titleZh, opts.topic].filter(Boolean).join(' ');
  const footage = await collectLogoFootage({
    apiKey: opts.apiKey,
    logoEndpoint: opts.logoEndpoint,
    outPath: opts.footageOutPath,
    maxLogos: opts.maxLogos,
    promptContext: combinedPromptContext,
    ...(opts.aiLogoSlugs ? { aiLogoSlugs: opts.aiLogoSlugs } : {}),
    ...(opts.aiLogoBaseUrl ? { aiLogoBaseUrl: opts.aiLogoBaseUrl } : {}),
    curlBinary: opts.curlBinary,
    sipsBinary: opts.sipsBinary,
    ffmpegBinary: opts.ffmpegBinary,
    timeoutMs: opts.timeoutMs,
    stage: opts.stage,
    logger: opts.logger,
    signal: opts.signal,
    exec: opts.exec,
    fetchImpl: opts.fetchImpl,
  });

  const prompt = buildDualTitleImagePrompt({ titleEn, titleZh, topic: opts.topic });
  const generated = await opts.imageClient.generate({
    prompt,
    context: { stage: opts.stage, task: 'title-image' },
    signal: opts.signal,
  });

  const square = await composeBilingualTitleSquare({
    backgroundBytes: generated.bytes,
    titleEn,
    titleZh,
    period: opts.period,
    logos: footage.logos,
    outPath: opts.squareOutPath,
    sipsBinary: opts.sipsBinary,
    ffmpegBinary: opts.ffmpegBinary,
    timeoutMs: opts.timeoutMs,
    stage: opts.stage,
    logger: opts.logger,
    signal: opts.signal,
    exec: opts.exec,
  });

  const split = await splitSquareImage({
    inputPath: opts.squareOutPath,
    topOutPath: opts.enOutPath,
    bottomOutPath: opts.zhOutPath,
    ffmpegBinary: opts.ffmpegBinary,
    timeoutMs: opts.timeoutMs,
    stage: opts.stage,
    logger: opts.logger,
    signal: opts.signal,
    exec: opts.exec,
  });

  return {
    titleEn,
    titleZh,
    prompt,
    footage,
    square,
    split,
  };
}
