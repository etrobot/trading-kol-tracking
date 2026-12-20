import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { PipelineTemplateError } from '../src/lib/errors.js';
import type { ImageClient } from '../src/lib/image/openai-images.js';
import { createOpenAiCompatibleClient } from '../src/lib/llm/openai-compatible.js';
import { PipelineStore } from '../src/lib/storage/pipeline-store.js';
import {
  PERSONAL_AGENT_DEFINITION,
} from '../src/module/models/personal-agent-ranking.js';
import type { GrokPostCandidate } from '../src/module/x/grok-search.js';
import { runPipeline } from '../src/pipeline/core/runner.js';
import type { XhotpostsConfig } from '../src/pipeline/xhotposts/config.js';
import { createRealDeps, type XhotpostsDeps } from '../src/pipeline/xhotposts/deps.js';
import { usedLinksSchema } from '../src/pipeline/xhotposts/history.js';
import { xhotpostsPipeline } from '../src/pipeline/xhotposts/index.js';
import { FakeLlmServer, chatCompletion } from './helpers/fake-llm-server.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

let runCounter = 0;

function baseConfig(dir: string, overrides: Partial<XhotpostsConfig> = {}): XhotpostsConfig {
  return {
    storage: { root: join(dir, 'data'), ...overrides.storage },
    search: {
      queries: ['url:x.com/i/article min_faves:500 lang:en'],
      mode: 'latest',
      tool: 'x_keyword_search',
      maxResultsPerQuery: 10,
      ...overrides.search,
    },
    topicSearch: {
      queryTemplate: 'url:x.com/i/article {{topic}} lang:en min_faves:100',
      mode: 'latest',
      tool: 'x_keyword_search',
      maxResultsPerQuery: 10,
      fallbackToStep1Candidates: true,
      ...overrides.topicSearch,
    },
    grok: {
      binary: 'grok',
      model: null,
      maxTurns: 4,
      timeoutMs: 5000,
      noMemory: true,
      customPromptTemplate: null,
      ...overrides.grok,
    },
    llm: {
      baseUrlEnv: 'LLM_BASE_URL',
      apiKeyEnv: 'LLM_API_KEY',
      modelEnv: 'LLM_MODEL',
      timeoutMs: 2000,
      maxRetries: 0,
      retryBaseDelayMs: 1,
      ...overrides.llm,
    },
    aa: {
      enabled: false,
      apiKeyEnv: 'AA_KEY',
      curlBinary: 'curl',
      endpoint: 'https://artificialanalysis.ai/api/v2/language/models',
      freeFallbackEndpoint: 'https://artificialanalysis.ai/api/v2/language/models/free',
      topModels: 40,
      timeoutMs: 5000,
      ...overrides.aa,
    },
    personalAgents: {
      enabled: false,
      apiKeyEnv: 'SUPA_AGENT_KEY',
      curlBinary: 'curl',
      endpoint:
        'https://supa-agent.xyz/api/ranking?format=csv&fields=name,company,x_product,x_authors,source_code,runtime_architecture,llm_models',
      maxEntries: 100,
      timeoutMs: 5000,
      definition: PERSONAL_AGENT_DEFINITION,
      ...overrides.personalAgents,
    },
    topics: {
      topCount: 3,
      minUnusedLinks: 2,
      maxTokens: 2000,
      ...overrides.topics,
    },
    article: {
      language: 'en',
      maxItems: 10,
      maxTokens: 2000,
      ...overrides.article,
    },
    titleImage: {
      enabled: false,
      image: {
        apiStyle: 'openai-images',
        baseUrlEnv: 'IMAGE_BASE_URL',
        apiKeyEnv: 'IMAGE_API_KEY',
        modelEnv: 'IMAGE_MODEL',
        size: '1024x1024',
        timeoutMs: 5000,
        maxRetries: 0,
      },
      logoEndpoint: 'https://supa-agent.xyz/api/ranking?fields=name,company,logo_url&format=csv',
      apiKeyEnv: 'SUPA_AGENT_KEY',
      curlBinary: 'curl',
      sipsBinary: 'sips',
      ffmpegBinary: 'ffmpeg',
      maxLogos: 25,
      timeoutMs: 5000,
      ...overrides.titleImage,
    },
    history: {
      pipelineId: 'xcliserp',
      ...overrides.history,
    },
    logging: {
      saveRawPayloads: false,
      saveLlmTranscripts: false,
      ...overrides.logging,
    },
  };
}

function makeFakeLlmClient(llmServer: FakeLlmServer) {
  return (logger: Parameters<XhotpostsDeps['createLlm']>[0]) =>
    createOpenAiCompatibleClient(
      {
        name: 'env-default',
        apiStyle: 'openai-chat',
        baseUrl: llmServer.url,
        baseUrlEnv: 'LLM_BASE_URL',
        apiKeyEnv: 'LLM_API_KEY',
        apiKey: 'sk-fake',
        model: 'Hy4-flash',
        timeoutMs: 2000,
        maxRetries: 0,
        retryBaseDelayMs: 1,
      },
      logger,
    );
}

