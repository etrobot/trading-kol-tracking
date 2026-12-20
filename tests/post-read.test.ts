import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { XError } from '../src/lib/errors.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import {
  buildFxTwitterApiUrl,
  decodeHtmlEntities,
  extractOEmbedText,
  extractPostId,
  readPostWithFallback,
  renderArticleBlocks,
  toFxTwitterUrl,
} from '../src/module/x/post-read.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

async function makeLogger(): Promise<JsonlLogger> {
  const dir = await makeTmpDir('post-read-log');
  return new JsonlLogger({ file: join(dir, 'events.jsonl'), runId: 'r1', pipelineId: 'xcliserp' });
}

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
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

describe('post-read helpers', () => {
  it('extracts post IDs and builds FxTwitter URLs', () => {
    assert.equal(extractPostId('https://x.com/panickssery/status/2126502680302633347?s=20'), '2126502680302633347');
    assert.equal(extractPostId('2126502680302633347'), '2126502680302633347');
    assert.equal(extractPostId('https://x.com/i/article/2126501023787438080'), undefined);

    assert.equal(
      toFxTwitterUrl('https://x.com/alice/status/1001'),
      'https://api.fxtwitter.com/alice/status/1001',
    );
    assert.equal(buildFxTwitterApiUrl('1001', 'status'), 'https://api.fxtwitter.com/2/status/1001');
    assert.equal(buildFxTwitterApiUrl('1001', 'thread'), 'https://api.fxtwitter.com/2/thread/1001');
    assert.equal(buildFxTwitterApiUrl('1001', 'conversation'), 'https://api.fxtwitter.com/2/conversation/1001');
  });

  it('renders Draft.js article blocks and decodes oEmbed HTML', () => {
    const md = renderArticleBlocks([
      { type: 'header-two', text: 'Key Findings' },
      { type: 'unstyled', text: 'First paragraph.' },
      { type: 'unordered-list-item', text: 'Point A' },
      { type: 'unordered-list-item', text: 'Point B' },
      { type: 'atomic', text: ' ' },
      { type: 'ordered-list-item', text: 'Step 1' },
      { type: 'ordered-list-item', text: 'Step 2' },
    ]);
    assert.equal(md, '## Key Findings\n\nFirst paragraph.\n\n- Point A\n- Point B\n\n1. Step 1\n2. Step 2');

    assert.equal(decodeHtmlEntities('Tom &amp; Jerry &#39;hi&#39; &#x2192; &lt;ok&gt;'), "Tom & Jerry 'hi' → <ok>");
    assert.equal(
      extractOEmbedText(
        '<blockquote class="twitter-tweet"><p lang="en">Hello &amp; welcome!<br>Second line <a href="https://t.co/x">link</a></p></blockquote>',
      ),
      'Hello & welcome!\nSecond line link',
    );
  });
});

