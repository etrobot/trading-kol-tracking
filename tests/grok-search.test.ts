import assert from 'node:assert/strict';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ProcessError, XError } from '../src/lib/errors.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import {
  buildGrokArgs,
  buildGrokSearchPrompt,
  extractPostCandidatesFromEnvelope,
  parseGrokJsonEnvelope,
  parseGrokSearchText,
  searchWithGrok,
} from '../src/module/x/grok-search.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

async function makeLogger(): Promise<JsonlLogger> {
  const dir = await makeTmpDir('grok-log');
  return new JsonlLogger({ file: join(dir, 'events.jsonl'), runId: 'r1', pipelineId: 'xcliserp' });
}

describe('grok search helpers', () => {
  it('builds the default Latest/Top prompt and CLI arguments', () => {
    const query = 'url:x.com/i/article -filter:nativeretweets min_faves:500 lang:en since:2026-11-15 -filter:replies';
    const prompt = buildGrokSearchPrompt(query, { mode: 'latest', tool: 'x_keyword_search' });
    assert.equal(
      prompt,
      `Use x_keyword_search in Latest mode with this exact query: ${query}. Return post URLs, authors, like counts, and short summaries. Do not use other tools.`,
    );

    const custom = buildGrokSearchPrompt('agents', {
      mode: 'top',
      tool: 'x_search',
      customPromptTemplate: 'Search {{mode}} via {{tool}}: {{query}}',
    });
    assert.equal(custom, 'Search Top via x_search: agents');

    assert.deepEqual(buildGrokArgs(prompt, { noMemory: true, maxTurns: 4, model: 'grok-4' }), [
      '-p',
      prompt,
      '--output-format',
      'json',
      '--no-memory',
      '--max-turns',
      '4',
      '--model',
      'grok-4',
    ]);
  });

  it('parses markdown search results from grok JSON envelope and ignores article links', () => {
    const stdout = `Finishing session…\n${JSON.stringify({
      text: [
        'Latest posts found:',
        '',
        '1. **Arjun Panickssery** (@panickssery) — 584 likes  ',
        '   https://x.com/panickssery/status/2126502680302633347  ',
        '   Generated a 59-volume textbook linking https://x.com/i/article/2126501023787438080.',
        '',
        '2. **@amuse** — 2,094 likes  ',
        '   https://twitter.com/amuse/status/2126395064704225410  ',
        '   Commentary post.',
        '',
        '3. [Compact](https://x.com/i/web/status/2126247678971437136) by @DanHollick (7.0K likes) — Short rumor note.',
      ].join('\n'),
      sessionId: 'sess-1',
      requestId: 'req-1',
      total_cost_usd: 0.09,
    })}`;

    const envelope = parseGrokJsonEnvelope(stdout);
    const candidates = extractPostCandidatesFromEnvelope(envelope, 'test query');
    assert.equal(candidates.length, 3);

    assert.deepEqual(candidates[0], {
      id: '2126502680302633347',
      url: 'https://x.com/panickssery/status/2126502680302633347',
      rawUrl: 'https://x.com/panickssery/status/2126502680302633347',
      author: 'panickssery',
      authorName: 'Arjun Panickssery',
      likes: 584,
      summary: 'Generated a 59-volume textbook linking https://x.com/i/article/2126501023787438080.',
      query: 'test query',
    });

    assert.equal(candidates[1]?.id, '2126395064704225410');
    assert.equal(candidates[1]?.url, 'https://x.com/amuse/status/2126395064704225410');
    assert.equal(candidates[1]?.likes, 2094);

    assert.equal(candidates[2]?.id, '2126247678971437136');
    assert.equal(candidates[2]?.author, 'DanHollick');
    assert.equal(candidates[2]?.url, 'https://x.com/DanHollick/status/2126247678971437136');
    assert.equal(candidates[2]?.likes, 7000);
  });

  it('splits markdown tables into per-row candidates and strips bold URL wrappers', () => {
    const tableText = [
      'Ten results:',
      '| Post | Author | Likes | Summary |',
      '|---|---|---|---|',
      '| https://x.com/panickssery/status/101 | Arjun (@panickssery) | 614 | Generated a textbook. |',
      '| https://x.com/erintwalsh_/status/102 | Erin Walsh (@erintwalsh_) | 843 | Antigravity CLI release notes. |',
    ].join('\n');

    const tableCandidates = parseGrokSearchText(tableText, 'q-table');
    assert.equal(tableCandidates.length, 2);
    assert.equal(tableCandidates[0]?.likes, 614);
    assert.equal(tableCandidates[0]?.authorName, 'Arjun');
    assert.equal(tableCandidates[0]?.summary, 'Generated a textbook.');
    assert.equal(tableCandidates[1]?.likes, 843);
    assert.equal(tableCandidates[1]?.summary, 'Antigravity CLI release notes.');

    const boldUrlText = [
      '1. **https://x.com/erintwalsh_/status/201** — Erin Walsh (@erintwalsh_) — **843 likes**',
      '   Points to Antigravity CLI releases.',
    ].join('\n');
    const boldCandidates = parseGrokSearchText(boldUrlText, 'q-bold');
    assert.equal(boldCandidates.length, 1);
    assert.equal(boldCandidates[0]?.rawUrl, 'https://x.com/erintwalsh_/status/201');
    assert.equal(boldCandidates[0]?.authorName, 'Erin Walsh');
    assert.equal(boldCandidates[0]?.likes, 843);
    assert.equal(boldCandidates[0]?.summary, 'Points to Antigravity CLI releases.');
  });

  it('extracts candidates from structuredOutput and multi-block JSON text', () => {
    const fromStructured = extractPostCandidatesFromEnvelope(
      {
        text: 'ignored',
        structuredOutput: {
          posts: [
            { url: 'https://x.com/alice/status/1001', author: 'alice', likes: 120, summary: 'First' },
            { id: '1002', author: '@bob', likes: '42', summary: 'Second' },
          ],
        },
      },
      'q1',
    );
    assert.equal(fromStructured.length, 2);
    assert.equal(fromStructured[1]?.url, 'https://x.com/bob/status/1002');

    // Simulates multi-JSON output observed when grok emits pre-tool and post-tool blocks.
    const multiJson = '{"posts":[]}\n\n{"posts":[{"url":"https://x.com/carol/status/1003","likes":600,"summary":"Third"}]}';
    const parsed = parseGrokSearchText(multiJson, 'q1');
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.id, '1003');
    assert.equal(parsed[0]?.author, 'carol');
    assert.equal(parsed[0]?.likes, 600);
  });

  it('rejects invalid JSON or error envelopes from grok', () => {
    assert.throws(
      () => parseGrokJsonEnvelope('not json'),
      (err: unknown) => err instanceof XError && err.code === 'GROK_INVALID_OUTPUT',
    );
    assert.throws(
      () => parseGrokJsonEnvelope(JSON.stringify({ is_error: true, text: 'rate limited' })),
      (err: unknown) => err instanceof XError && err.code === 'GROK_SEARCH_FAILED',
    );
  });

  it('spawns a real executable script via execProcess and handles non-zero exits and timeouts', async (t) => {
    const dir = await makeTmpDir('fake-grok');
    const logger = await makeLogger();
    t.after(() => logger.close());

    const okScript = join(dir, 'grok-ok');
    await writeFile(
      okScript,
      `#!/usr/bin/env node
console.log(JSON.stringify({
  text: "1. @alice — 500 likes\\nhttps://x.com/alice/status/9001\\nGreat post.",
  sessionId: "s-1",
  requestId: "r-1",
  total_cost_usd: 0.02
}));
`,
    );
    await chmod(okScript, 0o755);

    const res = await searchWithGrok('min_faves:500', {
      binary: okScript,
      mode: 'latest',
      tool: 'x_keyword_search',
      timeoutMs: 5000,
      stage: 'grok-search',
      logger,
    });
    assert.equal(res.candidates.length, 1);
    assert.equal(res.candidates[0]?.id, '9001');
    assert.equal(res.costUsd, 0.02);

    const failScript = join(dir, 'grok-fail');
    await writeFile(failScript, '#!/usr/bin/env node\nprocess.stderr.write("boom");\nprocess.exit(3);\n');
    await chmod(failScript, 0o755);

    await assert.rejects(
      searchWithGrok('q', {
        binary: failScript,
        mode: 'latest',
        tool: 'x_keyword_search',
        timeoutMs: 5000,
        stage: 'grok-search',
        logger,
      }),
      (err: unknown) => err instanceof ProcessError && err.code === 'PROCESS_EXIT_NONZERO',
    );

    const slowScript = join(dir, 'grok-slow');
    await writeFile(slowScript, '#!/usr/bin/env node\nsetTimeout(() => {}, 10000);\n');
    await chmod(slowScript, 0o755);

    await assert.rejects(
      searchWithGrok('q', {
        binary: slowScript,
        mode: 'latest',
        tool: 'x_keyword_search',
        timeoutMs: 80,
        stage: 'grok-search',
        logger,
      }),
      (err: unknown) => err instanceof ProcessError && err.code === 'PROCESS_TIMEOUT',
    );
  });
});
