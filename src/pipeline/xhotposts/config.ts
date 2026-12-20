import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { ConfigError } from '../../lib/errors.js';
import { assertSafeKey } from '../../lib/ids.js';
import { envImageProfileSchema, envLlmProfileSchema } from '../../lib/llm/config.js';

const positiveInt = z.number().int().positive();

export const xhotpostsConfigSchema = z
  .object({
    storage: z.object({ root: z.string().min(1) }).strict(),
    search: z
      .object({
        queries: z.array(z.string().min(1)).min(1),
        mode: z.enum(['latest', 'top']),
        tool: z.enum(['x_keyword_search', 'x_search']),
        maxResultsPerQuery: positiveInt,
      })
      .strict(),
    topicSearch: z
      .object({
        queryTemplate: z.string().min(1),
        mode: z.enum(['latest', 'top']),
        tool: z.enum(['x_keyword_search', 'x_search']),
        maxResultsPerQuery: positiveInt,
        fallbackToStep1Candidates: z.boolean(),
      })
      .strict(),
    grok: z
      .object({
        binary: z.string().min(1),
        model: z.string().min(1).nullable(),
        maxTurns: positiveInt,
        timeoutMs: positiveInt,
        noMemory: z.boolean(),
        customPromptTemplate: z.string().min(1).nullable(),
      })
      .strict(),
    llm: envLlmProfileSchema,
    aa: z
      .object({
        enabled: z.boolean(),
        apiKeyEnv: z.string().min(1),
        curlBinary: z.string().min(1),
        endpoint: z.string().url(),
        freeFallbackEndpoint: z.string().url().nullable(),
        topModels: positiveInt,
        timeoutMs: positiveInt,
      })
      .strict(),
    personalAgents: z
      .object({
        enabled: z.boolean(),
        apiKeyEnv: z.string().min(1),
        curlBinary: z.string().min(1),
        endpoint: z.string().url(),
        maxEntries: positiveInt,
        timeoutMs: positiveInt,
        definition: z.string().trim().min(1),
      })
      .strict(),
    topics: z
      .object({
        topCount: positiveInt,
        minUnusedLinks: positiveInt,
        maxTokens: positiveInt,
      })
      .strict(),
    article: z
      .object({
        language: z.enum(['en', 'zh']),
        maxItems: positiveInt,
        maxTokens: positiveInt,
      })
      .strict(),
    titleImage: z
      .object({
        enabled: z.boolean(),
        image: envImageProfileSchema,
        logoEndpoint: z.string().url(),
        aiLogoBaseUrl: z.string().url().optional(),
        apiKeyEnv: z.string().min(1),
        curlBinary: z.string().min(1),
        sipsBinary: z.string().min(1),
        ffmpegBinary: z.string().min(1),
        maxLogos: positiveInt,
        timeoutMs: positiveInt,
      })
      .strict(),
    history: z
      .object({
        pipelineId: z.string().min(1),
      })
      .strict(),
    logging: z
      .object({
        saveRawPayloads: z.boolean(),
        saveLlmTranscripts: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const trimmedQueries = config.search.queries.map((query) => query.trim());
    trimmedQueries.forEach((query, index) => {
      if (query === '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['search', 'queries', index],
          message: 'query must not be empty',
        });
      }
    });

    const seenQueries = new Set<string>();
    trimmedQueries.forEach((query, index) => {
      if (seenQueries.has(query)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['search', 'queries', index],
          message: `duplicate query "${query}"`,
        });
      }
      seenQueries.add(query);
    });

    if (!config.topicSearch.queryTemplate.includes('{{topic}}')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['topicSearch', 'queryTemplate'],
        message: 'queryTemplate must include {{topic}} placeholder',
      });
    }

    try {
      assertSafeKey(config.history.pipelineId);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['history', 'pipelineId'],
        message: `history.pipelineId "${config.history.pipelineId}" must be a safe path segment`,
      });
    }
  });

export type XhotpostsConfig = z.infer<typeof xhotpostsConfigSchema>;

export interface XhotpostsCliOverrides {
  queries?: string[];
  mode?: string;
  maxResultsPerQuery?: number;
  language?: string;
}

export interface AppliedXhotpostsOverrides {
  config: XhotpostsConfig;
  recorded: Record<string, unknown>;
}

/**
 * Applies CLI overrides to the parsed xhotposts config, then validates with the
 * same strict schema. Overrides are recorded verbatim in run.json.
 */
export function applyOverrides(
  config: XhotpostsConfig,
  overrides: XhotpostsCliOverrides,
): AppliedXhotpostsOverrides {
  const next = structuredClone(config) as Record<string, unknown>;
  const recorded: Record<string, unknown> = {};
  const search = next.search as Record<string, unknown>;
  const article = next.article as Record<string, unknown>;

  if (overrides.queries !== undefined) {
    const trimmed = overrides.queries.map((query) => query.trim());
    search.queries = trimmed;
    recorded.queries = trimmed;
  }
  if (overrides.mode !== undefined) {
    search.mode = overrides.mode;
    recorded.mode = overrides.mode;
  }
  if (overrides.maxResultsPerQuery !== undefined) {
    search.maxResultsPerQuery = overrides.maxResultsPerQuery;
    recorded.maxResultsPerQuery = overrides.maxResultsPerQuery;
  }
  if (overrides.language !== undefined) {
    article.language = overrides.language;
    recorded.language = overrides.language;
  }

  const result = xhotpostsConfigSchema.safeParse(next);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    throw new ConfigError(
      'CONFIG_INVALID',
      `Invalid overrides: ${issues.map((issue) => `${issue.path || '<root>'}: ${issue.message}`).join('; ')}`,
      { issues, overrides: recorded },
    );
  }
  return { config: result.data, recorded };
}

function resolvePathIfRelative(value: string, baseDir: string): string {
  return isAbsolute(value) ? value : resolve(baseDir, value);
}

function resolveBinaryPath(value: string, baseDir: string): string {
  if (isAbsolute(value)) return value;
  if (value.includes('/') || value.includes('\\')) return resolve(baseDir, value);
  return value;
}

/**
 * Resolves configured paths against the config file's directory while keeping
 * bare command names (like "grok") intact for PATH resolution.
 */
export function resolveConfigPaths(config: XhotpostsConfig, baseDir: string): XhotpostsConfig {
  return {
    ...config,
    storage: { root: resolvePathIfRelative(config.storage.root, baseDir) },
    grok: {
      ...config.grok,
      binary: resolveBinaryPath(config.grok.binary, baseDir),
    },
    aa: {
      ...config.aa,
      curlBinary: resolveBinaryPath(config.aa.curlBinary, baseDir),
    },
    personalAgents: {
      ...config.personalAgents,
      curlBinary: resolveBinaryPath(config.personalAgents.curlBinary, baseDir),
    },
    titleImage: {
      ...config.titleImage,
      curlBinary: resolveBinaryPath(config.titleImage.curlBinary, baseDir),
      sipsBinary: resolveBinaryPath(config.titleImage.sipsBinary, baseDir),
      ffmpegBinary: resolveBinaryPath(config.titleImage.ffmpegBinary, baseDir),
    },
  };
}
