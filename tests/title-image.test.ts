import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createOpenAiImageClient } from '../src/lib/image/openai-images.js';
import { validateImageBytes } from '../src/lib/image/validate.js';
import { envImageProfileSchema, resolveEnvImageProfile } from '../src/lib/llm/config.js';
import { createOpenAiCompatibleClient } from '../src/lib/llm/openai-compatible.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import {
  buildBilingualOverlaySvg,
  detectLogoExtension,
  generateAndSplitTitleImage,
  parseLogoEntriesCsv,
  wrapHeadline,
} from '../src/module/image/title-image.js';
import { FakeLlmServer, chatCompletion } from './helpers/fake-llm-server.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

const exec = promisify(execFile);

after(async () => {
  await cleanupTmpDirs();
});

async function makeLogger(dir: string): Promise<JsonlLogger> {
  return new JsonlLogger({ file: join(dir, 'events.jsonl'), runId: 'title-img', pipelineId: 'xhotposts' });
}

describe('title-image', () => {
  it('parses Supa-Agent logo CSV and identifies magic-byte extensions cleanly', () => {
    const entries = parseLogoEntriesCsv(
      'name,company,logo_url\r\n' +
        'Manus,Butterfly Effect,https://example.test/manus.png\r\n' +
        'Duplicate,,https://example.test/manus.png\r\n' +
        'EmptyLogo,Co,\r\n' +
        'Devin,Cognition,https://example.test/devin.svg\r\n',
    );
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.name, 'Manus');
    assert.equal(entries[1]?.company, 'Cognition');

    assert.equal(detectLogoExtension(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])), '.png');
    assert.equal(detectLogoExtension(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), '.svg');
    assert.equal(detectLogoExtension(Buffer.from('<!DOCTYPE html><html>not an icon</html>')), null);

    assert.deepEqual(wrapHeadline('Short Title', 26), ['Short Title']);
    assert.equal(wrapHeadline('Top Posts of Gemini 4 Neon and Agents in Nov 26', 26).length, 2);

    const svg = buildBilingualOverlaySvg({
      titleEn: 'Top Posts of AI Agents in Nov 26',
      titleZh: '2026年11月 AI 智能体热门精选',
      period: 'nov 26',
      logos: [
        { name: 'Manus', company: 'Butterfly Effect', logoUrl: 'https://manus.im/favicon.ico', pngBase64: 'AAAA' },
      ],
    });
    assert.ok(svg.includes('Top Posts of AI'));
    assert.ok(svg.includes('Agents in Nov 26'));
    assert.ok(svg.includes('2026年11月 AI'));
    assert.ok(svg.includes('智能体热门精选'));
    assert.ok(svg.includes('Avenir Next'));
    assert.ok(svg.includes('Lantinghei SC'));
    assert.ok(svg.includes('data:image/png;base64,AAAA'));
  });

  it('resolves IMAGE_MODEL env image profile via resolveEnvImageProfile', () => {
    const schema = envImageProfileSchema.parse({
      apiStyle: 'openai-images',
      baseUrlEnv: 'TEST_IMG_BASE_URL',
      apiKeyEnv: 'TEST_IMG_API_KEY',
      modelEnv: 'TEST_IMG_MODEL',
      size: '1024x1024',
      timeoutMs: 60000,
      maxRetries: 1,
    });
    process.env.TEST_IMG_BASE_URL = 'https://img.example.test/v1';
    process.env.TEST_IMG_API_KEY = 'sk-img-test';
    process.env.TEST_IMG_MODEL = 'sensenova-u1.5-lite';
    try {
      const resolved = resolveEnvImageProfile(schema, 'test-image');
      assert.equal(resolved.model, 'sensenova-u1.5-lite');
      assert.equal(resolved.baseUrl, 'https://img.example.test/v1');
      assert.equal(resolved.apiKey, 'sk-img-test');
    } finally {
      delete process.env.TEST_IMG_BASE_URL;
      delete process.env.TEST_IMG_API_KEY;
      delete process.env.TEST_IMG_MODEL;
    }
  });

  it('collects Supa-Agent logos into a footage collage, generates a square image with reference footage, and cuts it into two 2:1 images', async (t) => {
    const dir = await makeTmpDir('title-image-e2e');
    const logger = await makeLogger(dir);
    t.after(() => logger.close());

    // Build two real PNG fixtures and a 128x128 square image to return from the fake image gateway.
    const logo1Path = join(dir, 'logo1.png');
    const logo2Path = join(dir, 'logo2.png');
    const squareResponsePath = join(dir, 'resp-square.png');
    const openaiAiLogoPath = join(dir, 'ai-openai.png');
    await exec('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=96x96:d=1', '-frames:v', '1', logo1Path]);
    await exec('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'rgbtestsrc=s=96x96:d=1', '-frames:v', '1', logo2Path]);
    await exec('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x128:d=1', '-frames:v', '1', squareResponsePath]);
    await exec('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'rgbtestsrc=s=128x128:d=1', '-frames:v', '1', openaiAiLogoPath]);
    const logo1Bytes = await readFile(logo1Path);
    const logo2Bytes = await readFile(logo2Path);
    const squareBytes = await readFile(squareResponsePath);
    const openaiAiLogoBytes = await readFile(openaiAiLogoPath);

    let seenLogoKey: string | undefined;
    const assetServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/ailogo/openai.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(openaiAiLogoBytes);
        return;
      }
      if (url.pathname === '/api/ranking') {
        seenLogoKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined;
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
        res.end(
          'name,company,logo_url\r\n' +
            `DeepSeek Super-agent,DeepSeek,${assetBase}/logo1.png\r\n` +
            `OpenAI Dots,OpenAI,${assetBase}/logo1.png\r\n` +
            `BrokenLogo,Broken,${assetBase}/html-error\r\n` +
            `Devin Bot,Cognition,${assetBase}/devin.svg\r\n` +
            `Manus,Butterfly Effect,${assetBase}/logo2.png\r\n`,
        );
        return;
      }
      if (url.pathname === '/logo1.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(logo1Bytes);
        return;
      }
      if (url.pathname === '/logo2.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(logo2Bytes);
        return;
      }
      if (url.pathname === '/devin.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="28" fill="#10b981"/></svg>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>not a logo</body></html>');
    });

    await new Promise<void>((resolve, reject) => {
      assetServer.once('error', reject);
      assetServer.listen(0, '127.0.0.1', () => {
        assetServer.off('error', reject);
        resolve();
      });
    });
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          assetServer.closeAllConnections();
          assetServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );
    const assetAddr = assetServer.address() as AddressInfo;
    const assetBase = `http://127.0.0.1:${assetAddr.port}`;

    let capturedImageRequest: Record<string, unknown> | undefined;
    const apiServer = await FakeLlmServer.start((req, res) => {
      if (req.path === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            chatCompletion(
              JSON.stringify({
                titleEn: 'Top posts of OpenAI Agents in nov 26',
                titleZh: '2026年11月 AI 智能体热门精选',
              }),
            ),
          ),
        );
        return;
      }
      capturedImageRequest = req.body as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: squareBytes.toString('base64') }] }));
    });
    t.after(() => apiServer.close());

    const llm = createOpenAiCompatibleClient(
      {
        name: 'test',
        apiStyle: 'openai-chat',
        baseUrl: `${apiServer.url}/v1`,
        baseUrlEnv: 'LLM_BASE_URL',
        apiKeyEnv: 'LLM_API_KEY',
        apiKey: 'sk-llm',
        model: 'Hy4-flash',
        timeoutMs: 2000,
        maxRetries: 0,
        retryBaseDelayMs: 1,
      },
      logger,
    );
    const imageClient = createOpenAiImageClient(
      {
        apiStyle: 'openai-images',
        baseUrl: `${apiServer.url}/v1`,
        baseUrlEnv: 'IMAGE_BASE_URL',
        apiKeyEnv: 'IMAGE_API_KEY',
        apiKey: 'sk-img',
        model: 'sensenova-u1.5-lite',
        size: '1024x1024',
        timeoutMs: 5000,
        maxRetries: 0,
      },
      logger,
    );

    const outDir = join(dir, 'out');
    const result = await generateAndSplitTitleImage({
      imageClient,
      llm,
      titleEn: 'Top posts of OpenAI Agents in nov 26',
      topic: 'OpenAI Agents',
      period: 'nov 26',
      aiLogoBaseUrl: `${assetBase}/ailogo`,
      apiKey: 'supa-logo-key',
      logoEndpoint: `${assetBase}/api/ranking?fields=name,company,logo_url&format=csv`,
      maxLogos: 10,
      footageOutPath: join(outDir, 'logos-footage.png'),
      squareOutPath: join(outDir, 'title-image-square.png'),
      enOutPath: join(outDir, 'title-image-en.png'),
      zhOutPath: join(outDir, 'title-image-zh.png'),
      stage: 'title-image',
      logger,
    });

    assert.equal(seenLogoKey, 'supa-logo-key');
    assert.deepEqual(result.footage.aiLogoRefs, [`${assetBase}/ailogo/openai.png`]);
    assert.equal(result.footage.logos[0]?.logoUrl, `${assetBase}/ailogo/openai.png`);
    // OpenAI Dots from CSV was deduplicated because ailogo/openai.png already covered OpenAI:
    // total = 1 (ailogo openai) + 3 unique CSV logos (DeepSeek, Devin Bot, Manus) = 4.
    assert.equal(result.footage.logos.length, 4);
    assert.equal(result.titleEn, 'Top posts of OpenAI Agents in nov 26');
    assert.equal(result.titleZh, '2026年11月 AI 智能体热门精选');
    assert.equal(capturedImageRequest?.model, 'sensenova-u1.5-lite');
    assert.equal(capturedImageRequest?.size, '1024x1024');
    assert.ok(String(capturedImageRequest?.prompt).includes('silky-smooth 1:1 square'));

    const squareInfo = validateImageBytes(await readFile(join(outDir, 'title-image-square.png')));
    const enInfo = validateImageBytes(await readFile(join(outDir, 'title-image-en.png')));
    const zhInfo = validateImageBytes(await readFile(join(outDir, 'title-image-zh.png')));
    assert.equal(squareInfo.width, 1024);
    assert.equal(squareInfo.height, 1024);
    assert.equal(enInfo.width, 1024);
    assert.equal(enInfo.height, 512);
    assert.equal(zhInfo.width, 1024);
    assert.equal(zhInfo.height, 512);
  });
});
