import type { Config, SpaceConfig } from '../config';
import { SctxError } from '../errors';
import type { AnthropicJudgeProviderOptions } from './provider/anthropic';
import { AnthropicJudgeProvider, RECOMMENDED_ANTHROPIC_MODEL } from './provider/anthropic';
import { FakeJudgeProvider } from './provider/fake';
import type { JevJudgeProviderOptions } from './provider/jev';
import { JEV_LATEST, JevJudgeProvider } from './provider/jev';
import { OpenAIJudgeProvider, RECOMMENDED_OPENAI_MODEL } from './provider/openai';
import type { OpenAIDecisionsJudgeProviderOptions } from './provider/openai-decisions';
import { OpenAIDecisionsJudgeProvider, RECOMMENDED_OPENAI_DECISIONS_MODEL } from './provider/openai-decisions';
import {
  type HydratedProvider,
  MODEL_PROVIDER_APIS,
  type ModelProviderConfig,
  type SemanticJudgeProvider,
} from './types';

type Env = Record<string, string | undefined>;

const OPENROUTER_COMPLETIONS_ENDPOINT = 'https://openrouter.ai/api/v1';

const RECOMMENDED_OPENROUTER_OPENAI_DECISIONS_MODEL = `openai/${RECOMMENDED_OPENAI_DECISIONS_MODEL}-decisions`;
const RECOMMENDED_OPENROUTER_OPENAI_MODEL = `openai/${RECOMMENDED_OPENAI_MODEL}`;

const ANTHROPIC_KEY_ENV = 'ANTHROPIC_API_KEY';
const OPENAI_KEY_ENV = 'OPENAI_API_KEY';
const OPENROUTER_KEY_ENV = 'OPENROUTER_API_KEY';

const ANTHROPIC_BASE: ModelProviderConfig = {
  api: 'anthropic-messages',
  model: RECOMMENDED_ANTHROPIC_MODEL,
  apiKeyEnv: ANTHROPIC_KEY_ENV,
};
const OPENAI_BASE: ModelProviderConfig = {
  api: 'openai-completions',
  model: RECOMMENDED_OPENAI_MODEL,
  apiKeyEnv: OPENAI_KEY_ENV,
};

/**
 * Bundled providers: usable as a judge by name, without a `modelProviders` entry. A user entry of the
 * same name replaces one wholesale; fields it leaves out take the type defaults in the constructors.
 * Every value here is explicit: no bundle reads the environment.
 */
export const BUNDLED_PROVIDERS: Record<string, ModelProviderConfig> = {
  'typesafe-jev': { api: 'typesafe-systemone', model: JEV_LATEST, apiKeyEnv: 'TYPESAFE_API_KEY' },
  'openrouter-jev': { api: 'openrouter-decisions', model: `~typesafe/${JEV_LATEST}`, apiKeyEnv: OPENROUTER_KEY_ENV },
  'openrouter-openai-decisions': {
    api: 'openrouter-decisions',
    model: RECOMMENDED_OPENROUTER_OPENAI_DECISIONS_MODEL,
    apiKeyEnv: OPENROUTER_KEY_ENV,
  },
  'openai-decisions': {
    api: 'openai-decisions',
    model: RECOMMENDED_OPENAI_DECISIONS_MODEL,
    apiKeyEnv: OPENAI_KEY_ENV,
  },
  anthropic: ANTHROPIC_BASE,
  'anthropic-haiku-5-5': { api: 'anthropic-messages', model: 'claude-haiku-5-5', apiKeyEnv: ANTHROPIC_KEY_ENV },
  'anthropic-env': {
    ...ANTHROPIC_BASE,
    modelEnv: 'ANTHROPIC_MODEL',
  },
  openai: OPENAI_BASE,
  'openai-env': {
    ...OPENAI_BASE,
    modelEnv: 'OPENAI_MODEL',
    endpointEnv: 'OPENAI_BASE_URL',
  },
  'openrouter-openai': {
    api: 'openai-completions',
    endpoint: OPENROUTER_COMPLETIONS_ENDPOINT,
    model: RECOMMENDED_OPENROUTER_OPENAI_MODEL,
    apiKeyEnv: OPENROUTER_KEY_ENV,
  },
} as const;

/** Each API reads its key from this variable unless `apiKeyEnv` names another one. Model and endpoint never read env vars. */
const DEFAULT_KEY_ENV: Record<string, string> = {
  'anthropic-messages': 'ANTHROPIC_API_KEY',
  'openai-completions': 'OPENAI_API_KEY',
  'openai-decisions': 'OPENAI_API_KEY',
  'openrouter-decisions': 'OPENROUTER_API_KEY',
  'typesafe-systemone': 'TYPESAFE_API_KEY',
} as const;

/** Semantic evaluation is misconfigured (no provider, unknown provider, missing key). Reported as a plain CLI error. */

/**
 * Hydrate a provider definition into concrete values, in one place. Per field: the explicit value
 * wins, then the named environment variable if it is set (a set-but-empty variable is an error, not
 * a silent fall-through), then the definition's own default. The key is special: it must resolve.
 */
