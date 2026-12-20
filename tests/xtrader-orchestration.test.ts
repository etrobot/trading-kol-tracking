import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { PipelineTemplateError } from '../src/lib/errors.js';
import { createOpenAiCompatibleClient } from '../src/lib/llm/openai-compatible.js';
import { PipelineStore } from '../src/lib/storage/pipeline-store.js';
import type { GrokPostCandidate } from '../src/module/x/grok-search.js';
import type { ReadPost } from '../src/module/x/post-read.js';
import { renderFlowchartArtifacts } from '../src/module/xtrader/flowchart.js';
import { runPipeline } from '../src/pipeline/core/runner.js';
import type { XtraderConfig } from '../src/pipeline/xtrader/config.js';
import { createRealDeps, readReferenceDocument, type XtraderDeps } from '../src/pipeline/xtrader/deps.js';
import { usedPostsSchema } from '../src/pipeline/xtrader/history.js';
import { xtraderPipeline } from '../src/pipeline/xtrader/index.js';
import { FakeLlmServer, chatCompletion } from './helpers/fake-llm-server.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';
import { SAMPLE_FLOWCHART_SPEC } from './helpers/xtrader-fixtures.js';

after(async () => {
  await cleanupTmpDirs();
});

let runCounter = 0;

function baseConfig(dir: string, overrides: Partial<XtraderConfig> = {}): XtraderConfig {
  return {
    storage: { root: join(dir, 'data'), ...overrides.storage },
    reference: {
      file: resolve('docs/xtrader.md'),
      ...overrides.reference,
    },
    search: {
      queries: ['"trade bot" min_faves:50 -filter:nativeretweets -filter:replies'],
      mode: 'latest',
      tool: 'x_keyword_search',
      maxResultsPerQuery: 15,
      minLikes: 50,
      ...overrides.search,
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
    read: {
      enabled: true,
      endpointMode: 'thread',
      providers: ['fxtwitter', 'vxtwitter', 'oembed', 'jina'],
      timeoutMs: 3000,
      maxRetries: 0,
      retryBaseDelayMs: 1,
      fallbackToGrokSummary: true,
      ...overrides.read,
    },
    llm: {
      baseUrlEnv: 'LLM_BASE_URL',
      apiKeyEnv: 'LLM_API_KEY',
      modelEnv: 'LLM_MODEL',
      timeoutMs: 3000,
      maxRetries: 0,
      retryBaseDelayMs: 1,
      ...overrides.llm,
    },
    analysis: {
      maxTokens: 4000,
      ...overrides.analysis,
    },
    article: {
      language: 'zh',
      minChars: 200,
      maxChars: 8000,
      maxTokens: 6000,
      ...overrides.article,
    },
    flowchart: {
      renderPng: false,
      sipsBinary: 'sips',
      timeoutMs: 5000,
      theme: 'mission-control',
      ...overrides.flowchart,
    },
    history: {
      pipelineId: 'xtrader',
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
  return (logger: Parameters<XtraderDeps['createLlm']>[0]) =>
    createOpenAiCompatibleClient(
      {
        name: 'xtrader-test',
        apiStyle: 'openai-chat',
        baseUrl: llmServer.url,
        baseUrlEnv: 'LLM_BASE_URL',
        apiKeyEnv: 'LLM_API_KEY',
        apiKey: 'sk-fake',
        model: 'test-model',
        timeoutMs: 3000,
        maxRetries: 0,
        retryBaseDelayMs: 1,
      },
      logger,
    );
}

const SAMPLE_CANDIDATES: GrokPostCandidate[] = [
  {
    id: '5001',
    url: 'https://x.com/alreadyused/status/5001',
    rawUrl: 'https://x.com/alreadyused/status/5001',
    author: 'alreadyused',
    authorName: 'Already Used',
    likes: 340,
    summary: 'Old trade bot thread already analyzed.',
    query: '"trade bot" min_faves:50',
  },
  {
    id: '5002',
    url: 'https://x.com/lowfav/status/5002',
    rawUrl: 'https://x.com/lowfav/status/5002',
    author: 'lowfav',
    authorName: 'Low Fav',
    likes: 49,
    summary: 'Only 49 likes — must be excluded.',
    query: '"trade bot" min_faves:50',
  },
  {
    id: '5003',
    url: 'https://x.com/botbuilder/status/5003',
    rawUrl: 'https://x.com/botbuilder/status/5003',
    author: 'botbuilder',
    authorName: 'Bot Builder',
    likes: 185,
    summary: 'Built a Claude trade bot with 420% backtest returns in one weekend.',
    query: '"trade bot" min_faves:50',
  },
  {
    id: '5004',
    url: 'https://x.com/quantdev/status/5004',
    rawUrl: 'https://x.com/quantdev/status/5004',
    author: 'quantdev',
    authorName: 'Quant Dev',
    likes: 92,
    summary: 'Open-sourced my crypto trade bot script on GitHub.',
    query: '"trade bot" min_faves:50',
  },
];

function makeFakeReadPost(id: string, author: string, likes: number, text: string): ReadPost {
  return {
    id,
    url: `https://x.com/${author}/status/${id}`,
    providerUsed: 'fxtwitter',
    endpointMode: 'thread',
    author: {
      screenName: author,
      name: author,
      id: `u-${id}`,
      url: `https://x.com/${author}`,
      verified: true,
    },
    createdAt: '2026-12-04T06:00:00.000Z',
    lang: 'en',
    text,
    fullText: text,
    isNoteTweet: true,
    article: null,
    media: [],
    metrics: {
      likes,
      reposts: 24,
      replies: 11,
      bookmarks: 77,
      quotes: 4,
      views: 18400,
    },
    thread: [],
    replies: [],
    quotedPost: null,
    attempts: [{ provider: 'fxtwitter', url: `https://api.fxtwitter.com/2/thread/${id}`, ok: true, status: 200, durationMs: 25 }],
  };
}

function makeFakeLlmHandler() {
  return (req: { body: unknown }, res: { writeHead: (code: number, headers: Record<string, string>) => void; end: (body: string) => void }) => {
    const body = req.body as { messages: Array<{ content: string }> };
    const sys = body.messages[0]?.content ?? '';
    const usr = body.messages[1]?.content ?? '';
    const parsedUser = JSON.parse(usr) as { referenceGuide?: string; targetPost?: { id: string } };
    assert.ok(parsedUser.referenceGuide?.includes('X爆款AI交易教程写作指引'));

    res.writeHead(200, { 'content-type': 'application/json' });
    if (sys.includes('Analyze the provided viral "trade bot" X post')) {
      res.end(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              targetSummary: '作者晒出一个周末用Claude写的交易机器人，主打420%回测收益率，但缺少前视偏差与实盘风控验证。',
              viralHooks: ['420%回测收益率强视觉冲击', '单周末快速搭建的低门槛叙事'],
              positioningGaps: ['停留在黑盒自动交易机器人叙事，而非投研总监指挥舱', '缺少数据清洗与Point-in-Time时间戳校验', '未展示红队验尸淘汰机制'],
              complianceRisks: ['隐含超高回测收益承诺与AI替人自动下单风险'],
              counterAngle: '将单点交易机器人话题降维打击为6智能体AI投研指挥舱：用模块1数据卫生+模块4红队验尸直接枪毙95%伪高收益回测，并明确人类主权扳机。',
              recommendedTitle: '耗时30天打造的AI策略验尸官：它亲手枪毙了我95%的420%高收益回测',
              recommendedModules: ['模块1 数据卫生与PIT对齐', '模块4 红队验尸官酷刑门'],
              evidencePlan: {
                timeSavedExample: '把原本需要2周的数据清洗、对齐与多参数初筛压缩到2小时完成，累计节省78小时人工苦力。',
                redTeamFailureCase: '一个表面夏普3.4的策略在蒙特卡洛收益洗牌与去前视偏差匿名化测试中，实盘模拟夏普直接暴跌至0.21被红队枪毙。',
                pointInTimeComparison: '清洗前直接用调整后财报收盘价导致14处未来函数泄漏；引入as-of Point-in-Time时间戳后，虚假超额收益全部现形。',
              },
              flowchartConcept: {
                title: 'AI投研指挥舱：6智能体量化流水线',
                coreFlowSummary: '数据清洗→情报挖掘→假设工厂→事件驱动回放→红队验尸→人类CIO审核扳机',
                redTeamLoopDescription: '未通过未来函数、幸存者偏差与安慰剂测试的策略全部打回假设工厂重做。',
                humanGateDescription: 'AI只交付研报与偏离度诊断书，最终交易扳机永远由人类亲自扣动。',
              },
            }),
          ),
        ),
      );
      return;
    }

    const bodyText = [
      '最近 X 上又刷屏了一个「周末搭出 420% 回测收益交易机器人」的帖子。我不是在教你让 AI 自动炒股，我是在教你如何以投研总监（CIO）的身份，指挥一支 6 个 AI Agent 的投研军团，把 2 周的人工研究苦力压缩到 2 小时。',
      '',
      '## 为什么 95% 的爆款 Trade Bot 实盘即归零',
      '真正做过量化研究的人都知道，70% 的时间都消耗在数据清洗、幸存者偏差、未来函数与过拟合排雷上。传统 AI 助手只会顺着你的思路凑出一个漂亮的回测曲线。',
      '',
      '## 指挥舱四件套：模块 1 数据卫生 + 模块 4 红队验尸',
      '1. **节省工时计数器**：过去清洗多源行情与财报对齐需要 2 周（80 小时），接入 MCP 金融连接器与 Point-in-Time as-of 时间戳后压缩到 2 小时，单轮研究净省 78 小时。',
      '2. **Point-in-Time 前后对比**：未做 as-of 对齐前，样本存在 42 处缺失与 14 处财报未来函数；对齐后虚假年化直接蒸发。',
      '3. **红队验尸失败案例**：我们在 VectorBT 初筛后接入 NautilusTrader 事件驱动回放，再经过蒙特卡洛洗牌与安慰剂测试，一个夏普 3.4 的「神级策略」在洗牌测试中跌到 0.21，当场被红队验尸官枪毙。',
      '',
      '## 人类主权闭环与下一步',
      '整套流水线严格遵循「AI 出研报与偏离度诊断书 → 人类 CIO 审核 → 人类亲自扣动交易扳机 → AI 自动复盘」，绝不自动下单。评论区回复「指挥舱」，获取模块 0 黄金 15 分钟体验配置清单。',
    ].join('\n');

    res.end(
      JSON.stringify(
        chatCompletion(
          JSON.stringify({
            title: '耗时30天打造的AI策略验尸官：它亲手枪毙了我95%的高收益回测',
            hook: '别再迷信周末写出的 420% 回测交易机器人了——我的 6 智能体指挥舱 2 小时就揪出了它的未来函数。',
            body: bodyText,
            flowchart: SAMPLE_FLOWCHART_SPEC,
            complianceChecklist: {
              humanTriggerExplicit: true,
              noGuaranteedReturns: true,
              noAutoOrderExecution: true,
              researchPipelineFocus: true,
            },
          }),
        ),
      ),
    );
  };
}

