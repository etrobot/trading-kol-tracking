#!/usr/bin/env node
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readJsonConfig } from './lib/config/load.js';
import { ConfigError, PipelineTemplateError, toLogError } from './lib/errors.js';
import { llmConfigSchema } from './lib/llm/config.js';
import { JsonlLogger } from './lib/log/jsonl-logger.js';
import { processCleanup } from './lib/process/cleanup.js';
import { RunStore } from './lib/storage/run-store.js';
import { getPipeline, listPipelineIds } from './pipeline/core/registry.js';
import { runPipeline } from './pipeline/core/runner.js';
import type { PipelineDefinition } from './pipeline/core/types.js';
import {
  applyOverrides as applyXblogOverrides,
  resolveConfigPaths as resolveXblogPaths,
  type XblogConfig,
} from './pipeline/xblog/config.js';
import type { XblogDeps } from './pipeline/xblog/deps.js';
import './pipeline/xblog/index.js';
import type { XblogState } from './pipeline/xblog/stages.js';
import {
  applyOverrides as applyXcliserpOverrides,
  resolveConfigPaths as resolveXcliserpPaths,
  type XcliserpConfig,
} from './pipeline/xcliserp/config.js';
import { createRealDeps as createXcliserpDeps, type XcliserpDeps } from './pipeline/xcliserp/deps.js';
import './pipeline/xcliserp/index.js';
import type { XcliserpState } from './pipeline/xcliserp/stages.js';
import {
  applyOverrides as applyXhotpostsOverrides,
  resolveConfigPaths as resolveXhotpostsPaths,
  type XhotpostsConfig,
} from './pipeline/xhotposts/config.js';
import { createRealDeps as createXhotpostsDeps, type XhotpostsDeps } from './pipeline/xhotposts/deps.js';
import './pipeline/xhotposts/index.js';
import type { XhotpostsState } from './pipeline/xhotposts/stages.js';
import {
  applyOverrides as applyXtraderOverrides,
  resolveConfigPaths as resolveXtraderPaths,
  type XtraderConfig,
} from './pipeline/xtrader/config.js';
import { createRealDeps as createXtraderDeps, type XtraderDeps } from './pipeline/xtrader/deps.js';
import './pipeline/xtrader/index.js';
import type { XtraderState } from './pipeline/xtrader/stages.js';

const USAGE = `Usage:
  cli run xblog --config <path> [--language <code>] [--keywords "a,b"] [--headed]
  cli run xcliserp --config <path> [--query <q>]... [--mode <latest|top>] [--endpoint <status|thread|conversation>] [--max-results <n>]
  cli run xhotposts --config <path> [--query <q>]... [--mode <latest|top>] [--max-results <n>] [--language <code>]
  cli run xtrader --config <path> [--query <q>]... [--mode <latest|top>] [--endpoint <status|thread|conversation>] [--max-results <n>] [--language <code>]
  cli login xblog --config <path>
  cli runs <pipeline> [--config <path>]

Pipelines: ${listPipelineIds().join(', ')}.`;

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

interface ParsedCli {
  command: string;
  pipelineId: string;
  configPath?: string;
  language?: string;
  keywords?: string;
  headed: boolean;
  queries?: string[];
  mode?: string;
  endpoint?: string;
  maxResults?: string;
}

function parseCli(argv: string[]): ParsedCli | string {
  let values: {
    config?: string;
    language?: string;
    keywords?: string;
    headed?: boolean;
    query?: string[];
    mode?: string;
    endpoint?: string;
    'max-results'?: string;
  };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        config: { type: 'string' },
        language: { type: 'string' },
        keywords: { type: 'string' },
        headed: { type: 'boolean' },
        query: { type: 'string', multiple: true },
        mode: { type: 'string' },
        endpoint: { type: 'string' },
        'max-results': { type: 'string' },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (err) {
    return `${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`;
  }

  const [command, pipelineId] = positionals;
  if (!command || !pipelineId) return USAGE;
  if (positionals.length > 2) return `Unexpected argument "${positionals[2]}".\n\n${USAGE}`;

  return {
    command,
    pipelineId,
    ...(values.config ? { configPath: values.config } : {}),
    ...(values.language ? { language: values.language } : {}),
    ...(values.keywords ? { keywords: values.keywords } : {}),
    headed: values.headed === true,
    ...(values.query && values.query.length > 0 ? { queries: values.query } : {}),
    ...(values.mode ? { mode: values.mode } : {}),
    ...(values.endpoint ? { endpoint: values.endpoint } : {}),
    ...(values['max-results'] ? { maxResults: values['max-results'] } : {}),
  };
}

