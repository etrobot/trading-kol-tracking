import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createOpenAiImageClient } from '../src/lib/image/openai-images.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import { buildAiLogoUrl, detectAiCompanySlugs, resolveAiLogoRefs } from '../src/module/image/ai-logos.js';
import { generateImage } from '../src/module/image/generate.js';
import { FakeLlmServer } from './helpers/fake-llm-server.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

function fakePng(width = 64, height = 64, total = 2048): Buffer {
  const buf = Buffer.alloc(total, 0x20);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe('ai-logos', () => {
  it('detects matching AI company slugs in prompt order without false positives', () => {
    assert.equal(buildAiLogoUrl('OpenAI'), 'https://ailogo.yldm.ai/png/light/openai.png');
    assert.deepEqual(
      detectAiCompanySlugs('OpenAI GPT-5 vs Anthropic Claude and DeepSeek with metadata daily updates'),
      ['openai', 'anthropic', 'claude', 'deepseek'],
    );
    assert.deepEqual(
      detectAiCompanySlugs('Custom ref https://ailogo.yldm.ai/png/light/mistral.png for Mistral'),
      ['mistral'],
    );
    assert.deepEqual(detectAiCompanySlugs('A minimal illustration of mountain waves'), []);
  });

  it('attaches https://ailogo refs in generateImage only when prompt references AI companies', async (t) => {
    const dir = await makeTmpDir('ai-logos-gen');
    const logger = new JsonlLogger({ file: join(dir, 'events.jsonl'), runId: 'r1', pipelineId: 'xblog' });
    t.after(() => logger.close());

    const pngBytes = fakePng();
    const logoRequests: string[] = [];
    const logoServer = createServer((req, res) => {
      logoRequests.push(req.url ?? '');
      if (req.url === '/openai.png' || req.url === '/deepseek.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html>not found</html>');
    });
    await new Promise<void>((resolve, reject) => {
      logoServer.once('error', reject);
      logoServer.listen(0, '127.0.0.1', () => {
        logoServer.off('error', reject);
        resolve();
      });
    });
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          logoServer.closeAllConnections();
          logoServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );
    const logoBase = `http://127.0.0.1:${(logoServer.address() as AddressInfo).port}`;

    const directRefs = await resolveAiLogoRefs({
      text: 'OpenAI and MissingCo with DeepSeek',
      explicitSlugs: ['missingco'],
      baseUrl: logoBase,
      logger,
    });
    assert.deepEqual(
      directRefs.map((r) => r.slug),
      ['openai', 'deepseek'],
    );

    const imageServer = await FakeLlmServer.start((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: pngBytes.toString('base64') }] }));
    });
    t.after(() => imageServer.close());

    const imageClient = createOpenAiImageClient(
      {
        apiStyle: 'openai-images',
        baseUrl: `${imageServer.url}/v1`,
        baseUrlEnv: 'IMAGE_BASE_URL',
        apiKeyEnv: 'IMAGE_API_KEY',
        apiKey: 'sk-img',
        model: 'sensenova-u1.5-lite',
        size: '1024x1024',
        timeoutMs: 3000,
        maxRetries: 0,
      },
      logger,
    );

    // 1. Prompt without AI companies makes zero logo requests and sends no `image` field.
    const countBefore = logoRequests.length;
    const plain = await generateImage(
      imageClient,
      'Soft pearl abstract ocean waves, no text.',
      join(dir, 'plain'),
      { stage: 'image', task: 'cover' },
      { aiLogoBaseUrl: logoBase, logger },
    );
    assert.equal(logoRequests.length, countBefore);
    assert.equal(plain.aiLogoRefs, undefined);
    assert.equal((imageServer.requests[0]?.body as Record<string, unknown>).image, undefined);

    // 2. Prompt mentioning OpenAI attaches its resolved ref into imageClient.generate.
    const withOpenAi = await generateImage(
      imageClient,
      'Editorial header featuring OpenAI research breakthroughs',
      join(dir, 'openai'),
      { stage: 'image', task: 'cover' },
      { aiLogoBaseUrl: logoBase, logger },
    );
    assert.deepEqual(withOpenAi.aiLogoRefs, [`${logoBase}/openai.png`]);
    assert.equal(
      (imageServer.requests[1]?.body as Record<string, unknown>).image,
      directRefs[0]?.dataUri,
    );
  });
});