export function hydrateProvider(name: string, def: ModelProviderConfig, env: Env = process.env): HydratedProvider {
  if (!(MODEL_PROVIDER_APIS as readonly string[]).includes(def.api)) {
    throw new SctxError(
      'E_MODEL_PROVIDER_INVALID',
      `Model provider "${name}" has unknown api "${def.api}". Use one of: ${MODEL_PROVIDER_APIS.join(', ')}.`,
    );
  }
  const fromEnv = (value: string | undefined, envName: string | undefined): string | undefined => {
    if (value !== undefined) return value;
    if (!envName) return undefined;
    const envValue = env[envName];
    if (envValue !== undefined && envValue.trim() === '') {
      throw new SctxError(
        'E_MODEL_PROVIDER_INVALID',
        `Model provider "${name}" has ${envName} set but empty; set a value or unset the variable.`,
      );
    }
    return envValue;
  };
  const model = fromEnv(def.model, def.modelEnv);
  const endpoint = fromEnv(def.endpoint, def.endpointEnv);
  const keyEnv = def.apiKeyEnv ?? DEFAULT_KEY_ENV[def.api];
  const apiKey = def.apiKey ?? (keyEnv ? env[keyEnv] : undefined);
  return { api: def.api, model, endpoint, apiKey, keyEnv };
}

/**
 * Instantiate one provider from a definition. The API is always explicit and is never inferred from
 * API keys in the environment, so a key set for another tool is never spent on judging. Constructors
 * apply their own API defaults for fields left undefined after hydration.
 */
export function createModelProvider(
  name: string,
  def: ModelProviderConfig,
  env: Env = process.env,
  options?: { requireKey?: boolean },
): SemanticJudgeProvider {
  const h = hydrateProvider(name, def, env);
  const requireKey = options?.requireKey ?? true;
  // OpenAI-compatible endpoints (Ollama, vLLM, ...) may need no key; the others must resolve one.
  // A key never borrows another provider's variable: only the named apiKeyEnv (or literal apiKey) counts.
  if (!h.apiKey && h.api !== 'openai-completions' && h.api !== 'fake') {
    if (requireKey) {
      throw new SctxError(
        'E_MODEL_PROVIDER_INVALID',
        `Model provider "${name}" (${h.api}) has no API key. Set ${h.keyEnv} in the environment, or "apiKey" / "apiKeyEnv" on the provider.`,
      );
    }
    // Cache-only runs construct the provider only to resolve its identity (model, endpoint, promptVersion).
    h.apiKey = 'cache-only';
  }
  switch (h.api) {
    case 'fake':
      return new FakeJudgeProvider();
    case 'anthropic-messages':
      return new AnthropicJudgeProvider(h as AnthropicJudgeProviderOptions);
    case 'openrouter-decisions':
    case 'typesafe-systemone':
      return new JevJudgeProvider(h as JevJudgeProviderOptions);
    case 'openai-decisions':
      return new OpenAIDecisionsJudgeProvider(h as OpenAIDecisionsJudgeProviderOptions);
    case 'openai-completions':
      return new OpenAIJudgeProvider(h);
  }
}

type JudgeConfig = Pick<Config, 'modelProviders' | 'semantic'>;
type SpaceJudgeConfig = Pick<SpaceConfig, 'semantic'>;
/**
 * The provider a CLI run asks for: none without `--semantic`; the named one with `--semantic <provider>`;
 * else the configured one.
 */
export function createJudgeProvider(
  config: JudgeConfig,
  space: SpaceJudgeConfig,
  semantic?: boolean | string,
  options?: { requireKey?: boolean },
): SemanticJudgeProvider | undefined {
  if (!semantic) return undefined;
  return _createJudgeProvider(config, space, typeof semantic === 'string' ? semantic : undefined, process.env, options);
}

/**
 * The provider for a run: the one named by `name` (the `--semantic <provider>` override), else the space's
 * `semantic.provider`, else the top-level one. The name resolves against `modelProviders` first, then
 * the bundled providers. Throws {@link SctxError} `E_MODEL_PROVIDER_INVALID` when it cannot be built.
 */
export function _createJudgeProvider(
  config: JudgeConfig,
  space: SpaceJudgeConfig = {},
  name?: string,
  env: Env = process.env,
  options?: { requireKey?: boolean },
): SemanticJudgeProvider {
  const chosen = name ?? space.semantic?.provider ?? config.semantic?.provider;
  if (!chosen) {
    throw new SctxError(
      'E_MODEL_PROVIDER_INVALID',
      '--semantic needs a model provider. Set "semantic.provider" in config.json, or pass --semantic <provider>.',
    );
  }
  const def = config.modelProviders?.[chosen] ?? BUNDLED_PROVIDERS[chosen];
  if (!def) {
    const known = [...Object.keys(BUNDLED_PROVIDERS), ...Object.keys(config.modelProviders ?? {})];

    throw new SctxError(
      'E_MODEL_PROVIDER_INVALID',
      `Model provider "${chosen}" is not configured.${known.length ? ` Known providers: ${known.join(', ')}.` : ''}`,
    );
  }
  return createModelProvider(chosen, def, env, options);
}