function makeFakeImageClient(): ImageClient {
  return {
    async generate() {
      return { bytes: Buffer.alloc(2048, 0) };
    },
  };
}

const STEP1_CANDIDATES: GrokPostCandidate[] = [
  {
    id: '1001',
    url: 'https://x.com/alice/status/1001',
    rawUrl: 'https://x.com/alice/status/1001',
    author: 'alice',
    authorName: 'Alice',
    likes: 1200,
    summary: 'Previous viral topic post 1.',
    query: 'q1',
  },
  {
    id: '1002',
    url: 'https://x.com/bob/status/1002',
    rawUrl: 'https://x.com/bob/status/1002',
    author: 'bob',
    authorName: 'Bob',
    likes: 1100,
    summary: 'Previous viral topic post 2.',
    query: 'q1',
  },
  {
    id: '1003',
    url: 'https://x.com/carol/status/1003',
    rawUrl: 'https://x.com/carol/status/1003',
    author: 'carol',
    authorName: 'Carol',
    likes: 1050,
    summary: 'Previous viral topic post 3.',
    query: 'q1',
  },
  {
    id: '1004',
    url: 'https://x.com/erintwalsh_/status/1004',
    rawUrl: 'https://x.com/erintwalsh_/status/1004',
    author: 'erintwalsh_',
    authorName: 'Erin Walsh',
    likes: 900,
    summary: 'Antigravity CLI adds Gemini 4 Neon support.',
    query: 'q1',
  },
  {
    id: '1005',
    url: 'https://x.com/dan/status/1005',
    rawUrl: 'https://x.com/dan/status/1005',
    author: 'dan',
    authorName: 'Dan',
    likes: 850,
    summary: 'Deep dive into Gemini 4 Neon coding benchmarks.',
    query: 'q1',
  },
];

