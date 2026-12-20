import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { PipelineTemplateError } from '../src/lib/errors.js';
import { createOpenAiCompatibleClient } from '../src/lib/llm/openai-compatible.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import { formatTopicPeriod, writeTopicArticle } from '../src/module/article/write-topic.js';
import {
  extractLinkKey,
  normalizePostLink,
  pickViralTopics,
  selectLeastUsedTopic,
  type ViralTopicCandidate,
} from '../src/module/topics/pick.js';
import type { GrokPostCandidate } from '../src/module/x/grok-search.js';
import { buildTopicSearchQuery, buildXSearchUrl } from '../src/pipeline/xhotposts/stages.js';
import { FakeLlmServer, chatCompletion } from './helpers/fake-llm-server.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

function makeCandidate(id: string, author: string, summary: string, likes = 600): GrokPostCandidate {
  return {
    id,
    url: `https://x.com/${author}/status/${id}`,
    rawUrl: `https://x.com/${author}/status/${id}`,
    author,
    authorName: author,
    likes,
    summary,
    query: 'q',
  };
}

async function makeClient(server: FakeLlmServer) {
  const dir = await makeTmpDir('xhotposts-topics');
  const logger = new JsonlLogger({ file: join(dir, 'events.jsonl'), runId: 'r1', pipelineId: 'xhotposts' });
  const client = createOpenAiCompatibleClient(
    {
      name: 'test',
      apiStyle: 'openai-chat',
      baseUrl: server.url,
      baseUrlEnv: 'LLM_BASE_URL',
      apiKeyEnv: 'LLM_API_KEY',
      apiKey: 'sk-test',
      model: 'Hy4-flash',
      timeoutMs: 2000,
      maxRetries: 0,
      retryBaseDelayMs: 1,
    },
    logger,
  );
  return { client, logger };
}

