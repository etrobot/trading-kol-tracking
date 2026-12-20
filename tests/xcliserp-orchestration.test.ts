import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { PipelineTemplateError, XError } from '../src/lib/errors.js';
import { PipelineStore } from '../src/lib/storage/pipeline-store.js';
import type { GrokPostCandidate } from '../src/module/x/grok-search.js';
import { readPostsBatch } from '../src/module/x/post-read.js';
import { runPipeline } from '../src/pipeline/core/runner.js';
import type { XcliserpConfig } from '../src/pipeline/xcliserp/config.js';
import type { XcliserpDeps } from '../src/pipeline/xcliserp/deps.js';
import { seenPostsSchema } from '../src/pipeline/xcliserp/history.js';
import { xcliserpPipeline } from '../src/pipeline/xcliserp/index.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

let runCounter = 0;

function baseConfig(dir: string, overrides: Partial<XcliserpConfig> = {}): XcliserpConfig {
  return {
    storage: { root: join(dir, 'data') },
    search: {
      queries: ['url:x.com/i/article min_faves:500'],
      mode: 'latest',
      tool: 'x_keyword_search',
      maxResultsPerQuery: 10,
      excludeSeenPosts: false,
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
      endpointMode: 'status',
      providers: ['fxtwitter', 'vxtwitter', 'oembed', 'jina'],
      timeoutMs: 2000,
      maxRetries: 0,
      retryBaseDelayMs: 1,
      concurrency: 2,
      failOnAllFailed: true,
      ...overrides.read,
    },
    logging: {
      saveRawPayloads: false,
      ...overrides.logging,
    },
  };
}