describe('readPostWithFallback', () => {
  it('reads X Articles and thread/conversation responses from FxTwitter', async (t) => {
    const logger = await makeLogger();
    t.after(() => logger.close());

    const server = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/fx/2/status/2001') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 200,
            status: {
              id: '2001',
              url: 'https://x.com/alice/status/2001',
              text: 'Read my article https://x.com/i/article/99',
              author: { screen_name: 'alice', name: 'Alice', id: '1', verification: { verified: true } },
              created_at: 'Sat Nov 28 02:25:22 +0000 2026',
              likes: 584,
              reposts: 40,
              replies: 12,
              bookmarks: 90,
              quotes: 5,
              views: 31712,
              lang: 'en',
              media: { photos: [{ type: 'photo', url: 'https://pbs.twimg.com/media/1.jpg', width: 800, height: 600 }] },
              article: {
                id: '99',
                title: 'Deep Dive on Agents',
                preview_text: 'Preview text',
                content: {
                  blocks: [
                    { type: 'header-two', text: 'Architecture' },
                    { type: 'unstyled', text: 'Full body content here.' },
                  ],
                },
              },
            },
          }),
        );
        return;
      }
      if (url.pathname === '/fx/2/conversation/2002') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 200,
            status: {
              id: '2002',
              text: 'Thread start',
              author: { screen_name: 'bob', name: 'Bob' },
              likes: 100,
            },
            thread: [
              { id: '2002', text: 'Thread start', author: { screen_name: 'bob' }, likes: 100 },
              { id: '2003', text: 'Thread part 2', author: { screen_name: 'bob' }, likes: 55 },
            ],
            replies: [{ id: '2004', text: 'Great point!', author: { screen_name: 'carol' }, likes: 3 }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    t.after(() => server.close());

    const endpoints = { fxtwitterBaseUrl: `${server.url}/fx` };
    const articlePost = await readPostWithFallback(
      { id: '2001', url: 'https://x.com/alice/status/2001' },
      {
        providers: ['fxtwitter', 'vxtwitter', 'oembed', 'jina'],
        endpointMode: 'status',
        timeoutMs: 2000,
        maxRetries: 0,
        retryBaseDelayMs: 1,
        endpoints,
        stage: 'post-read',
        logger,
      },
    );
    assert.equal(articlePost.providerUsed, 'fxtwitter');
    assert.equal(articlePost.article?.title, 'Deep Dive on Agents');
    assert.ok(articlePost.fullText.includes('## Architecture\n\nFull body content here.'));
    assert.equal(articlePost.metrics.views, 31712);
    assert.equal(articlePost.media.length, 1);

    const convoPost = await readPostWithFallback(
      { id: '2002' },
      {
        providers: ['fxtwitter'],
        endpointMode: 'conversation',
        timeoutMs: 2000,
        maxRetries: 0,
        retryBaseDelayMs: 1,
        endpoints,
        stage: 'post-read',
        logger,
      },
    );
    assert.equal(convoPost.thread.length, 2);
    assert.equal(convoPost.replies.length, 1);
    assert.ok(convoPost.fullText.includes('@bob: Thread part 2'));
  });

  it('walks the fallback chain fxtwitter -> vxtwitter -> oembed -> jina', async (t) => {
    const logger = await makeLogger();
    t.after(() => logger.close());

    let fxCalls = 0;
    let mode: 'vx' | 'oembed' | 'jina' | 'fail-all' = 'vx';

    const server = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/fx/')) {
        fxCalls += 1;
        res.writeHead(mode === 'vx' ? 500 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 500, message: 'fx down' }));
        return;
      }
      if (url.pathname.startsWith('/vx/')) {
        if (mode === 'vx') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              tweetID: '3001',
              user_screen_name: 'alice',
              user_name: 'Alice',
              text: 'From vxTwitter',
              likes: 42,
              retweets: 5,
              replies: 1,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end('vx missing');
        return;
      }
      if (url.pathname === '/oembed') {
        if (mode === 'oembed') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              url: 'https://x.com/alice/status/3001',
              author_name: 'Alice',
              author_url: 'https://x.com/alice',
              html: '<blockquote><p>From oEmbed &amp; verified</p></blockquote>',
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end('no oembed');
        return;
      }
      if (url.pathname.startsWith('/jina/')) {
        if (mode === 'jina') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('Title: Post\n\nURL Source: https://x.com/alice/status/3001\n\nMarkdown Content:\nClean markdown body');
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 401, name: 'AuthenticationRequiredError', message: 'blocked' }));
        return;
      }
      res.writeHead(404);
      res.end('unknown');
    });
    t.after(() => server.close());

    const baseOpts = {
      providers: ['fxtwitter', 'vxtwitter', 'oembed', 'jina'] as const,
      endpointMode: 'status' as const,
      timeoutMs: 2000,
      maxRetries: 1,
      retryBaseDelayMs: 1,
      endpoints: {
        fxtwitterBaseUrl: `${server.url}/fx`,
        vxtwitterBaseUrl: `${server.url}/vx`,
        oembedUrl: `${server.url}/oembed`,
        jinaBaseUrl: `${server.url}/jina`,
      },
      stage: 'post-read',
      logger,
    };

    // 1) FxTwitter 500 is retried once (fxCalls === 2), then falls back to vxTwitter.
    const vxResult = await readPostWithFallback({ id: '3001', author: 'alice' }, baseOpts);
    assert.equal(fxCalls, 2);
    assert.equal(vxResult.providerUsed, 'vxtwitter');
    assert.equal(vxResult.text, 'From vxTwitter');
    assert.equal(vxResult.attempts.length, 2);
    assert.equal(vxResult.attempts[0]?.ok, false);
    assert.equal(vxResult.attempts[1]?.ok, true);

    // 2) Falls back to oEmbed.
    mode = 'oembed';
    const oembedResult = await readPostWithFallback({ id: '3001', author: 'alice' }, baseOpts);
    assert.equal(oembedResult.providerUsed, 'oembed');
    assert.equal(oembedResult.text, 'From oEmbed & verified');
    assert.equal(oembedResult.author.screenName, 'alice');

    // 3) Falls back to Jina Reader.
    mode = 'jina';
    const jinaResult = await readPostWithFallback({ id: '3001', author: 'alice' }, baseOpts);
    assert.equal(jinaResult.providerUsed, 'jina');
    assert.equal(jinaResult.text, 'Clean markdown body');

    // 4) Fails with X_POST_READ_FAILED when all four fail.
    mode = 'fail-all';
    await assert.rejects(
      readPostWithFallback({ id: '3001', author: 'alice' }, baseOpts),
      (err: unknown) => {
        assert.ok(err instanceof XError);
        assert.equal(err.code, 'X_POST_READ_FAILED');
        assert.equal((err.context.attempts as unknown[]).length, 4);
        return true;
      },
    );
  });
});
