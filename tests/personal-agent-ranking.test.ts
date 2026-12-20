import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { PipelineTemplateError } from '../src/lib/errors.js';
import { JsonlLogger } from '../src/lib/log/jsonl-logger.js';
import {
  fetchPersonalAgentRankingBoard,
  parsePersonalAgentCsv,
  tidyPersonalAgentBoard,
} from '../src/module/models/personal-agent-ranking.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

async function makeLogger(): Promise<JsonlLogger> {
  const dir = await makeTmpDir('personal-agent-ranking');
  return new JsonlLogger({ file: join(dir, 'events.jsonl'), runId: 'r1', pipelineId: 'xhotposts' });
}

describe('personal-agent-ranking', () => {
  it('parses RFC-4180 CSV with quoted commas/quotes/CRLF and tidies into a Markdown table', () => {
    const csv =
      '\uFEFFname,company,x_product,x_authors,source_code,runtime_architecture,llm_models\r\n' +
      'agentes.chat,"AGENTESCHAT, LLC",agentes_chat,,Open Source,Cloud-VM,BYOK\r\n' +
      '"Bot ""Alpha"" | v2",DeepSeek,,DeepSeekHarness,Open Source,BYOM-Hybrid,"GPT-6; Claude 5.5"\r\n' +
      'Tasks in Gemini,Google,,GeminiApp,Closed Source,Cloud-VM,Gemini 4 Hydrogen\r\n';

    const entries = parsePersonalAgentCsv(csv);
    assert.equal(entries.length, 3);
    assert.equal(entries[0]?.name, 'agentes.chat');
    assert.equal(entries[0]?.company, 'AGENTESCHAT, LLC');
    assert.equal(entries[0]?.xAuthors, null);
    assert.equal(entries[1]?.name, 'Bot "Alpha" | v2');

    const tidied = tidyPersonalAgentBoard(entries, { maxEntries: 2 });
    assert.equal(tidied.totalEntries, 3);
    assert.equal(tidied.entries.length, 2);
    assert.ok(tidied.markdownTable.includes('| Rank | Name | Company | X Product | X Authors | Source Code | Architecture | LLM Models |'));
    assert.ok(tidied.markdownTable.includes('| 1 | agentes.chat | AGENTESCHAT, LLC | agentes_chat | - | Open Source | Cloud-VM | BYOK |'));
    assert.ok(tidied.markdownTable.includes('| 2 | Bot "Alpha" \\| v2 | DeepSeek | - | DeepSeekHarness | Open Source | BYOM-Hybrid | GPT-6; Claude 5.5 |'));
    assert.ok(!tidied.markdownTable.includes('Tasks in Gemini'));

    assert.throws(
      () => parsePersonalAgentCsv('<html><body>not csv</body></html>'),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'SUPA_AGENT_INVALID_RESPONSE',
    );
    assert.throws(
      () => parsePersonalAgentCsv('name,company\n"unclosed'),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'SUPA_AGENT_INVALID_RESPONSE',
    );
  });

  it('fetches ranking CSV via curl with x-api-key and fails cleanly on non-2xx responses', async (t) => {
    const seenAuth: Array<string | undefined> = [];
    const seenCacheControl: Array<string | undefined> = [];
    const seenUrls: string[] = [];

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seenAuth.push(typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined);
      seenCacheControl.push(typeof req.headers['cache-control'] === 'string' ? req.headers['cache-control'] : undefined);
      seenUrls.push(`${url.pathname}${url.search}`);

      if (url.pathname === '/api/ranking') {
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
        res.end(
          'name,company,x_product,x_authors,source_code,runtime_architecture,llm_models\r\n' +
            'Manus,Butterfly Effect,,ManusAI,Closed Source,Cloud-VM,Undisclosed\r\n' +
            'agentes.chat,"AGENTESCHAT, LLC",agentes_chat,,Open Source,Cloud-VM,BYOK\r\n',
        );
        return;
      }

      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid API key' }));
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

    const endpoint =
      `${base}/api/ranking?format=csv&fields=name,company,x_product,x_authors,source_code,runtime_architecture,llm_models`;
    const result = await fetchPersonalAgentRankingBoard({
      apiKey: 'supa-secret-key',
      curlBinary: 'curl',
      endpoint,
      maxEntries: 50,
      timeoutMs: 5000,
      stage: 'step1-search-and-pick',
      logger,
    });

    assert.equal(result.endpointUsed, endpoint);
    assert.ok(!Number.isNaN(Date.parse(result.fetchedAt)));
    assert.equal(result.totalEntries, 2);
    assert.equal(result.entries[0]?.name, 'Manus');
    assert.equal(result.entries[1]?.company, 'AGENTESCHAT, LLC');
    assert.ok(result.rawCsv.includes('Manus,Butterfly Effect'));
    assert.ok(result.markdownTable.includes('| 1 | Manus | Butterfly Effect | - | ManusAI | Closed Source | Cloud-VM | Undisclosed |'));
    assert.deepEqual(seenUrls, [
      '/api/ranking?format=csv&fields=name,company,x_product,x_authors,source_code,runtime_architecture,llm_models',
    ]);
    assert.deepEqual(seenAuth, ['supa-secret-key']);
    assert.deepEqual(seenCacheControl, ['no-cache']);

    await assert.rejects(
      fetchPersonalAgentRankingBoard({
        apiKey: 'bad-key',
        curlBinary: 'curl',
        endpoint: `${base}/api/denied`,
        maxEntries: 50,
        timeoutMs: 5000,
        stage: 'step1-search-and-pick',
        logger,
      }),
      (err: unknown) => err instanceof PipelineTemplateError && err.code === 'SUPA_AGENT_FETCH_FAILED',
    );
  });
});
