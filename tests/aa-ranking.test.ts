import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { PipelineTemplateError } from '../src/lib/errors.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import {
  fetchAaRankingBoard,
  parseAaPagePayload,
  tidyAaRankingBoard,
} from '../src/module/models/aa-ranking.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

async function makeLogger(): Promise<JsonlLogger> {
  const dir = await makeTmpDir('aa-ranking');
  return new JsonlLogger({ file: join(dir, 'events.jsonl'), runId: 'r1', pipelineId: 'xhotposts' });
}

describe('aa-ranking', () => {
  it('tidies parsed models into a sorted Markdown table', () => {
    const page = parseAaPagePayload(
      JSON.stringify({
        tier: 'free',
        data: [
          {
            id: 'm1',
            name: 'Model B | Fast',
            slug: 'model-b',
            release_date: '2026-10-01',
            model_creator: { name: 'CreatorOne' },
            evaluations: { artificial_analysis_intelligence_index: 52.3 },
            pricing: { price_1m_input_tokens: 1.5, price_1m_output_tokens: 7.5 },
            performance: { median_output_tokens_per_second: 140.26 },
          },
          {
            id: 'm2',
            name: 'Unscored Model',
            slug: 'unscored',
            release_date: '2026-11-01',
            model_creator: { name: 'CreatorTwo' },
            evaluations: { artificial_analysis_intelligence_index: null },
          },
          {
            id: 'm3',
            name: 'Gemini 4 Neon (Xhigh)',
            slug: 'gemini-4-neon',
            release_date: '2026-11-18',
            model_creator: { name: 'Google' },
            evaluations: { artificial_analysis_intelligence_index: 61.5 },
            pricing: { price_1m_input_tokens: 3, price_1m_output_tokens: 15 },
            performance: { median_output_tokens_per_second: 115.62 },
          },
        ],
      }),
    );

    const tidied = tidyAaRankingBoard(page.models, { topModels: 10, tier: page.tier });
    assert.equal(tidied.rankedCount, 2);
    assert.equal(tidied.topModels[0]?.name, 'Gemini 4 Neon (Xhigh)');
    assert.equal(tidied.topModels[1]?.name, 'Model B | Fast');
    assert.ok(tidied.markdownTable.includes('| Rank | Model | Creator | Release | Intelligence | $/1M In | $/1M Out | Speed (tok/s) |'));
    assert.ok(tidied.markdownTable.includes('| 1 | Gemini 4 Neon (Xhigh) | Google | 2026-11-18 | 61.5 | $3 | $15 | 115.6 |'));
    assert.ok(tidied.markdownTable.includes('| 2 | Model B \\| Fast | CreatorOne | 2026-10-01 | 52.3 | $1.5 | $7.5 | 140.3 |'));
    assert.ok(!tidied.markdownTable.includes('Unscored Model'));
  });

  it('fetches via curl, falls back from 403 /models to paginated /models/free, and sends x-api-key', async (t) => {
    const seenAuth: Array<string | undefined> = [];
    const seenCacheControl: Array<string | undefined> = [];
    const seenUrls: string[] = [];

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seenAuth.push(typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined);
      seenCacheControl.push(typeof req.headers['cache-control'] === 'string' ? req.headers['cache-control'] : undefined);
      seenUrls.push(`${url.pathname}${url.search}`);

      if (url.pathname === '/api/v2/language/models') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Language models list requires a Pro subscription' }));
        return;
      }

      if (url.pathname === '/api/v2/language/models/free') {
        const page = url.searchParams.get('page') ?? '1';
        res.writeHead(200, { 'content-type': 'application/json' });
        if (page === '1') {
          res.end(
            JSON.stringify({
              tier: 'free',
              pagination: { page: 1, page_size: 1, total_pages: 2, has_more: true },
              data: [
                {
                  id: 'a1',
                  name: 'GPT-6.2 Astra (Max)',
                  release_date: '2026-11-17',
                  model_creator: { name: 'OpenAI' },
                  evaluations: { artificial_analysis_intelligence_index: 62.2 },
                  pricing: { price_1m_input_tokens: 8, price_1m_output_tokens: 40 },
                  performance: { median_output_tokens_per_second: 53.95 },
                },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            tier: 'free',
            pagination: { page: 2, page_size: 1, total_pages: 2, has_more: false },
            data: [
              {
                id: 'a2',
                name: 'Claude Fable 5.2 (Max)',
                release_date: '2026-11-09',
                model_creator: { name: 'Anthropic' },
                evaluations: { artificial_analysis_intelligence_index: 64.8 },
                pricing: { price_1m_input_tokens: 8, price_1m_output_tokens: 40 },
                performance: { median_output_tokens_per_second: 90.89 },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(500);
      res.end('boom');
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    const logger = await makeLogger();
    t.after(() => logger.close());

    const result = await fetchAaRankingBoard({
      apiKey: 'aa-secret-key',
      curlBinary: 'curl',
      endpoint: `${base}/api/v2/language/models`,
      freeFallbackEndpoint: `${base}/api/v2/language/models/free`,
      topModels: 10,
      timeoutMs: 5000,
      stage: 'step1-search-and-pick',
      logger,
    });

    assert.equal(result.endpointUsed, `${base}/api/v2/language/models/free`);
    assert.ok(!Number.isNaN(Date.parse(result.fetchedAt)));
    assert.equal(result.totalModels, 2);
    assert.equal(result.rankedModelsCount, 2);
    assert.equal(result.topModels[0]?.name, 'Claude Fable 5.2 (Max)');
    assert.equal(result.topModels[1]?.name, 'GPT-6.2 Astra (Max)');
    assert.deepEqual(seenUrls, [
      '/api/v2/language/models',
      '/api/v2/language/models/free',
      '/api/v2/language/models/free?page=2',
    ]);
    assert.deepEqual(seenAuth, ['aa-secret-key', 'aa-secret-key', 'aa-secret-key']);
    assert.deepEqual(seenCacheControl, ['no-cache', 'no-cache', 'no-cache']);

    await assert.rejects(
      fetchAaRankingBoard({
        apiKey: 'aa-secret-key',
        curlBinary: 'curl',
        endpoint: `${base}/api/v2/language/models/error`,
        topModels: 10,
        timeoutMs: 5000,
        stage: 'step1-search-and-pick',
        logger,
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'AA_FETCH_FAILED',
    );
  });
});