describe('xhotposts orchestration', () => {
  it('runs 2-step Grok-search + LLM workflow without FxTwitter, outputs X links with short intros, and stores used links in xcliserp store', async (t) => {
    const dir = await makeTmpDir('xhotposts-ok');
    const seenQueries: string[] = [];
    const aaMarkdown = '| Rank | Model | Intelligence |\n| --- | --- | --- |\n| 1 | Gemini 4 Neon (Xhigh) | 61.5 |';
    const paCsv = 'name,company,x_product,x_authors,source_code,runtime_architecture,llm_models\nManus,Butterfly Effect,,ManusAI,Closed Source,Cloud-VM,Undisclosed\n';
    const paMarkdown =
      '| Rank | Name | Company | X Product | X Authors | Source Code | Architecture | LLM Models |\n' +
      '| --- | --- | --- | --- | --- | --- | --- | --- |\n' +
      '| 1 | Manus | Butterfly Effect | - | ManusAI | Closed Source | Cloud-VM | Undisclosed |\n';

    const llmServer = await FakeLlmServer.start((req, res) => {
      const body = req.body as { messages: Array<{ content: string }> };
      const sys = body.messages[0]?.content ?? '';
      const usr = body.messages[1]?.content ?? '';
      assert.ok(sys.includes(aaMarkdown));
      assert.ok(sys.includes(PERSONAL_AGENT_DEFINITION));
      assert.ok(sys.includes(paMarkdown.trim()));
      assert.ok(sys.includes('strictly background knowledge'));
      assert.ok(sys.includes('Do not integrate'));

      if (sys.includes('Pick the top 3 viral topics')) {
        const parsed = JSON.parse(usr) as { candidates: Array<{ id: string }> };
        assert.equal(parsed.candidates.length, 5);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            chatCompletion(
              JSON.stringify({
                topics: [
                  {
                    topic: 'Old Viral Topic',
                    searchKeywords: 'Old Viral Topic',
                    reason: 'Highest raw likes',
                    links: [
                      'https://x.com/alice/status/1001',
                      'https://x.com/bob/status/1002',
                      'https://x.com/carol/status/1003',
                    ],
                  },
                  {
                    topic: 'Gemini 4 Neon',
                    searchKeywords: 'Gemini 4 Neon',
                    reason: 'Two fresh viral articles',
                    links: [
                      'https://x.com/erintwalsh_/status/1004',
                      'https://x.com/dan/status/1005',
                    ],
                  },
                  {
                    topic: 'Single Link Topic',
                    searchKeywords: 'Single Link',
                    reason: 'Only one post',
                    links: ['https://x.com/carol/status/1003'],
                  },
                ],
              }),
            ),
          ),
        );
        return;
      }

      const payload = JSON.parse(usr) as {
        topic: string;
        targetTitle: string;
        searchResults: { candidates: Array<{ id: string }> };
      };
      assert.equal(payload.topic, 'Gemini 4 Neon');
      assert.equal(payload.targetTitle, 'Top posts of Gemini 4 Neon in nov 26');
      assert.ok(payload.searchResults.candidates.some((c) => c.id === '1006'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              title: 'Top posts of Gemini 4 Neon in nov 26',
              overview: 'Curated X articles covering Gemini 4 Neon releases, benchmarks, and pricing.',
              items: [
                {
                  url: 'https://x.com/erintwalsh_/status/1004',
                  author: 'erintwalsh_',
                  likes: 900,
                  intro: 'Covers the Antigravity CLI release adding Gemini 4 Neon support.',
                },
                {
                  url: 'https://x.com/dan/status/1005',
                  author: 'dan',
                  likes: 850,
                  intro: 'Walks through Gemini 4 Neon coding benchmarks and tool-use results.',
                },
                {
                  url: 'https://x.com/eve/status/1006',
                  author: 'eve',
                  likes: 320,
                  intro: 'Breaks down Gemini 4 Neon pricing and long-context efficiency.',
                },
              ],
              conclusion: 'Together, these updates highlight Gemini 4 Neon momentum across CLI tools, benchmarks, and pricing.',
            }),
          ),
        ),
      );
    });
    t.after(() => llmServer.close());

    const config = baseConfig(dir, {
      aa: { ...baseConfig(dir).aa, enabled: true },
      personalAgents: { ...baseConfig(dir).personalAgents, enabled: true },
      titleImage: { ...baseConfig(dir).titleImage, enabled: true },
    });
    const configPath = join(dir, 'xhotposts-ok.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const prevAaKey = process.env.AA_KEY;
    const prevSupaKey = process.env.SUPA_AGENT_KEY;
    process.env.AA_KEY = 'aa-test-key';
    process.env.SUPA_AGENT_KEY = 'supa-test-key';
    t.after(() => {
      if (prevAaKey === undefined) delete process.env.AA_KEY;
      else process.env.AA_KEY = prevAaKey;
      if (prevSupaKey === undefined) delete process.env.SUPA_AGENT_KEY;
      else process.env.SUPA_AGENT_KEY = prevSupaKey;
    });

    const xcliserpStore = new PipelineStore(config.storage.root, 'xcliserp');
    await xcliserpStore.writeJson('history', 'used-links', {
      links: ['https://x.com/alice/status/1001'],
    });

    const deps: XhotpostsDeps = {
      async preflight() {
        // Fake preflight.
      },
      async fetchAaRanking(opts) {
        assert.equal(opts.apiKey, 'aa-test-key');
        return {
          endpointUsed: opts.endpoint,
          tier: 'free',
          fetchedAt: '2026-11-29T00:00:00.000Z',
          totalModels: 1,
          rankedModelsCount: 1,
          topModels: [
            {
              id: 'm1',
              name: 'Gemini 4 Neon (Xhigh)',
              slug: 'gemini-4-neon',
              creator: 'Google',
              releaseDate: '2026-11-18',
              intelligenceIndex: 61.5,
              codingIndex: null,
              agenticIndex: null,
              priceInPer1m: 3,
              priceOutPer1m: 15,
              outputTokensPerSec: 115.6,
            },
          ],
          markdownTable: aaMarkdown,
          durationMs: 10,
        };
      },
      async fetchPersonalAgentRanking(opts) {
        assert.equal(opts.apiKey, 'supa-test-key');
        return {
          endpointUsed: opts.endpoint,
          fetchedAt: '2026-11-29T00:00:01.000Z',
          totalEntries: 1,
          entries: [
            {
              name: 'Manus',
              company: 'Butterfly Effect',
              xProduct: null,
              xAuthors: 'ManusAI',
              sourceCode: 'Closed Source',
              runtimeArchitecture: 'Cloud-VM',
              llmModels: 'Undisclosed',
            },
          ],
          rawCsv: paCsv,
          markdownTable: paMarkdown,
          durationMs: 12,
        };
      },
      async searchWithGrok(query) {
        seenQueries.push(query);
        const isStep2 = query.includes('Gemini 4 Neon');
        const candidates: GrokPostCandidate[] = isStep2
          ? [
              {
                id: '1006',
                url: 'https://x.com/eve/status/1006',
                rawUrl: 'https://x.com/eve/status/1006',
                author: 'eve',
                authorName: 'Eve',
                likes: 320,
                summary: 'Gemini 4 Neon pricing breakdown.',
                query,
              },
              STEP1_CANDIDATES[3]!,
            ]
          : STEP1_CANDIDATES;
        return {
          query,
          prompt: 'p',
          candidates,
          rawEnvelope: { text: 'ok' },
          stdout: '{}',
          sessionId: 's1',
          requestId: 'r1',
          costUsd: 0.01,
          usage: null,
          durationMs: 25,
        };
      },
      createLlm: makeFakeLlmClient(llmServer),
      createImage: () => makeFakeImageClient(),
      async generateTitleImage(opts) {
        assert.equal(opts.titleEn, 'Top posts of Gemini 4 Neon in nov 26');
        assert.equal(opts.apiKey, 'supa-test-key');
        await writeFile(opts.footageOutPath, Buffer.alloc(2048, 1));
        await writeFile(opts.squareOutPath, Buffer.alloc(2048, 2));
        await writeFile(opts.enOutPath, Buffer.alloc(2048, 3));
        await writeFile(opts.zhOutPath, Buffer.alloc(2048, 4));
        return {
          titleEn: 'Top posts of Gemini 4 Neon in nov 26',
          titleZh: '2026年11月 Gemini 4 Neon 热门推文精选',
          prompt: 'dual banner prompt',
          footage: {
            collagePath: opts.footageOutPath,
            collageInfo: { mime: 'image/png', width: 256, height: 256, bytes: 2048 },
            logos: [
              {
                name: 'Manus',
                company: 'Butterfly Effect',
                logoUrl: 'https://manus.im/favicon.ico',
                pngBase64: 'AAAA',
              },
            ],
            aiLogoRefs: [],
            durationMs: 15,
          },
          square: { path: opts.squareOutPath, mime: 'image/png', width: 1024, height: 1024, bytes: 2048 },
          split: {
            source: { mime: 'image/png', width: 1024, height: 1024, bytes: 2048 },
            top: { path: opts.enOutPath, mime: 'image/png', width: 1024, height: 512, bytes: 2048 },
            bottom: { path: opts.zhOutPath, mime: 'image/png', width: 1024, height: 512, bytes: 2048 },
          },
        };
      },
      now: () => new Date(2026, 10, 28),
    };

    runCounter += 1;
    const outcome = await runPipeline({
      definition: xhotpostsPipeline,
      configPath,
      config,
      overrides: {},
      deps,
      storageRoot: config.storage.root,
      runId: `xhotposts-ok-${runCounter}`,
    });

    assert.deepEqual(seenQueries, [
      'url:x.com/i/article min_faves:500 lang:en',
      'url:x.com/i/article Gemini 4 Neon lang:en min_faves:100',
    ]);

    const manifest = JSON.parse(await readFile(join(outcome.runDir, 'run.json'), 'utf8')) as {
      status: string;
      stages: Array<{ id: string; status: string }>;
      result: {
        selectedTopic: string;
        topicQuery: string;
        articleTitle: string;
        articleItemsCount: number;
        usedLinksAddedCount: number;
        personalAgentIncluded?: boolean;
        titleImageIncluded?: boolean;
      };
    };
    assert.equal(manifest.status, 'succeeded');
    assert.deepEqual(
      manifest.stages.map((s) => [s.id, s.status]),
      [
        ['preflight', 'succeeded'],
        ['step1-search-and-pick', 'succeeded'],
        ['step2-search-and-write', 'succeeded'],
        ['title-image', 'succeeded'],
      ],
    );
    assert.equal(manifest.result.selectedTopic, 'Gemini 4 Neon');
    assert.equal(manifest.result.topicQuery, 'url:x.com/i/article Gemini 4 Neon lang:en min_faves:100');
    assert.equal(manifest.result.articleTitle, 'Top posts of Gemini 4 Neon in nov 26');
    assert.equal(manifest.result.articleItemsCount, 3);
    assert.equal(manifest.result.usedLinksAddedCount, 3);

    const articleMd = await readFile(join(outcome.runDir, 'artifacts', 'article.md'), 'utf8');
    assert.ok(articleMd.startsWith('# Top posts of Gemini 4 Neon in nov 26'));
    assert.ok(articleMd.includes('https://x.com/erintwalsh_/status/1004'));
    assert.ok(articleMd.includes('https://x.com/dan/status/1005'));
    assert.ok(articleMd.includes('https://x.com/eve/status/1006'));
    assert.ok(
      articleMd.trimEnd().endsWith(
        'Together, these updates highlight Gemini 4 Neon momentum across CLI tools, benchmarks, and pricing.',
      ),
    );
    assert.ok(!articleMd.includes('## Sources'));

    const aaArtifact = await readFile(join(outcome.runDir, 'artifacts', 'aa-ranking.md'), 'utf8');
    assert.equal(aaArtifact, aaMarkdown);
    const paCsvArtifact = await readFile(join(outcome.runDir, 'artifacts', 'ranking.csv'), 'utf8');
    assert.equal(paCsvArtifact, paCsv);
    const paMdArtifact = await readFile(join(outcome.runDir, 'artifacts', 'personal-agent-ranking.md'), 'utf8');
    assert.ok(paMdArtifact.includes(PERSONAL_AGENT_DEFINITION));
    assert.ok(paMdArtifact.includes(paMarkdown));
    assert.equal(manifest.result.personalAgentIncluded, true);
    assert.equal(manifest.result.titleImageIncluded, true);
    const titleJson = JSON.parse(await readFile(join(outcome.runDir, 'artifacts', 'title-image.json'), 'utf8')) as {
      titleEn: string;
      titleZh: string;
      enBanner: { width: number; height: number };
      zhBanner: { width: number; height: number };
    };
    assert.equal(titleJson.enBanner.width, 1024);
    assert.equal(titleJson.enBanner.height, 512);
    assert.equal(titleJson.zhBanner.width, 1024);
    assert.equal(titleJson.zhBanner.height, 512);

    const usedAfter = await xcliserpStore.readJson('history', 'used-links', usedLinksSchema);
    assert.deepEqual(usedAfter?.links, [
      'https://x.com/alice/status/1001',
      'https://x.com/erintwalsh_/status/1004',
      'https://x.com/dan/status/1005',
      'https://x.com/eve/status/1006',
    ]);
  });

  it('fails with XHOTPOSTS_NO_ELIGIBLE_TOPIC when all topics have <=1 unused links and leaves used-links untouched', async (t) => {
    const dir = await makeTmpDir('xhotposts-none');

    const llmServer = await FakeLlmServer.start((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              topics: [
                {
                  topic: 'Old Viral Topic',
                  searchKeywords: 'Old Viral Topic',
                  reason: 'Already mostly used',
                  links: ['https://x.com/alice/status/1001', 'https://x.com/bob/status/1002'],
                },
              ],
            }),
          ),
        ),
      );
    });
    t.after(() => llmServer.close());

    const config = baseConfig(dir);
    const configPath = join(dir, 'xhotposts.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const xcliserpStore = new PipelineStore(config.storage.root, 'xcliserp');
    await xcliserpStore.writeJson('history', 'used-links', {
      links: ['https://x.com/alice/status/1001'],
    });

    const deps: XhotpostsDeps = {
      async preflight() {
        // Fake preflight.
      },
      async fetchAaRanking() {
        throw new Error('unused');
      },
      async fetchPersonalAgentRanking() {
        throw new Error('unused');
      },
      async searchWithGrok(query) {
        return {
          query,
          prompt: 'p',
          candidates: STEP1_CANDIDATES.slice(0, 2),
          rawEnvelope: {},
          stdout: '{}',
          sessionId: null,
          requestId: null,
          costUsd: null,
          usage: null,
          durationMs: 10,
        };
      },
      createLlm: makeFakeLlmClient(llmServer),
      createImage: () => makeFakeImageClient(),
      async generateTitleImage() {
        throw new Error('unused');
      },
    };

    runCounter += 1;
    const runId = `xhotposts-none-${runCounter}`;
    await assert.rejects(
      runPipeline({
        definition: xhotpostsPipeline,
        configPath,
        config,
        overrides: {},
        deps,
        storageRoot: config.storage.root,
        runId,
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XHOTPOSTS_NO_ELIGIBLE_TOPIC',
    );

    const manifest = JSON.parse(
      await readFile(join(config.storage.root, 'pipelines', 'xhotposts', 'runs', runId, 'run.json'), 'utf8'),
    ) as { status: string; stages: Array<{ id: string; status: string }> };
    assert.equal(manifest.status, 'failed');
    assert.deepEqual(
      manifest.stages.map((s) => [s.id, s.status]),
      [
        ['preflight', 'succeeded'],
        ['step1-search-and-pick', 'failed'],
        ['step2-search-and-write', 'not-run'],
        ['title-image', 'not-run'],
      ],
    );

    const usedAfter = await xcliserpStore.readJson('history', 'used-links', usedLinksSchema);
    assert.deepEqual(usedAfter?.links, ['https://x.com/alice/status/1001']);
  });

  it('falls back to Step 1 candidates when Step 2 search returns empty, or fails when fallbackToStep1Candidates is false', async (t) => {
    const dir = await makeTmpDir('xhotposts-fallback');

    const llmServer = await FakeLlmServer.start((req, res) => {
      const body = req.body as { messages: Array<{ content: string }> };
      const sys = body.messages[0]?.content ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      if (sys.includes('Pick the top 3 viral topics')) {
        res.end(
          JSON.stringify(
            chatCompletion(
              JSON.stringify({
                topics: [
                  {
                    topic: 'Gemini 4 Neon',
                    searchKeywords: 'Gemini 4 Neon',
                    reason: 'Trending',
                    links: ['https://x.com/erintwalsh_/status/1004', 'https://x.com/dan/status/1005'],
                  },
                ],
              }),
            ),
          ),
        );
        return;
      }
      res.end(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              title: 'Top posts of Gemini 4 Neon in nov 26',
              overview: 'Curated links about Gemini 4 Neon.',
              items: [
                {
                  url: 'https://x.com/erintwalsh_/status/1004',
                  intro: 'Release notes covering Gemini 4 Neon in Antigravity CLI.',
                },
                {
                  url: 'https://x.com/dan/status/1005',
                  intro: 'Coding benchmarks for Gemini 4 Neon.',
                },
              ],
              conclusion: 'Overall, Gemini 4 Neon shows solid adoption across tooling and coding evaluations.',
            }),
          ),
        ),
      );
    });
    t.after(() => llmServer.close());

    const makeDeps = (): XhotpostsDeps => ({
      async preflight() {
        // Fake preflight.
      },
      async fetchAaRanking() {
        throw new Error('unused');
      },
      async fetchPersonalAgentRanking() {
        throw new Error('unused');
      },
      async searchWithGrok(query) {
        const isStep2 = query.includes('Gemini 4 Neon');
        return {
          query,
          prompt: 'p',
          candidates: isStep2 ? [] : STEP1_CANDIDATES.slice(3, 5),
          rawEnvelope: {},
          stdout: '{}',
          sessionId: null,
          requestId: null,
          costUsd: null,
          usage: null,
          durationMs: 10,
        };
      },
      createLlm: makeFakeLlmClient(llmServer),
      createImage: () => makeFakeImageClient(),
      async generateTitleImage() {
        throw new Error('unused');
      },
      now: () => new Date(2026, 10, 28),
    });

    const configFallback = baseConfig(dir, {
      topicSearch: { ...baseConfig(dir).topicSearch, fallbackToStep1Candidates: true },
    });
    const configPathFallback = join(dir, 'xhotposts-fb.json');
    await writeFile(configPathFallback, JSON.stringify(configFallback), 'utf8');

    runCounter += 1;
    const okOutcome = await runPipeline({
      definition: xhotpostsPipeline,
      configPath: configPathFallback,
      config: configFallback,
      overrides: {},
      deps: makeDeps(),
      storageRoot: configFallback.storage.root,
      runId: `xhotposts-fb-ok-${runCounter}`,
    });
    assert.equal(okOutcome.state.step2Candidates?.length, 2);

    const configNoFallback = baseConfig(dir, {
      storage: { root: join(dir, 'data-nofb') },
      topicSearch: { ...baseConfig(dir).topicSearch, fallbackToStep1Candidates: false },
    });
    const configPathNoFallback = join(dir, 'xhotposts-nofb.json');
    await writeFile(configPathNoFallback, JSON.stringify(configNoFallback), 'utf8');

    runCounter += 1;
    await assert.rejects(
      runPipeline({
        definition: xhotpostsPipeline,
        configPath: configPathNoFallback,
        config: configNoFallback,
        overrides: {},
        deps: makeDeps(),
        storageRoot: configNoFallback.storage.root,
        runId: `xhotposts-fb-fail-${runCounter}`,
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XHOTPOSTS_NO_TOPIC_POSTS',
    );
  });

  it('validates .env LLM and AA credentials during createRealDeps preflight', async () => {
    const dir = await makeTmpDir('xhotposts-realdeps');
    const config = baseConfig(dir, {
      grok: { ...baseConfig(dir).grok, binary: process.execPath },
      aa: { ...baseConfig(dir).aa, enabled: true, curlBinary: process.execPath },
      personalAgents: { ...baseConfig(dir).personalAgents, enabled: true, curlBinary: process.execPath },
      titleImage: {
        ...baseConfig(dir).titleImage,
        enabled: true,
        curlBinary: process.execPath,
        sipsBinary: process.execPath,
        ffmpegBinary: process.execPath,
      },
    });
    const deps = createRealDeps(config);

    const prevBase = process.env.LLM_BASE_URL;
    const prevKey = process.env.LLM_API_KEY;
    const prevModel = process.env.LLM_MODEL;
    const prevAa = process.env.AA_KEY;
    const prevSupa = process.env.SUPA_AGENT_KEY;
    const prevImgBase = process.env.IMAGE_BASE_URL;
    const prevImgKey = process.env.IMAGE_API_KEY;
    const prevImgModel = process.env.IMAGE_MODEL;

    try {
      process.env.LLM_BASE_URL = 'https://llm.example.test/v1';
      process.env.LLM_API_KEY = 'sk-test';
      delete process.env.LLM_MODEL;
      delete process.env.AA_KEY;
      delete process.env.SUPA_AGENT_KEY;
      delete process.env.IMAGE_MODEL;
      await assert.rejects(deps.preflight(), (err: unknown) => (err as { code?: string }).code === 'ENV_MISSING');

      process.env.LLM_MODEL = 'Hy4-flash';
      await assert.rejects(
        deps.preflight(),
        (err: unknown) => (err as { code?: string; context?: { name?: string } }).code === 'ENV_MISSING' && (err as { context?: { name?: string } }).context?.name === 'AA_KEY',
      );

      process.env.AA_KEY = 'aa-test';
      await assert.rejects(
        deps.preflight(),
        (err: unknown) =>
          (err as { code?: string; context?: { name?: string } }).code === 'ENV_MISSING' &&
          (err as { context?: { name?: string } }).context?.name === 'SUPA_AGENT_KEY',
      );

      process.env.SUPA_AGENT_KEY = 'supa-test';
      process.env.IMAGE_BASE_URL = 'https://img.example.test/v1';
      process.env.IMAGE_API_KEY = 'sk-img-test';
      await assert.rejects(
        deps.preflight(),
        (err: unknown) =>
          (err as { code?: string; context?: { name?: string } }).code === 'ENV_MISSING' &&
          (err as { context?: { name?: string } }).context?.name === 'IMAGE_MODEL',
      );

      process.env.IMAGE_MODEL = 'sensenova-u1.5-lite';
      await deps.preflight();
    } finally {
      if (prevBase === undefined) delete process.env.LLM_BASE_URL;
      else process.env.LLM_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = prevKey;
      if (prevModel === undefined) delete process.env.LLM_MODEL;
      else process.env.LLM_MODEL = prevModel;
      if (prevAa === undefined) delete process.env.AA_KEY;
      else process.env.AA_KEY = prevAa;
      if (prevSupa === undefined) delete process.env.SUPA_AGENT_KEY;
      else process.env.SUPA_AGENT_KEY = prevSupa;
      if (prevImgBase === undefined) delete process.env.IMAGE_BASE_URL;
      else process.env.IMAGE_BASE_URL = prevImgBase;
      if (prevImgKey === undefined) delete process.env.IMAGE_API_KEY;
      else process.env.IMAGE_API_KEY = prevImgKey;
      if (prevImgModel === undefined) delete process.env.IMAGE_MODEL;
      else process.env.IMAGE_MODEL = prevImgModel;
    }
  });

  it('fetches fresh AA model rankings and fresh Personal Agent CSV on every run without cross-run caching', async (t) => {
    const dir = await makeTmpDir('xhotposts-fresh');
    let round = 0;
    let aaFetches = 0;
    let paFetches = 0;
    const seenSystems: string[] = [];

    const llmServer = await FakeLlmServer.start((req, res) => {
      const body = req.body as { messages: Array<{ content: string }> };
      const sys = body.messages[0]?.content ?? '';
      seenSystems.push(sys);
      res.writeHead(200, { 'content-type': 'application/json' });
      const offset = (round - 1) * 10;
      const id1 = String(2001 + offset);
      const id2 = String(2002 + offset);
      const id3 = String(2003 + offset);

      if (sys.includes('Pick the top 3 viral topics')) {
        res.end(
          JSON.stringify(
            chatCompletion(
              JSON.stringify({
                topics: [
                  {
                    topic: `Fresh Model Wave ${round}`,
                    searchKeywords: `Fresh Model Wave ${round}`,
                    reason: 'Fresh viral posts',
                    links: [`https://x.com/alice/status/${id1}`, `https://x.com/bob/status/${id2}`],
                  },
                ],
              }),
            ),
          ),
        );
        return;
      }

      res.end(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              title: `Top posts of Fresh Model Wave ${round} in nov 26`,
              overview: `Curated collection for round ${round}.`,
              items: [
                { url: `https://x.com/alice/status/${id1}`, intro: 'Post one summary.' },
                { url: `https://x.com/bob/status/${id2}`, intro: 'Post two summary.' },
                { url: `https://x.com/eve/status/${id3}`, intro: 'Post three summary.' },
              ],
              conclusion: `Takeaway closing out round ${round} curated posts.`,
            }),
          ),
        ),
      );
    });
    t.after(() => llmServer.close());

    const config = baseConfig(dir, {
      aa: { ...baseConfig(dir).aa, enabled: true },
      personalAgents: { ...baseConfig(dir).personalAgents, enabled: true },
    });
    const configPath = join(dir, 'xhotposts-fresh.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const prevAa = process.env.AA_KEY;
    const prevSupa = process.env.SUPA_AGENT_KEY;
    process.env.AA_KEY = 'aa-key';
    process.env.SUPA_AGENT_KEY = 'supa-key';
    t.after(() => {
      if (prevAa === undefined) delete process.env.AA_KEY;
      else process.env.AA_KEY = prevAa;
      if (prevSupa === undefined) delete process.env.SUPA_AGENT_KEY;
      else process.env.SUPA_AGENT_KEY = prevSupa;
    });

    const deps: XhotpostsDeps = {
      async preflight() {
        // Fake preflight.
      },
      async fetchAaRanking(opts) {
        aaFetches += 1;
        return {
          endpointUsed: opts.endpoint,
          tier: 'free',
          fetchedAt: `2026-11-29T00:0${round}:00.000Z`,
          totalModels: round,
          rankedModelsCount: 1,
          topModels: [],
          markdownTable: `| Rank | Model | Intelligence |\n| --- | --- | --- |\n| 1 | Model v${round} | ${60 + round}.0 |\n`,
          durationMs: 5,
        };
      },
      async fetchPersonalAgentRanking(opts) {
        paFetches += 1;
        return {
          endpointUsed: opts.endpoint,
          fetchedAt: `2026-11-29T00:0${round}:01.000Z`,
          totalEntries: round,
          entries: [],
          rawCsv: `name,company\nAgent v${round},Org ${round}\n`,
          markdownTable: `| Rank | Name | Company |\n| --- | --- | --- |\n| 1 | Agent v${round} | Org ${round} |\n`,
          durationMs: 5,
        };
      },
      async searchWithGrok(query) {
        const offset = (round - 1) * 10;
        const isStep2 = query.includes('Fresh Model Wave');
        const id1 = String(2001 + offset);
        const id2 = String(2002 + offset);
        const id3 = String(2003 + offset);
        return {
          query,
          prompt: 'p',
          candidates: isStep2
            ? [
                {
                  id: id3,
                  url: `https://x.com/eve/status/${id3}`,
                  rawUrl: `https://x.com/eve/status/${id3}`,
                  author: 'eve',
                  authorName: 'Eve',
                  likes: 400,
                  summary: `Wave ${round} post 3`,
                  query,
                },
              ]
            : [
                {
                  id: id1,
                  url: `https://x.com/alice/status/${id1}`,
                  rawUrl: `https://x.com/alice/status/${id1}`,
                  author: 'alice',
                  authorName: 'Alice',
                  likes: 900,
                  summary: `Wave ${round} post 1`,
                  query,
                },
                {
                  id: id2,
                  url: `https://x.com/bob/status/${id2}`,
                  rawUrl: `https://x.com/bob/status/${id2}`,
                  author: 'bob',
                  authorName: 'Bob',
                  likes: 800,
                  summary: `Wave ${round} post 2`,
                  query,
                },
              ],
          rawEnvelope: {},
          stdout: '{}',
          sessionId: null,
          requestId: null,
          costUsd: null,
          usage: null,
          durationMs: 10,
        };
      },
      createLlm: makeFakeLlmClient(llmServer),
      createImage: () => makeFakeImageClient(),
      async generateTitleImage() {
        throw new Error('unused');
      },
      now: () => new Date(2026, 10, 28),
    };

    round = 1;
    const out1 = await runPipeline({
      definition: xhotpostsPipeline,
      configPath,
      config,
      overrides: {},
      deps,
      storageRoot: config.storage.root,
      runId: 'fresh-run-1',
    });

    round = 2;
    const out2 = await runPipeline({
      definition: xhotpostsPipeline,
      configPath,
      config,
      overrides: {},
      deps,
      storageRoot: config.storage.root,
      runId: 'fresh-run-2',
    });

    assert.equal(aaFetches, 2);
    assert.equal(paFetches, 2);
    assert.equal(seenSystems.length, 4);
    assert.ok(seenSystems[0]?.includes('Model v1') && seenSystems[0]?.includes('Agent v1'));
    assert.ok(seenSystems[1]?.includes('Model v1') && seenSystems[1]?.includes('Agent v1'));
    assert.ok(seenSystems[2]?.includes('Model v2') && seenSystems[2]?.includes('Agent v2'));
    assert.ok(seenSystems[3]?.includes('Model v2') && seenSystems[3]?.includes('Agent v2'));
    assert.ok(!seenSystems[2]?.includes('Model v1') && !seenSystems[2]?.includes('Agent v1'));

    const run2Aa = await readFile(join(out2.runDir, 'artifacts', 'aa-ranking.md'), 'utf8');
    const run2Csv = await readFile(join(out2.runDir, 'artifacts', 'ranking.csv'), 'utf8');
    const run2Manifest = JSON.parse(await readFile(join(out2.runDir, 'run.json'), 'utf8')) as {
      result: { aaFetchedAt: string; personalAgentFetchedAt: string };
    };
    const run1Manifest = JSON.parse(await readFile(join(out1.runDir, 'run.json'), 'utf8')) as {
      result: { aaFetchedAt: string; personalAgentFetchedAt: string };
    };
    assert.ok(run2Aa.includes('Model v2'));
    assert.ok(run2Csv.includes('Agent v2'));
    assert.notEqual(run2Manifest.result.aaFetchedAt, run1Manifest.result.aaFetchedAt);
    assert.notEqual(run2Manifest.result.personalAgentFetchedAt, run1Manifest.result.personalAgentFetchedAt);
  });
});