describe('xtrader orchestration', () => {
  it('searches latest trade bot posts (>49 likes), picks the first unused one, analyzes against docs/xtrader.md, writes rival article + flowchart, and records history', async (t) => {
    const dir = await makeTmpDir('xtrader-ok');
    const llmServer = await FakeLlmServer.start(makeFakeLlmHandler());
    t.after(() => llmServer.close());

    const config = baseConfig(dir);
    const configPath = join(dir, 'xtrader.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const store = new PipelineStore(config.storage.root, 'xtrader');
    await store.writeJson('history', 'used-posts', {
      posts: [
        {
          id: '5001',
          url: 'https://x.com/alreadyused/status/5001',
          usedAt: '2026-12-03T10:00:00.000Z',
        },
      ],
    });

    const readCalls: string[] = [];
    const deps: XtraderDeps = {
      async preflight() {
        // Fake preflight.
      },
      readReference: readReferenceDocument,
      async searchWithGrok(query) {
        return {
          query,
          prompt: 'p',
          candidates: SAMPLE_CANDIDATES,
          rawEnvelope: { text: 'ok' },
          stdout: '{}',
          sessionId: 's1',
          requestId: 'r1',
          costUsd: 0.01,
          usage: null,
          durationMs: 15,
        };
      },
      async readPostWithFallback(target) {
        readCalls.push(target.id);
        return makeFakeReadPost(
          target.id,
          target.author ?? 'botbuilder',
          185,
          'I built an autonomous Claude trade bot in one weekend and backtested 420% annual returns!',
        );
      },
      createLlm: makeFakeLlmClient(llmServer),
      renderFlowchart: renderFlowchartArtifacts,
      now: () => new Date('2026-12-04T08:00:00.000Z'),
    };

    runCounter += 1;
    const outcome = await runPipeline({
      definition: xtraderPipeline,
      configPath,
      config,
      overrides: {},
      deps,
      storageRoot: config.storage.root,
      runId: `xtrader-ok-${runCounter}`,
    });

    assert.deepEqual(readCalls, ['5003']);

    const manifest = JSON.parse(await readFile(join(outcome.runDir, 'run.json'), 'utf8')) as {
      status: string;
      stages: Array<{ id: string; status: string }>;
      result: {
        selectedPostId: string;
        selectedPostUrl: string;
        selectedPostLikes: number;
        articleTitle: string;
        usedPostsAddedCount: number;
        flowchartMermaidPath: string;
        flowchartSvgPath: string;
      };
    };

    assert.equal(manifest.status, 'succeeded');
    assert.deepEqual(
      manifest.stages.map((s) => [s.id, s.status]),
      [
        ['preflight', 'succeeded'],
        ['search-and-pick', 'succeeded'],
        ['analyze-rival', 'succeeded'],
        ['write-rival-article', 'succeeded'],
        ['render-flowchart', 'succeeded'],
      ],
    );
    assert.equal(manifest.result.selectedPostId, '5003');
    assert.equal(manifest.result.selectedPostUrl, 'https://x.com/botbuilder/status/5003');
    assert.equal(manifest.result.selectedPostLikes, 185);
    assert.equal(manifest.result.usedPostsAddedCount, 1);

    const analysisMd = await readFile(join(outcome.runDir, 'artifacts', 'analysis.md'), 'utf8');
    assert.ok(analysisMd.includes('https://x.com/botbuilder/status/5003'));
    assert.ok(analysisMd.includes('## Counter-Positioning Angle'));

    const articleMd = await readFile(join(outcome.runDir, 'artifacts', 'article.md'), 'utf8');
    assert.ok(articleMd.startsWith('# 耗时30天打造的AI策略验尸官'));
    assert.ok(articleMd.includes('https://x.com/botbuilder/status/5003'));
    assert.ok(articleMd.includes('```mermaid'));
    assert.ok(articleMd.includes('./flowchart.svg'));

    const svg = await readFile(manifest.result.flowchartSvgPath, 'utf8');
    assert.ok(svg.includes('CIO COMMAND COCKPIT'));
    const mmd = await readFile(manifest.result.flowchartMermaidPath, 'utf8');
    assert.ok(mmd.includes('flowchart TD'));

    const usedAfter = await store.readJson('history', 'used-posts', usedPostsSchema);
    assert.deepEqual(
      usedAfter?.posts.map((p) => p.id),
      ['5001', '5003'],
    );

    // Second run must skip 5001 and 5003 and automatically pick 5004!
    runCounter += 1;
    const secondOutcome = await runPipeline({
      definition: xtraderPipeline,
      configPath,
      config,
      overrides: {},
      deps,
      storageRoot: config.storage.root,
      runId: `xtrader-ok-second-${runCounter}`,
    });
    assert.equal(secondOutcome.state.selectedPost?.id, '5004');
    assert.deepEqual(readCalls, ['5003', '5004']);
  });

  it('skips candidates whose verified read likes are below minLikes and picks the next qualifying post', async (t) => {
    const dir = await makeTmpDir('xtrader-verified-likes');
    const llmServer = await FakeLlmServer.start(makeFakeLlmHandler());
    t.after(() => llmServer.close());

    const config = baseConfig(dir);
    const configPath = join(dir, 'xtrader.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const readCalls: string[] = [];
    const deps: XtraderDeps = {
      async preflight() {
        // Fake preflight.
      },
      readReference: readReferenceDocument,
      async searchWithGrok(query) {
        return {
          query,
          prompt: 'p',
          candidates: [
            {
              id: '6001',
              url: 'https://x.com/unverified/status/6001',
              rawUrl: 'https://x.com/unverified/status/6001',
              author: 'unverified',
              authorName: null,
              likes: null,
              summary: 'Unknown likes in Grok output.',
              query,
            },
            {
              id: '6002',
              url: 'https://x.com/realhit/status/6002',
              rawUrl: 'https://x.com/realhit/status/6002',
              author: 'realhit',
              authorName: 'Real Hit',
              likes: null,
              summary: 'Actually has 120 likes.',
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
      async readPostWithFallback(target) {
        readCalls.push(target.id);
        if (target.id === '6001') {
          return makeFakeReadPost('6001', 'unverified', 32, 'Too low likes after read.');
        }
        return makeFakeReadPost('6002', 'realhit', 120, 'Real viral trade bot post with 120 likes.');
      },
      createLlm: makeFakeLlmClient(llmServer),
      renderFlowchart: renderFlowchartArtifacts,
    };

    runCounter += 1;
    const outcome = await runPipeline({
      definition: xtraderPipeline,
      configPath,
      config,
      overrides: {},
      deps,
      storageRoot: config.storage.root,
      runId: `xtrader-verified-${runCounter}`,
    });

    assert.deepEqual(readCalls, ['6001', '6002']);
    assert.equal(outcome.state.selectedPost?.id, '6002');
    assert.equal(outcome.state.selectedPost?.likes, 120);
  });

  it('fails with XTRADER_NO_UNUSED_CANDIDATES when all qualifying posts are used and leaves history untouched', async (t) => {
    const dir = await makeTmpDir('xtrader-none');
    const llmServer = await FakeLlmServer.start(makeFakeLlmHandler());
    t.after(() => llmServer.close());

    const config = baseConfig(dir);
    const configPath = join(dir, 'xtrader.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const store = new PipelineStore(config.storage.root, 'xtrader');
    await store.writeJson('history', 'used-posts', {
      posts: [{ id: '5001', url: 'https://x.com/alreadyused/status/5001', usedAt: '2026-12-03T10:00:00.000Z' }],
    });

    const deps: XtraderDeps = {
      async preflight() {
        // Fake preflight.
      },
      readReference: readReferenceDocument,
      async searchWithGrok(query) {
        return {
          query,
          prompt: 'p',
          candidates: SAMPLE_CANDIDATES.slice(0, 2),
          rawEnvelope: {},
          stdout: '{}',
          sessionId: null,
          requestId: null,
          costUsd: null,
          usage: null,
          durationMs: 10,
        };
      },
      async readPostWithFallback() {
        throw new Error('should not be called');
      },
      createLlm: makeFakeLlmClient(llmServer),
      renderFlowchart: renderFlowchartArtifacts,
    };

    runCounter += 1;
    await assert.rejects(
      runPipeline({
        definition: xtraderPipeline,
        configPath,
        config,
        overrides: {},
        deps,
        storageRoot: config.storage.root,
        runId: `xtrader-none-${runCounter}`,
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XTRADER_NO_UNUSED_CANDIDATES',
    );

    const usedAfter = await store.readJson('history', 'used-posts', usedPostsSchema);
    assert.deepEqual(
      usedAfter?.posts.map((p) => p.id),
      ['5001'],
    );
  });

  it('supports fallbackToGrokSummary when post-read fails, or throws XTRADER_POST_READ_FAILED when disabled', async (t) => {
    const dir = await makeTmpDir('xtrader-read-fb');
    const llmServer = await FakeLlmServer.start(makeFakeLlmHandler());
    t.after(() => llmServer.close());

    const makeDeps = (): XtraderDeps => ({
      async preflight() {
        // Fake preflight.
      },
      readReference: readReferenceDocument,
      async searchWithGrok(query) {
        return {
          query,
          prompt: 'p',
          candidates: [SAMPLE_CANDIDATES[2]!],
          rawEnvelope: {},
          stdout: '{}',
          sessionId: null,
          requestId: null,
          costUsd: null,
          usage: null,
          durationMs: 10,
        };
      },
      async readPostWithFallback() {
        throw new PipelineTemplateError('X_POST_READ_FAILED', 'All providers failed.', {});
      },
      createLlm: makeFakeLlmClient(llmServer),
      renderFlowchart: renderFlowchartArtifacts,
    });

    const configFb = baseConfig(dir, {
      read: { ...baseConfig(dir).read, fallbackToGrokSummary: true },
    });
    const configPathFb = join(dir, 'xtrader-fb.json');
    await writeFile(configPathFb, JSON.stringify(configFb), 'utf8');

    runCounter += 1;
    const ok = await runPipeline({
      definition: xtraderPipeline,
      configPath: configPathFb,
      config: configFb,
      overrides: {},
      deps: makeDeps(),
      storageRoot: configFb.storage.root,
      runId: `xtrader-fb-ok-${runCounter}`,
    });
    assert.equal(ok.state.selectedPost?.sourceMode, 'grok-summary');
    assert.equal(ok.state.selectedPost?.id, '5003');

    const configStrict = baseConfig(dir, {
      storage: { root: join(dir, 'data-strict') },
      read: { ...baseConfig(dir).read, fallbackToGrokSummary: false },
    });
    const configPathStrict = join(dir, 'xtrader-strict.json');
    await writeFile(configPathStrict, JSON.stringify(configStrict), 'utf8');

    runCounter += 1;
    await assert.rejects(
      runPipeline({
        definition: xtraderPipeline,
        configPath: configPathStrict,
        config: configStrict,
        overrides: {},
        deps: makeDeps(),
        storageRoot: configStrict.storage.root,
        runId: `xtrader-fb-fail-${runCounter}`,
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XTRADER_POST_READ_FAILED',
    );
  });

  it('validates reference file and .env LLM credentials during createRealDeps preflight', async () => {
    const dir = await makeTmpDir('xtrader-realdeps');
    const emptyRef = join(dir, 'empty-ref.md');
    await writeFile(emptyRef, '   \n', 'utf8');

    const prevBase = process.env.LLM_BASE_URL;
    const prevKey = process.env.LLM_API_KEY;
    const prevModel = process.env.LLM_MODEL;

    try {
      process.env.LLM_BASE_URL = 'https://llm.example.test/v1';
      process.env.LLM_API_KEY = 'sk-test';
      process.env.LLM_MODEL = 'test-model';

      const emptyRefConfig = baseConfig(dir, {
        reference: { file: emptyRef },
        grok: { ...baseConfig(dir).grok, binary: process.execPath },
        flowchart: { ...baseConfig(dir).flowchart, renderPng: true, sipsBinary: process.execPath },
      });
      await assert.rejects(
        createRealDeps(emptyRefConfig).preflight(),
        (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XTRADER_REFERENCE_EMPTY',
      );

      delete process.env.LLM_MODEL;
      const validRefConfig = baseConfig(dir, {
        grok: { ...baseConfig(dir).grok, binary: process.execPath },
        flowchart: { ...baseConfig(dir).flowchart, renderPng: true, sipsBinary: process.execPath },
      });
      await assert.rejects(
        createRealDeps(validRefConfig).preflight(),
        (err: unknown) => (err as { code?: string }).code === 'ENV_MISSING',
      );

      process.env.LLM_MODEL = 'test-model';
      await createRealDeps(validRefConfig).preflight();
    } finally {
      if (prevBase === undefined) delete process.env.LLM_BASE_URL;
      else process.env.LLM_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = prevKey;
      if (prevModel === undefined) delete process.env.LLM_MODEL;
      else process.env.LLM_MODEL = prevModel;
    }
  });
});
