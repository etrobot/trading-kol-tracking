import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { PipelineTemplateError } from '../src/lib/errors.js';
import { createOpenAiCompatibleClient } from '../src/lib/llm/openai-compatible.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import type { GrokPostCandidate } from '../src/module/x/grok-search.js';
import type { RivalPostAnalysis, SelectedTradeBotPost } from '../src/module/xtrader/analyze.js';
import {
  buildMermaidFlowchart,
  buildMissionControlFlowchartSvg,
  renderFlowchartArtifacts,
  validateFlowchartSpec,
  type FlowchartSpec,
} from '../src/module/xtrader/flowchart.js';
import { filterUnusedTradeBotCandidates } from '../src/module/xtrader/select.js';
import { writeRivalArticle } from '../src/module/xtrader/write-rival.js';
import { FakeLlmServer, chatCompletion } from './helpers/fake-llm-server.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';
import { SAMPLE_FLOWCHART_SPEC } from './helpers/xtrader-fixtures.js';

after(async () => {
  await cleanupTmpDirs();
});

describe('xtrader modules', () => {
  it('filters out used posts and posts below minLikes while preserving order and unknown likes', () => {
    const candidates: GrokPostCandidate[] = [
      {
        id: '100',
        url: 'https://x.com/a/status/100',
        rawUrl: 'https://x.com/a/status/100',
        author: 'a',
        authorName: 'A',
        likes: 120,
        summary: 'Already used',
        query: 'q',
      },
      {
        id: '101',
        url: 'https://x.com/b/status/101',
        rawUrl: 'https://x.com/b/status/101',
        author: 'b',
        authorName: 'B',
        likes: 49,
        summary: 'Too few likes (not > 49)',
        query: 'q',
      },
      {
        id: '102',
        url: 'https://x.com/c/status/102',
        rawUrl: 'https://x.com/c/status/102',
        author: 'c',
        authorName: 'C',
        likes: 50,
        summary: 'Meets fav > 49 threshold',
        query: 'q',
      },
      {
        id: '103',
        url: 'https://x.com/d/status/103',
        rawUrl: 'https://x.com/d/status/103',
        author: 'd',
        authorName: 'D',
        likes: null,
        summary: 'Unknown likes to be verified by post-read',
        query: 'q',
      },
    ];

    const filtered = filterUnusedTradeBotCandidates(candidates, ['https://twitter.com/a/status/100?s=20'], 50);
    assert.deepEqual(
      filtered.unused.map((c) => c.id),
      ['102', '103'],
    );
    assert.deepEqual(
      filtered.skippedUsed.map((c) => c.id),
      ['100'],
    );
    assert.deepEqual(
      filtered.skippedLowLikes.map((c) => c.id),
      ['101'],
    );
  });

  it('validates flowchart DAG constraints and rejects missing redteam or human gates', () => {
    assert.equal(validateFlowchartSpec(SAMPLE_FLOWCHART_SPEC).nodes.length, 6);

    const noHuman: FlowchartSpec = {
      ...SAMPLE_FLOWCHART_SPEC,
      nodes: SAMPLE_FLOWCHART_SPEC.nodes.map((node) =>
        node.category === 'human' ? { ...node, category: 'review' } : node,
      ),
    };
    assert.throws(
      () => validateFlowchartSpec(noHuman),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XTRADER_FLOWCHART_INVALID',
    );

    const danglingEdge: FlowchartSpec = {
      ...SAMPLE_FLOWCHART_SPEC,
      edges: [...SAMPLE_FLOWCHART_SPEC.edges, { from: 'ghost', to: 'human_cio_gate', style: 'normal' }],
    };
    assert.throws(
      () => validateFlowchartSpec(danglingEdge),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XTRADER_FLOWCHART_INVALID',
    );
  });

  it('builds styled Mermaid, Mission-Control SVG, and renders a valid PNG via sips', async () => {
    const dir = await makeTmpDir('xtrader-flowchart');
    const logger = new JsonlLogger({
      file: join(dir, 'events.jsonl'),
      runId: 'fc-test',
      pipelineId: 'xtrader',
    });

    const mermaid = buildMermaidFlowchart(SAMPLE_FLOWCHART_SPEC);
    assert.ok(mermaid.startsWith('flowchart TD'));
    assert.ok(mermaid.includes('redteam_autopsy -. "过拟合/未来函数 → 打回重做" .-> hypothesis_factory'));
    assert.ok(mermaid.includes('redteam_autopsy == "通过四道红队验证" ==> human_cio_gate'));
    assert.ok(mermaid.includes('classDef redteam'));
    assert.ok(mermaid.includes('classDef human'));

    const svg = buildMissionControlFlowchartSvg(SAMPLE_FLOWCHART_SPEC);
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('CIO COMMAND COCKPIT'));
    assert.ok(svg.includes('HUMAN SOVEREIGNTY'));
    assert.ok(svg.includes('红队验尸官酷刑门'));

    const rendered = await renderFlowchartArtifacts({
      spec: SAMPLE_FLOWCHART_SPEC,
      mermaidOutPath: join(dir, 'flowchart.mmd'),
      svgOutPath: join(dir, 'flowchart.svg'),
      pngOutPath: join(dir, 'flowchart.png'),
      renderPng: process.platform === 'darwin',
      stage: 'render-flowchart',
      logger,
    });
    logger.close();

    assert.equal(await readFile(rendered.mermaidPath, 'utf8'), mermaid);
    assert.equal(await readFile(rendered.svgPath, 'utf8'), svg);
    if (process.platform === 'darwin') {
      assert.ok(rendered.png);
      assert.equal(rendered.png.mime, 'image/png');
      assert.equal(rendered.png.width, 1600);
      assert.ok(rendered.png.height >= 700);
      assert.ok(rendered.png.bytes > 10_000);
    }
  });

  it('rejects rival articles that fail complianceChecklist gates', async (t) => {
    const dir = await makeTmpDir('xtrader-compliance');
    const logger = new JsonlLogger({
      file: join(dir, 'events.jsonl'),
      runId: 'comp-test',
      pipelineId: 'xtrader',
    });
    t.after(() => logger.close());

    const llmServer = await FakeLlmServer.start((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              title: '揭秘我的AI量化指挥舱：6个智能体如何排雷',
              hook: '别再让AI替你自动下单了，先把脏活累活交给6个Agent。',
              body: '这是一段符合最小长度要求的中文测试正文，用于验证合规门控在标记为false时能稳定拦下不合规文章。'.repeat(5),
              flowchart: SAMPLE_FLOWCHART_SPEC,
              complianceChecklist: {
                humanTriggerExplicit: false,
                noGuaranteedReturns: true,
                noAutoOrderExecution: true,
                researchPipelineFocus: true,
              },
            }),
          ),
        ),
      );
    });
    t.after(() => llmServer.close());

    const llm = createOpenAiCompatibleClient(
      {
        name: 'test',
        apiStyle: 'openai-chat',
        baseUrl: llmServer.url,
        baseUrlEnv: 'LLM_BASE_URL',
        apiKeyEnv: 'LLM_API_KEY',
        apiKey: 'sk-fake',
        model: 'test-model',
        timeoutMs: 2000,
        maxRetries: 0,
        retryBaseDelayMs: 1,
      },
      logger,
    );

    const post: SelectedTradeBotPost = {
      id: '2001',
      url: 'https://x.com/botguy/status/2001',
      author: 'botguy',
      authorName: 'Bot Guy',
      likes: 88,
      createdAt: '2026-12-04T00:00:00.000Z',
      fullText: 'Built a trade bot in 10 minutes that prints money overnight!',
      sourceMode: 'post-read',
      providerUsed: 'fxtwitter',
      metrics: { likes: 88, reposts: 12, replies: 5, bookmarks: 20, quotes: 2, views: 5000 },
      threadLength: 1,
      mediaCount: 0,
      query: '"trade bot" min_faves:50',
    };

    const analysis: RivalPostAnalysis = {
      targetSummary: '该帖宣称用极简交易机器人实现自动盈利，缺乏验证细节。',
      viralHooks: ['夸张收益预期', '极低上手门槛'],
      positioningGaps: ['黑盒机器人叙事', '缺乏数据清洗与红队检验'],
      complianceRisks: ['暗示AI自动下单和稳赚收益'],
      counterAngle: '将其拆解并升维为CIO投研指挥舱流水线，突出红队验尸与人类主权。',
      recommendedTitle: '为什么你的AI交易机器人回测赚翻、实盘亏光？我搭建了6智能体红队验尸指挥舱',
      recommendedModules: ['模块1 数据卫生', '模块4 红队验尸'],
      evidencePlan: {
        timeSavedExample: '数据对齐与回测排雷从2周压缩到2小时。',
        redTeamFailureCase: '某高夏普策略在蒙特卡洛洗牌后收益归零并被红队拦截。',
        pointInTimeComparison: '引入as-of时间戳前后，消除财报发布前的未来函数泄漏。',
      },
      flowchartConcept: {
        title: 'AI投研指挥舱流水线',
        coreFlowSummary: '数据清洗→情报挖掘→假设工厂→回放→红队验尸→人类CIO扳机',
        redTeamLoopDescription: '未通过红队四道酷刑的策略自动打回假设工厂。',
        humanGateDescription: 'AI仅出诊断书，最终下单扳机由人类扣动。',
      },
    };

    await assert.rejects(
      writeRivalArticle(llm, {
        post,
        referenceMarkdown: '# ref',
        analysis,
        language: 'zh',
        minChars: 80,
        maxChars: 5000,
        maxTokens: 4000,
        context: { stage: 'write-rival-article', task: 'test' },
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XTRADER_COMPLIANCE_VIOLATION',
    );
  });
});
