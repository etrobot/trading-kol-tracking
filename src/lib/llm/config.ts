import { z } from 'zod';
import { requireEnv } from '../config/load.js';
import { ConfigError } from '../errors.js';

export const llmProfileSchema = z
  .object({
    apiStyle: z.literal('openai-chat'),
    baseUrlEnv: z.string().min(1),
    apiKeyEnv: z.string().min(1),
    model: z.string().min(1),
    timeoutMs: z.number().int().positive(),
    maxRetries: z.number().int().min(0),
    retryBaseDelayMs: z.number().int().min(0),
  })
  .strict();

export const imageProfileSchema = z
  .object({
    apiStyle: z.literal('openai-images'),
    baseUrlEnv: z.string().min(1),
    apiKeyEnv: z.string().min(1),
    model: z.string().min(1),
    size: z.string().min(1),
    timeoutMs: z.number().int().positive(),
    maxRetries: z.number().int().min(0),
  })
  .strict();

export const envImageProfileSchema = z
  .object({
    apiStyle: z.literal('openai-images'),
    baseUrlEnv: z.string().min(1),
    apiKeyEnv: z.string().min(1),
    modelEnv: z.string().min(1),
    size: z.string().min(1),
    timeoutMs: z.number().int().positive(),
    maxRetries: z.number().int().min(0),
  })
  .strict();

export const llmConfigSchema = z
  .object({
    profiles: z.record(llmProfileSchema),
    image: imageProfileSchema,
  })
  .strict();

export const envLlmProfileSchema = z
  .object({
    baseUrlEnv: z.string().min(1),
    apiKeyEnv: z.string().min(1),
    modelEnv: z.string().min(1),
    timeoutMs: z.number().int().positive(),
    maxRetries: z.number().int().min(0),
    retryBaseDelayMs: z.number().int().min(0),
  })
  .strict();

export type LlmConfig = z.infer<typeof llmConfigSchema>;
export type LlmProfile = z.infer<typeof llmProfileSchema>;
export type ImageProfile = z.infer<typeof imageProfileSchema>;
export type EnvImageProfileConfig = z.infer<typeof envImageProfileSchema>;
export type EnvLlmProfileConfig = z.infer<typeof envLlmProfileSchema>;

export interface ResolvedLlmProfile extends LlmProfile {
  name: string;
  baseUrl: string;
  apiKey: string;
}

export interface ResolvedImageProfile extends Omit<ImageProfile, 'model'> {
  model: string;
  baseUrl: string;
  apiKey: string;
  modelEnv?: string;
}

const PLACEHOLDER_HOST = 'example-gateway';
const PLACEHOLDER_MODEL = 'your-model-id';
const PLACEHOLDER_IMAGE_MODEL = 'your-image-model-id';

const baseUrlSchema = z.string().url();

/** Reads a gateway root from the named env var and rejects non-URLs. */
function resolveBaseUrl(envName: string): string {
  const value = requireEnv(envName);
  const parsed = baseUrlSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      'CONFIG_INVALID',
      `Environment variable ${envName} is not a valid URL. Set it to the gateway root, for example https://gateway.example/v1.`,
      { name: envName, value },
    );
  }
  console.log(`[llm] resolved baseUrl from ${envName}: ${parsed.data}`);
  return parsed.data;
}

function rejectPlaceholders(what: string, baseUrl: string, model: string): void {
  let host = '';
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    host = '';
  }
  if (host === PLACEHOLDER_HOST || model === PLACEHOLDER_MODEL || model === PLACEHOLDER_IMAGE_MODEL) {
    throw new ConfigError(
      'LLM_PLACEHOLDER_CONFIG',
      `${what} still points at the example gateway or model. Set a real base URL in the environment and a real model in config/llm.json.`,
      { what, baseUrl, model },
    );
  }
}

/** Resolves a named chat profile. Unknown names are an error, never a default. */
export function resolveProfile(config: LlmConfig, name: string): ResolvedLlmProfile {
  const profile = config.profiles[name];
  if (!profile) {
    throw new ConfigError(
      'LLM_PROFILE_UNKNOWN',
      `LLM profile "${name}" is not defined in config/llm.json. Known profiles: ${Object.keys(config.profiles).join(', ') || '<none>'}.`,
      { name, known: Object.keys(config.profiles) },
    );
  }
  const baseUrl = resolveBaseUrl(profile.baseUrlEnv);
  rejectPlaceholders(`LLM profile "${name}"`, baseUrl, profile.model);
  return { ...profile, name, baseUrl, apiKey: requireEnv(profile.apiKeyEnv) };
}

function resolveImageCore(
  what: string,
  baseUrlEnv: string,
  apiKeyEnv: string,
  model: string,
  rest: Omit<ImageProfile, 'baseUrlEnv' | 'apiKeyEnv' | 'model'>,
  modelEnv?: string,
): ResolvedImageProfile {
  const baseUrl = resolveBaseUrl(baseUrlEnv);
  rejectPlaceholders(what, baseUrl, model);
  return {
    ...rest,
    baseUrlEnv,
    apiKeyEnv,
    model,
    baseUrl,
    apiKey: requireEnv(apiKeyEnv),
    ...(modelEnv ? { modelEnv } : {}),
  };
}

export function resolveImageProfile(config: LlmConfig): ResolvedImageProfile {
  return resolveImageCore(
    'Image profile',
    config.image.baseUrlEnv,
    config.image.apiKeyEnv,
    config.image.model,
    {
      apiStyle: config.image.apiStyle,
      size: config.image.size,
      timeoutMs: config.image.timeoutMs,
      maxRetries: config.image.maxRetries,
    },
  );
}

/** Resolves an OpenAI-compatible image profile whose base URL, API key, and model come from env vars. */
export function resolveEnvImageProfile(config: EnvImageProfileConfig, what = 'Env image profile'): ResolvedImageProfile {
  const model = requireEnv(config.modelEnv).trim();
  return resolveImageCore(
    what,
    config.baseUrlEnv,
    config.apiKeyEnv,
    model,
    {
      apiStyle: config.apiStyle,
      size: config.size,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
    },
    config.modelEnv,
  );
}

/** Resolves an OpenAI-compatible chat profile whose base URL, API key, and model all come from env vars. */
export function resolveEnvProfile(config: EnvLlmProfileConfig, name = 'env-default'): ResolvedLlmProfile {
  const baseUrl = resolveBaseUrl(config.baseUrlEnv);
  const model = requireEnv(config.modelEnv).trim();
  rejectPlaceholders(`LLM profile "${name}"`, baseUrl, model);
  return {
    apiStyle: 'openai-chat',
    name,
    baseUrl,
    baseUrlEnv: config.baseUrlEnv,
    apiKeyEnv: config.apiKeyEnv,
    apiKey: requireEnv(config.apiKeyEnv),
    model,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    retryBaseDelayMs: config.retryBaseDelayMs,
  };
}