async function startFakeReaderServer(opts: { failAll?: boolean; failIds?: Set<string>; fallbackId?: string } = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (opts.failAll) {
      res.writeHead(404);
      res.end('missing');
      return;
    }

    if (url.pathname.startsWith('/fx/2/status/')) {
      const id = url.pathname.split('/').pop() ?? '';
      if (opts.failIds?.has(id) || opts.fallbackId === id) {
        res.writeHead(404);
        res.end('fx missing');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 200,
          status: {
            id,
            url: `https://x.com/alice/status/${id}`,
            text: `Post ${id} text`,
            author: { screen_name: 'alice', name: 'Alice' },
            likes: 700,
            views: 15000,
            article:
              id === '1001'
                ? {
                    title: 'Article One',
                    content: { blocks: [{ type: 'unstyled', text: 'Detailed article body.' }] },
                  }
                : null,
          },
        }),
      );
      return;
    }

    if (url.pathname.startsWith('/vx/')) {
      const id = url.pathname.split('/').pop() ?? '';
      if (opts.failIds?.has(id)) {
        res.writeHead(404);
        res.end('vx missing');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          tweetID: id,
          user_screen_name: 'bob',
          user_name: 'Bob',
          text: `Fallback vx content for ${id}`,
          likes: 550,
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

const SAMPLE_CANDIDATES: GrokPostCandidate[] = [
  {
    id: '1001',
    url: 'https://x.com/alice/status/1001',
    rawUrl: 'https://x.com/alice/status/1001',
    author: 'alice',
    authorName: 'Alice',
    likes: 700,
    summary: 'Article summary',
    query: 'q1',
  },
  {
    id: '1002',
    url: 'https://x.com/bob/status/1002',
    rawUrl: 'https://x.com/bob/status/1002',
    author: 'bob',
    authorName: 'Bob',
    likes: 550,
    summary: 'Post summary',
    query: 'q1',
  },
];

describe('xcliserp orchestration', () => {
  it('runs preflight, grok-search, and post-read with fallback and writes artifacts', async (t) => {
    const dir = await makeTmpDir('xcliserp-ok');
    const server = await startFakeReaderServer({ fallbackId: '1002' });
    t.after(() => server.close());

    const config = baseConfig(dir, { logging: { saveRawPayloads: true } });
    const configPath = join(dir, 'xcliserp.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const deps: XcliserpDeps = {
      async preflight() {
        // Fake preflight.
      },
      async searchWithGrok(query) {
        return {
          query,
          prompt: 'prompt',
          candidates: SAMPLE_CANDIDATES,
          rawEnvelope: { text: 'ok', sessionId: 's1' },
          stdout: '{"text":"ok"}',
          sessionId: 's1',
          requestId: 'r1',
          costUsd: 0.05,
          usage: { total_tokens: 100 },
          durationMs: 120,
        };
      },
      readPostsBatch,
      endpoints: {
        fxtwitterBaseUrl: `${server.url}/fx`,
        vxtwitterBaseUrl: `${server.url}/vx`,
        oembedUrl: `${server.url}/oembed`,
        jinaBaseUrl: `${server.url}/jina`,
      },
    };

    runCounter += 1;
    const outcome = await runPipeline({
      definition: xcliserpPipeline,
      configPath,
      config,
      overrides: {},
      deps,
      storageRoot: config.storage.root,
      runId: `xcliserp-run-${runCounter}`,
    });

    const manifest = JSON.parse(await readFile(join(outcome.runDir, 'run.json'), 'utf8')) as {
      status: string;
      stages: Array<{ id: string; status: string }>;
      result: { readCount: number; candidatesCount: number; providerCounts: Record<string, number> };
    };
    assert.equal(manifest.status, 'succeeded');
    assert.deepEqual(
      manifest.stages.map((s) => [s.id, s.status]),
      [
        ['preflight', 'succeeded'],
        ['grok-search', 'succeeded'],
        ['post-read', 'succeeded'],
      ],
    );
    assert.equal(manifest.result.candidatesCount, 2);
    assert.equal(manifest.result.readCount, 2);
    assert.deepEqual(manifest.result.providerCounts, { fxtwitter: 1, vxtwitter: 1 });

    const postsJson = JSON.parse(await readFile(join(outcome.runDir, 'artifacts', 'posts.json'), 'utf8')) as {
      posts: Array<{ id: string; providerUsed: string; rawPayloads?: unknown }>;
    };
    assert.equal(postsJson.posts.length, 2);
    assert.equal(postsJson.posts[0]?.rawPayloads, undefined);

    const postsMd = await readFile(join(outcome.runDir, 'artifacts', 'posts.md'), 'utf8');
    assert.ok(postsMd.includes('# Article One'));
    assert.ok(postsMd.includes('Detailed article body.'));
    assert.ok(postsMd.includes('Fallback vx content for 1002'));

    // Raw payloads saved when saveRawPayloads=true.
    await readFile(join(outcome.runDir, 'artifacts', 'raw', 'grok-search-1.json'), 'utf8');
    await readFile(join(outcome.runDir, 'artifacts', 'raw', 'post-1001-fxtwitter.json'), 'utf8');
    await readFile(join(outcome.runDir, 'artifacts', 'raw', 'post-1002-vxtwitter.json'), 'utf8');
  });

  it('tracks seen posts only after post-read succeeds', async (t) => {
    const dir = await makeTmpDir('xcliserp-history');
    const server = await startFakeReaderServer({ failAll: true });
    t.after(() => server.close());

    const config = baseConfig(dir, { search: { ...baseConfig(dir).search, excludeSeenPosts: true } });
    const configPath = join(dir, 'xcliserp.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const store = new PipelineStore(config.storage.root, 'xcliserp');
    await store.writeJson('history', 'seen-posts', { ids: ['1001'] });

    const deps: XcliserpDeps = {
      async preflight() {
        // Fake preflight.
      },
      async searchWithGrok(query) {
        return {
          query,
          prompt: 'p',
          candidates: SAMPLE_CANDIDATES,
          rawEnvelope: {},
          stdout: '{}',
          sessionId: null,
          requestId: null,
          costUsd: null,
          usage: null,
          durationMs: 10,
        };
      },
      readPostsBatch,
      endpoints: {
        fxtwitterBaseUrl: `${server.url}/fx`,
        vxtwitterBaseUrl: `${server.url}/vx`,
        oembedUrl: `${server.url}/oembed`,
        jinaBaseUrl: `${server.url}/jina`,
      },
    };

    runCounter += 1;
    await assert.rejects(
      runPipeline({
        definition: xcliserpPipeline,
        configPath,
        config,
        overrides: {},
        deps,
        storageRoot: config.storage.root,
        runId: `xcliserp-fail-${runCounter}`,
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XCLISERP_ALL_READS_FAILED',
    );

    // Failed run must not mark 1002 as seen.
    const seenAfterFailure = await store.readJson('history', 'seen-posts', seenPostsSchema);
    assert.deepEqual(seenAfterFailure?.ids, ['1001']);

    // Now succeed for 1002 and confirm 1002 is recorded.
    const okServer = await startFakeReaderServer();
    t.after(() => okServer.close());
    deps.endpoints = {
      fxtwitterBaseUrl: `${okServer.url}/fx`,
      vxtwitterBaseUrl: `${okServer.url}/vx`,
      oembedUrl: `${okServer.url}/oembed`,
      jinaBaseUrl: `${okServer.url}/jina`,
    };
    runCounter += 1;
    await runPipeline({
      definition: xcliserpPipeline,
      configPath,
      config,
      overrides: {},
      deps,
      storageRoot: config.storage.root,
      runId: `xcliserp-ok-${runCounter}`,
    });
    const seenAfterSuccess = await store.readJson('history', 'seen-posts', seenPostsSchema);
    assert.deepEqual(seenAfterSuccess?.ids.sort(), ['1001', '1002']);
  });

  it('fails with XCLISERP_NO_CANDIDATES and surfaces Grok search errors', async () => {
    const dir = await makeTmpDir('xcliserp-empty');
    const config = baseConfig(dir);
    const configPath = join(dir, 'xcliserp.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const emptyDeps: XcliserpDeps = {
      async preflight() {
        // Fake preflight.
      },
      async searchWithGrok(query) {
        return {
          query,
          prompt: 'p',
          candidates: [],
          rawEnvelope: {},
          stdout: '{}',
          sessionId: null,
          requestId: null,
          costUsd: null,
          usage: null,
          durationMs: 10,
        };
      },
      readPostsBatch,
    };

    runCounter += 1;
    await assert.rejects(
      runPipeline({
        definition: xcliserpPipeline,
        configPath,
        config,
        overrides: {},
        deps: emptyDeps,
        storageRoot: config.storage.root,
        runId: `xcliserp-empty-${runCounter}`,
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'XCLISERP_NO_CANDIDATES',
    );

    const errDeps: XcliserpDeps = {
      async preflight() {
        // Fake preflight.
      },
      async searchWithGrok() {
        throw new XError('GROK_SEARCH_FAILED', 'grok failed', {});
      },
      readPostsBatch,
    };
    runCounter += 1;
    await assert.rejects(
      runPipeline({
        definition: xcliserpPipeline,
        configPath,
        config,
        overrides: {},
        deps: errDeps,
        storageRoot: config.storage.root,
        runId: `xcliserp-err-${runCounter}`,
      }),
      (err: unknown) => err instanceof XError && err.code === 'GROK_SEARCH_FAILED',
    );
  });

  it('supports partial read success when failOnAllFailed is false', async (t) => {
    const dir = await makeTmpDir('xcliserp-partial');
    const server = await startFakeReaderServer({ failIds: new Set(['1002']) });
    t.after(() => server.close());

    const config = baseConfig(dir, { read: { ...baseConfig(dir).read, failOnAllFailed: false } });
    const configPath = join(dir, 'xcliserp.json');
    await writeFile(configPath, JSON.stringify(config), 'utf8');

    const deps: XcliserpDeps = {
      async preflight() {
        // Fake preflight.
      },
      async searchWithGrok(query) {
        return {
          query,
          prompt: 'p',
          candidates: SAMPLE_CANDIDATES,
          rawEnvelope: {},
          stdout: '{}',
          sessionId: null,
          requestId: null,
          costUsd: null,
          usage: null,
          durationMs: 10,
        };
      },
      readPostsBatch,
      endpoints: {
        fxtwitterBaseUrl: `${server.url}/fx`,
        vxtwitterBaseUrl: `${server.url}/vx`,
        oembedUrl: `${server.url}/oembed`,
        jinaBaseUrl: `${server.url}/jina`,
      },
    };

    runCounter += 1;
    const outcome = await runPipeline({
      definition: xcliserpPipeline,
      configPath,
      config,
      overrides: {},
      deps,
      storageRoot: config.storage.root,
      runId: `xcliserp-partial-${runCounter}`,
    });
    assert.equal(outcome.state.posts?.length, 1);
    assert.equal(outcome.state.failedReads?.length, 1);
    assert.equal(outcome.state.failedReads?.[0]?.id, '1002');
  });
});