function printError(err: unknown): number {
  if (!(err instanceof PipelineTemplateError)) {
    process.stderr.write(`Unexpected error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    return EXIT_FAILURE;
  }
  process.stderr.write(`${err.code}: ${err.message}\n`);
  const keys = [
    'stage',
    'url',
    'selector',
    'path',
    'binary',
    'runDir',
    'attempts',
    'lastStatus',
    'lastCause',
    'missing',
    'extra',
    'profileDir',
    'cookiesFile',
    'minScore',
    'bestScore',
    'minUnusedLinks',
    'minLikes',
    'topic',
    'topics',
    'failedChecks',
  ];
  for (const key of keys) {
    const value = err.context[key];
    if (value !== undefined) process.stderr.write(`  ${key}: ${JSON.stringify(value)}\n`);
  }
  const evidence = err.context.evidence as { screenshot?: string; page?: string } | undefined;
  if (evidence?.screenshot) process.stderr.write(`  evidence screenshot: ${evidence.screenshot}\n`);
  if (evidence?.page) process.stderr.write(`  evidence page: ${evidence.page}\n`);
  return err instanceof ConfigError ? EXIT_USAGE : EXIT_FAILURE;
}

function assertUnsupportedFlags(pipelineId: string, disallowed: Array<[string, boolean]>): void {
  const active = disallowed.filter(([, present]) => present).map(([flag]) => flag);
  if (active.length === 0) return;
  throw new ConfigError(
    'CONFIG_INVALID',
    `Flag(s) ${active.join(', ')} are not supported for pipeline "${pipelineId}".`,
    { pipelineId, flags: active },
  );
}

async function loadXblog(configPath: string, cli: ParsedCli): Promise<{ config: XblogConfig; overrides: Record<string, unknown> }> {
  assertUnsupportedFlags('xblog', [
    ['--query', cli.queries !== undefined],
    ['--mode', cli.mode !== undefined],
    ['--endpoint', cli.endpoint !== undefined],
    ['--max-results', cli.maxResults !== undefined],
  ]);
  const definition = getPipeline<XblogConfig, XblogDeps, XblogState>('xblog');
  const raw = await readJsonConfig(configPath, definition.configSchema);
  const applied = applyXblogOverrides(raw, {
    ...(cli.language ? { language: cli.language } : {}),
    ...(cli.keywords ? { keywords: cli.keywords } : {}),
    ...(cli.headed ? { headed: true } : {}),
  });
  return { config: resolveXblogPaths(applied.config, dirname(configPath)), overrides: applied.recorded };
}

function parsePositiveIntFlag(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new ConfigError('CONFIG_INVALID', `${flag} must be a positive integer, got ${JSON.stringify(raw)}.`, {
      flag,
      value: raw,
    });
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new ConfigError('CONFIG_INVALID', `${flag} must be a positive integer, got ${JSON.stringify(raw)}.`, {
      flag,
      value: raw,
    });
  }
  return num;
}

async function loadXcliserp(
  configPath: string,
  cli: ParsedCli,
): Promise<{ config: XcliserpConfig; overrides: Record<string, unknown> }> {
  assertUnsupportedFlags('xcliserp', [
    ['--language', cli.language !== undefined],
    ['--keywords', cli.keywords !== undefined],
    ['--headed', cli.headed],
  ]);
  const definition = getPipeline<XcliserpConfig, XcliserpDeps, XcliserpState>('xcliserp');
  const raw = await readJsonConfig(configPath, definition.configSchema);
  const applied = applyXcliserpOverrides(raw, {
    ...(cli.queries ? { queries: cli.queries } : {}),
    ...(cli.mode ? { mode: cli.mode } : {}),
    ...(cli.endpoint ? { endpointMode: cli.endpoint } : {}),
    ...(cli.maxResults !== undefined
      ? { maxResultsPerQuery: parsePositiveIntFlag(cli.maxResults, '--max-results') }
      : {}),
  });
  return { config: resolveXcliserpPaths(applied.config, dirname(configPath)), overrides: applied.recorded };
}

async function loadXhotposts(
  configPath: string,
  cli: ParsedCli,
): Promise<{ config: XhotpostsConfig; overrides: Record<string, unknown> }> {
  assertUnsupportedFlags('xhotposts', [
    ['--keywords', cli.keywords !== undefined],
    ['--headed', cli.headed],
    ['--endpoint', cli.endpoint !== undefined],
  ]);
  const definition = getPipeline<XhotpostsConfig, XhotpostsDeps, XhotpostsState>('xhotposts');
  const raw = await readJsonConfig(configPath, definition.configSchema);
  const applied = applyXhotpostsOverrides(raw, {
    ...(cli.queries ? { queries: cli.queries } : {}),
    ...(cli.mode ? { mode: cli.mode } : {}),
    ...(cli.maxResults !== undefined
      ? { maxResultsPerQuery: parsePositiveIntFlag(cli.maxResults, '--max-results') }
      : {}),
    ...(cli.language ? { language: cli.language } : {}),
  });
  return { config: resolveXhotpostsPaths(applied.config, dirname(configPath)), overrides: applied.recorded };
}

async function loadXtrader(
  configPath: string,
  cli: ParsedCli,
): Promise<{ config: XtraderConfig; overrides: Record<string, unknown> }> {
  assertUnsupportedFlags('xtrader', [
    ['--keywords', cli.keywords !== undefined],
    ['--headed', cli.headed],
  ]);
  const definition = getPipeline<XtraderConfig, XtraderDeps, XtraderState>('xtrader');
  const raw = await readJsonConfig(configPath, definition.configSchema);
  const applied = applyXtraderOverrides(raw, {
    ...(cli.queries ? { queries: cli.queries } : {}),
    ...(cli.mode ? { mode: cli.mode } : {}),
    ...(cli.endpoint ? { endpointMode: cli.endpoint } : {}),
    ...(cli.maxResults !== undefined
      ? { maxResultsPerQuery: parsePositiveIntFlag(cli.maxResults, '--max-results') }
      : {}),
    ...(cli.language ? { language: cli.language } : {}),
  });
  return { config: resolveXtraderPaths(applied.config, dirname(configPath)), overrides: applied.recorded };
}

async function executeWithCleanup<C, D, S>(params: {
  definition: PipelineDefinition<C, D, S>;
  configPath: string;
  config: C;
  overrides: Record<string, unknown>;
  deps: D;
  storageRoot: string;
  saveLlmTranscripts?: boolean;
}): Promise<number> {
  let activeRun: RunStore | undefined;
  processCleanup.install({
    onInterrupt: async (signal) => {
      if (!activeRun) return;
      await activeRun.updateManifest({
        status: 'failed',
        finishedAt: new Date().toISOString(),
        error: toLogError(
          new PipelineTemplateError('RUN_INTERRUPTED', `Run interrupted by ${signal}.`, { signal }),
        ),
      });
    },
  });

  try {
    const outcome = await runPipeline({
      definition: params.definition,
      configPath: params.configPath,
      config: params.config,
      overrides: params.overrides,
      deps: params.deps,
      storageRoot: params.storageRoot,
      mirror: true,
      saveLlmTranscripts: params.saveLlmTranscripts ?? false,
      onRunCreated: (run) => {
        activeRun = run;
      },
    });
    process.stdout.write(`Run ${outcome.runId} succeeded.\n`);
    process.stdout.write(`Run directory: ${outcome.runDir}\n`);
    return EXIT_OK;
  } finally {
    activeRun = undefined;
    processCleanup.uninstall();
  }
}

async function runCommand(cli: ParsedCli): Promise<number> {
  getPipeline(cli.pipelineId);
  if (!cli.configPath) {
    process.stderr.write(`--config is required.\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const configPath = resolve(cli.configPath);

  if (cli.pipelineId === 'xblog') {
    const { config, overrides } = await loadXblog(configPath, cli);
    const llmConfig = await readJsonConfig(config.llm.profilesFile, llmConfigSchema);
    const { createRealDeps } = await import('./pipeline/xblog/deps.js');
    const definition = getPipeline<XblogConfig, XblogDeps, XblogState>('xblog');
    return executeWithCleanup({
      definition,
      configPath,
      config,
      overrides,
      deps: createRealDeps(config, llmConfig),
      storageRoot: config.storage.root,
      saveLlmTranscripts: config.logging.saveLlmTranscripts,
    });
  }

  if (cli.pipelineId === 'xcliserp') {
    const { config, overrides } = await loadXcliserp(configPath, cli);
    const definition = getPipeline<XcliserpConfig, XcliserpDeps, XcliserpState>('xcliserp');
    return executeWithCleanup({
      definition,
      configPath,
      config,
      overrides,
      deps: createXcliserpDeps(config),
      storageRoot: config.storage.root,
    });
  }

  if (cli.pipelineId === 'xhotposts') {
    const { config, overrides } = await loadXhotposts(configPath, cli);
    const definition = getPipeline<XhotpostsConfig, XhotpostsDeps, XhotpostsState>('xhotposts');
    return executeWithCleanup({
      definition,
      configPath,
      config,
      overrides,
      deps: createXhotpostsDeps(config),
      storageRoot: config.storage.root,
      saveLlmTranscripts: config.logging.saveLlmTranscripts,
    });
  }

  if (cli.pipelineId === 'xtrader') {
    const { config, overrides } = await loadXtrader(configPath, cli);
    const definition = getPipeline<XtraderConfig, XtraderDeps, XtraderState>('xtrader');
    return executeWithCleanup({
      definition,
      configPath,
      config,
      overrides,
      deps: createXtraderDeps(config),
      storageRoot: config.storage.root,
      saveLlmTranscripts: config.logging.saveLlmTranscripts,
    });
  }

  throw new ConfigError('PIPELINE_UNSUPPORTED', `CLI runner is not wired for pipeline "${cli.pipelineId}".`, {
    pipelineId: cli.pipelineId,
  });
}

async function loginCommand(cli: ParsedCli): Promise<number> {
  if (cli.pipelineId !== 'xblog') {
    getPipeline(cli.pipelineId);
    throw new ConfigError('PIPELINE_UNSUPPORTED', 'Only the xblog pipeline has a login command.', {
      pipelineId: cli.pipelineId,
    });
  }
  if (!cli.configPath) {
    process.stderr.write(`--config is required.\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const configPath = resolve(cli.configPath);
  const { config } = await loadXblog(configPath, cli);
  if (config.auth.mode !== 'profile') {
    throw new ConfigError('AUTH_MODE_INVALID', 'login requires auth.mode "profile" in the config.', {
      mode: config.auth.mode,
    });
  }
  if (!config.auth.profileDir) {
    throw new ConfigError('CONFIG_INVALID', 'auth.profileDir is required in profile mode.', {});
  }

  const [{ launchFirefox }, { navigateWithRetry }, { waitForManualLogin }, { X_BASE_URL }] = await Promise.all([
    import('./lib/browser/firefox.js'),
    import('./lib/browser/navigation.js'),
    import('./module/x/auth.js'),
    import('./module/x/search.js'),
  ]);

  const logger = new JsonlLogger({
    file: join(config.storage.root, 'logs', `login-${Date.now()}.jsonl`),
    runId: `login-${Date.now()}`,
    pipelineId: 'xblog',
    mirror: true,
  });

  processCleanup.install();
  const session = await launchFirefox({
    firefoxBinary: config.browser.firefoxBinary,
    geckodriverBinary: config.browser.geckodriverBinary,
    profileDir: config.auth.profileDir,
    headless: false,
    windowSize: config.browser.windowSize,
    ...(config.browser.proxy ? { proxy: config.browser.proxy } : {}),
    logDir: join(config.storage.root, 'logs', 'webdriver'),
    pageLoadTimeoutMs: config.browser.pageLoadTimeoutMs,
    logger,
  });

  try {
    await navigateWithRetry(session.browser, {
      url: `${X_BASE_URL}/login`,
      logger,
      stage: 'login',
      maxAttempts: 1,
    });
    const { handle } = await waitForManualLogin(session, { logger, timeoutMs: 10 * 60 * 1000 });
    process.stdout.write(`\nLogged in as @${handle}. Profile: ${config.auth.profileDir}\n`);
    return EXIT_OK;
  } finally {
    const report = await session.close();
    if (report.errors.length > 0) {
      process.stderr.write(`Browser close reported problems: ${report.errors.join('; ')}\n`);
    }
    logger.close();
    processCleanup.uninstall();
  }
}

async function resolveStorageRoot(pipelineId: string, configPath: string): Promise<string> {
  if (pipelineId === 'xblog') {
    const raw = await readJsonConfig(configPath, getPipeline<XblogConfig, XblogDeps, XblogState>('xblog').configSchema);
    return resolveXblogPaths(raw, dirname(configPath)).storage.root;
  }
  if (pipelineId === 'xcliserp') {
    const raw = await readJsonConfig(
      configPath,
      getPipeline<XcliserpConfig, XcliserpDeps, XcliserpState>('xcliserp').configSchema,
    );
    return resolveXcliserpPaths(raw, dirname(configPath)).storage.root;
  }
  if (pipelineId === 'xhotposts') {
    const raw = await readJsonConfig(
      configPath,
      getPipeline<XhotpostsConfig, XhotpostsDeps, XhotpostsState>('xhotposts').configSchema,
    );
    return resolveXhotpostsPaths(raw, dirname(configPath)).storage.root;
  }
  if (pipelineId === 'xtrader') {
    const raw = await readJsonConfig(
      configPath,
      getPipeline<XtraderConfig, XtraderDeps, XtraderState>('xtrader').configSchema,
    );
    return resolveXtraderPaths(raw, dirname(configPath)).storage.root;
  }
  throw new ConfigError('PIPELINE_UNSUPPORTED', `Cannot resolve storage root for pipeline "${pipelineId}".`, {
    pipelineId,
  });
}

async function runsCommand(cli: ParsedCli): Promise<number> {
  getPipeline(cli.pipelineId);
  const configPath = cli.configPath ? resolve(cli.configPath) : undefined;
  const storageRoot = configPath ? await resolveStorageRoot(cli.pipelineId, configPath) : join(process.cwd(), 'data');
  const runsDir = join(storageRoot, 'pipelines', cli.pipelineId, 'runs');

  let ids: string[];
  try {
    ids = (await readdir(runsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      process.stdout.write(`No runs found in ${runsDir}\n`);
      return EXIT_OK;
    }
    throw err;
  }

  let code = EXIT_OK;
  for (const id of ids) {
    const manifestPath = join(runsDir, id, 'run.json');
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        status?: string;
        stages?: Array<{ id: string; status: string }>;
        result?: {
          draftUrl?: string | null;
          readCount?: number;
          candidatesCount?: number;
          selectedTopic?: string | null;
          selectedPostUrl?: string | null;
          articleTitle?: string | null;
        };
      };
      const failed = manifest.stages?.find((stage) => stage.status === 'failed');
      const summary =
        manifest.result?.selectedPostUrl !== undefined
          ? `target=${manifest.result.selectedPostUrl ?? '-'}\tarticle=${manifest.result.articleTitle ?? '-'}`
          : manifest.result?.selectedTopic !== undefined || manifest.result?.articleTitle !== undefined
            ? `topic=${manifest.result.selectedTopic ?? '-'}\tarticle=${manifest.result.articleTitle ?? '-'}`
            : manifest.result?.readCount !== undefined
              ? `read=${manifest.result.readCount}/${manifest.result.candidatesCount ?? 0}`
              : `draft=${manifest.result?.draftUrl ?? '-'}`;
      process.stdout.write(
        `${id}\t${manifest.status ?? 'unknown'}\tfailed=${failed ? `${failed.id} (${failed.status})` : '-'}\t${summary}\n`,
      );
    } catch (err) {
      process.stderr.write(`${id}\tunreadable run.json: ${err instanceof Error ? err.message : String(err)}\n`);
      code = EXIT_FAILURE;
    }
  }
  return code;
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseCli(argv);
  if (typeof parsed === 'string') {
    process.stderr.write(`${parsed}\n`);
    return EXIT_USAGE;
  }

  try {
    if (parsed.command === 'run') return await runCommand(parsed);
    if (parsed.command === 'login') return await loginCommand(parsed);
    if (parsed.command === 'runs') return await runsCommand(parsed);
    process.stderr.write(`Unknown command "${parsed.command}".\n\n${USAGE}\n`);
    return EXIT_USAGE;
  } catch (err) {
    return printError(err);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`Fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exitCode = EXIT_FAILURE;
  },
);