describe('xhotposts topic selection & link-intro curation', () => {
  it('normalizes twitter/x URLs and keys consistently', () => {
    assert.equal(normalizePostLink('https://twitter.com/alice/status/1001?s=20'), 'https://x.com/alice/status/1001');
    assert.equal(normalizePostLink('https://mobile.x.com/i/web/status/1001/'), 'https://x.com/i/status/1001');
    assert.equal(
      extractLinkKey('https://twitter.com/alice/status/1001?s=20'),
      extractLinkKey('https://x.com/i/status/1001'),
    );
    assert.equal(extractLinkKey('https://x.com/i/article/999'), 'article:999');
  });

  it('builds the exact X search query and search URL for a chosen topic', () => {
    const query = buildTopicSearchQuery('url:x.com/i/article {{topic}} lang:en min_faves:100', '  "Gemini 4 Neon"  ');
    assert.equal(query, 'url:x.com/i/article Gemini 4 Neon lang:en min_faves:100');
    assert.equal(
      buildXSearchUrl(query, 'latest'),
      'https://x.com/search?q=url%3Ax.com%2Fi%2Farticle%20Gemini%204%20Neon%20lang%3Aen%20min_faves%3A100&src=typed_query&f=live',
    );
  });

  it('formats topic period labels like "nov 26"', () => {
    assert.equal(formatTopicPeriod(new Date(2026, 10, 28)), 'nov 26');
    assert.equal(formatTopicPeriod(new Date(2027, 0, 5)), 'jan 27');
  });

  it('picks the least-used topic with >1 unused links and returns null when none qualify', () => {
    const candidates = [
      makeCandidate('101', 'alice', 'Gemini 4 Neon release'),
      makeCandidate('102', 'bob', 'Gemini 4 Neon benchmarks'),
      makeCandidate('103', 'carol', 'AI Agents old'),
      makeCandidate('104', 'dave', 'AI Agents second'),
      makeCandidate('105', 'erin', 'AI Agents third'),
    ];

    const topics: ViralTopicCandidate[] = [
      {
        topic: 'AI Agents',
        searchKeywords: 'AI Agents',
        reason: 'Most likes overall',
        links: [
          'https://twitter.com/carol/status/103?s=20',
          'https://x.com/dave/status/104',
          'https://x.com/erin/status/105',
        ],
      },
      {
        topic: 'Gemini 4 Neon',
        searchKeywords: 'Gemini 4 Neon',
        reason: 'Trending model launch',
        links: ['https://x.com/alice/status/101', 'https://x.com/bob/status/102', 'https://x.com/fake/status/999999'],
      },
    ];

    // Used list contains 1 link from AI Agents (103), 0 from Gemini 4 Neon -> picks Gemini 4 Neon.
    const picked = selectLeastUsedTopic(topics, ['https://x.com/carol/status/103'], {
      minUnusedLinks: 2,
      step1Candidates: candidates,
    });
    assert.equal(picked.selectedTopic?.topic, 'Gemini 4 Neon');
    assert.equal(picked.selectedTopic?.usedCount, 0);
    assert.equal(picked.selectedTopic?.unusedCount, 2);
    assert.deepEqual(picked.selectedTopic?.unusedLinks, [
      'https://x.com/alice/status/101',
      'https://x.com/bob/status/102',
    ]);
    assert.deepEqual(picked.selectedTopic?.ignoredLinks, ['https://x.com/fake/status/999999']);

    const exhausted = selectLeastUsedTopic(
      topics,
      [
        'https://x.com/carol/status/103',
        'https://x.com/dave/status/104',
        'https://x.com/alice/status/101',
      ],
      { minUnusedLinks: 2, step1Candidates: candidates },
    );
    assert.equal(exhausted.selectedTopic, null);
  });

  it('hands Grok search JSON directly to LLM and curates a collection of X links with short intros', async (t) => {
    const candidates = [
      makeCandidate('201', 'alice', 'Gemini 4 Neon launch post with benchmark details.', 900),
      makeCandidate('202', 'bob', 'Gemini 4 Neon developer walkthrough and pricing.', 650),
    ];
    const searchJson = { candidates };

    const rankingMd = '| Rank | Model | Intelligence |\n| --- | --- | --- |\n| 1 | Gemini 4 Neon (Xhigh) | 61.5 |';
    const personalDef = 'A personal agent is an autonomous AI system built around a persistent cloud VM.';
    const personalMd = '| Rank | Name | Company |\n| --- | --- | --- |\n| 1 | Manus | Butterfly Effect |';

    const server = await FakeLlmServer.start((req, res, index) => {
      const body = req.body as { messages: Array<{ role: string; content: string }> };
      const sysMsg = body.messages[0]?.content ?? '';
      const userMsg = body.messages[1]?.content ?? '';
      assert.ok(sysMsg.includes(rankingMd));
      assert.ok(sysMsg.includes(personalDef));
      assert.ok(sysMsg.includes(personalMd));
      assert.ok(sysMsg.includes('strictly background knowledge'));
      assert.ok(sysMsg.includes('Do not integrate'));
      if (index === 0) {
        assert.equal(userMsg, JSON.stringify(searchJson));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            chatCompletion(
              JSON.stringify({
                topics: [
                  {
                    topic: 'Gemini 4 Neon',
                    searchKeywords: 'Gemini 4 Neon',
                    reason: 'Major model launch with multiple viral articles',
                    links: ['https://x.com/alice/status/201', 'https://x.com/bob/status/202'],
                  },
                ],
              }),
            ),
          ),
        );
        return;
      }

      assert.ok(userMsg.includes('Top posts of Gemini 4 Neon in nov 26'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              title: 'Top posts of Gemini 4 Neon in nov 26',
              overview: 'Recent X articles unpacking Gemini 4 Neon capabilities, benchmarks, and pricing.',
              items: [
                {
                  url: 'https://twitter.com/alice/status/201?s=20',
                  author: 'alice',
                  likes: 900,
                  intro: 'Breaks down the Gemini 4 Neon release highlights and early benchmark comparisons.',
                },
                {
                  url: 'https://x.com/bob/status/202',
                  intro: 'Walks developers through practical Gemini 4 Neon workflows and pricing tradeoffs.',
                },
              ],
              conclusion: 'Overall, Gemini 4 Neon positions stronger speed and coding tool use at competitive pricing.',
            }),
          ),
        ),
      );
    });
    t.after(() => server.close());

    const { client, logger } = await makeClient(server);
    t.after(() => logger.close());

    const picked = await pickViralTopics(client, {
      searchJson,
      topCount: 3,
      maxTokens: 1000,
      context: { stage: 'step1', task: 'pick-topics' },
      aaRankingMarkdown: rankingMd,
      personalAgentDefinition: personalDef,
      personalAgentMarkdown: personalMd,
    });
    assert.equal(picked.length, 1);
    assert.equal(picked[0]?.topic, 'Gemini 4 Neon');

    const article = await writeTopicArticle(client, {
      topic: 'Gemini 4 Neon',
      searchKeywords: 'Gemini 4 Neon',
      period: 'nov 26',
      language: 'en',
      searchJson,
      candidates,
      maxItems: 10,
      maxTokens: 1000,
      context: { stage: 'step2', task: 'write-article' },
      aaRankingMarkdown: rankingMd,
      personalAgentDefinition: personalDef,
      personalAgentMarkdown: personalMd,
    });
    assert.equal(article.title, 'Top posts of Gemini 4 Neon in nov 26');
    assert.equal(article.items.length, 2);
    assert.equal(article.items[0]?.url, 'https://x.com/alice/status/201');
    assert.equal(article.items[1]?.author, 'bob');
    assert.equal(article.items[1]?.likes, 650);
    assert.equal(
      article.conclusion,
      'Overall, Gemini 4 Neon positions stronger speed and coding tool use at competitive pricing.',
    );
    assert.ok(article.body.includes('1. **@alice** (900 likes) — https://x.com/alice/status/201'));
    assert.ok(article.body.includes('2. **@bob** (650 likes) — https://x.com/bob/status/202'));
    assert.ok(
      article.body.endsWith(
        'Overall, Gemini 4 Neon positions stronger speed and coding tool use at competitive pricing.',
      ),
    );
    assert.ok(!article.body.includes('## Sources'));

    // Rejects hallucinated URLs.
    const badServer = await FakeLlmServer.start((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              title: 'Top posts of Gemini 4 Neon in nov 26',
              overview: 'Summary of Gemini 4 Neon posts.',
              items: [{ url: 'https://x.com/fake/status/999999', intro: 'Invented link not in results.' }],
              conclusion: 'Summary conclusion line for test validation.',
            }),
          ),
        ),
      );
    });
    t.after(() => badServer.close());
    const bad = await makeClient(badServer);
    t.after(() => bad.logger.close());

    await assert.rejects(
      writeTopicArticle(bad.client, {
        topic: 'Gemini 4 Neon',
        searchKeywords: 'Gemini 4 Neon',
        period: 'nov 26',
        language: 'en',
        searchJson,
        candidates,
        maxItems: 10,
        maxTokens: 1000,
        context: { stage: 'step2', task: 'write-article' },
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'ARTICLE_SOURCE_IDS_INVALID',
    );

    // Rejects responses missing a conclusion.
    const noConclusionServer = await FakeLlmServer.start((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              title: 'Top posts of Gemini 4 Neon in nov 26',
              overview: 'Summary of Gemini 4 Neon posts.',
              items: [{ url: 'https://x.com/alice/status/201', intro: 'Valid link without conclusion.' }],
            }),
          ),
        ),
      );
    });
    t.after(() => noConclusionServer.close());
    const noConclusion = await makeClient(noConclusionServer);
    t.after(() => noConclusion.logger.close());

    await assert.rejects(
      writeTopicArticle(noConclusion.client, {
        topic: 'Gemini 4 Neon',
        searchKeywords: 'Gemini 4 Neon',
        period: 'nov 26',
        language: 'en',
        searchJson,
        candidates,
        maxItems: 10,
        maxTokens: 1000,
        context: { stage: 'step2', task: 'write-article' },
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'LLM_SCHEMA_MISMATCH',
    );
  });
});
