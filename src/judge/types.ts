import type { RuleCategory, SpaceNode } from '../types';

/** A semantic rule as presented to a judge: the closed verdict set it must choose from. */
export interface SemanticRuleSpec {
  id: string;
  description: string;
  /** What the model judges against: the rule's rubric (or description), then its criterion. */
  rubric: string;
  category: RuleCategory | string;
  /** Allowed verdicts, each with a description of when it applies. */
  verdicts: Record<string, string>;
}

/**
 * A node related to the evaluated node by its rules' `scope`. It carries all the node's schema data; the body
 * (`data.content`) is present only when the rules' `includeContent` asks for it.
 */
export interface RelatedNode {
  /** How it relates to the evaluated node. A node can have several. */
  relations: Array<'parent' | 'sibling' | 'child' | 'ancestor' | 'descendant'>;
  title: string;
  type: string;
  /** Schema data without `title` and `type`. */
  data: Record<string, unknown>;
}

/** The schema's descriptions of node types, keyed by type name: the type's `description` and one text per field. */
export type SchemaDescriptions = Record<string, { description?: string; fields?: Record<string, string> }>;

/**
 * One node and the semantic rules to judge on it, which share one context: the same related nodes and the same
 * bodies. Judges may answer all rules in a single call.
 */
export interface SemanticJudgeInput {
  /**
   * The evaluated node, with its canonical type only. `schemaData` holds neither `title` nor `type`. Its body is in
   * `schemaData.content` only when the rules' `includeContent` asks for it.
   */
  node: Pick<SpaceNode, 'id' | 'title' | 'resolvedType' | 'schemaData'> & {
    /** Display titles of the node's parents. */
    parentTitles: string[];
  };
  /** Nodes the rules' `scope` adds, as a flat list. Absent when the scope is empty. */
  related?: RelatedNode[];
  /**
   * What the schema says about each node type in the input, keyed by type name: the type's `description` and a
   * description of each field. Absent when the schema describes none of them.
   */
  schemaDescriptions?: SchemaDescriptions;
  rules: SemanticRuleSpec[];
}

/** A judge's answer for one rule: a verdict from the rule's closed set. */
export interface SemanticJudgeVerdict {
  verdict: string;
  /** 0-1, when the judge reports one. */
  confidence?: number;
  /** Probability per verdict, when the judge reports a distribution. */
  probabilities?: Record<string, number>;
  /** Free-text reasoning; decision models may not provide it. */
  evidence?: string;
}

/** A judge's answer for one rule: a verdict, or an error that applies to that rule only. */
export type SemanticJudgeResult = SemanticJudgeVerdict | { error: string };

/** Concrete provider identity used in verdict cache keys. */
export interface JudgeProviderIdentity {
  api: string;
  model: string;
  endpoint?: string;
  /** Content hash of this provider's rendered prompt/framing template. */
  promptVersion?: string;
}

/**
 * How semantic validation interacts with the on-disk verdict cache:
 * - `'use'` (default): read cached verdicts, judge misses, write fresh verdicts.
 * - `'refresh'`: ignore cached verdicts, judge everything, overwrite cache with fresh verdicts.
 * - `'only'`: read cached verdicts without calling the provider or writing; misses are omitted.
 * - `'off'`: bypass the cache entirely (neither reads nor writes).
 */
export type VerdictCacheMode = 'use' | 'refresh' | 'only' | 'off';

/** Judge interface. Results are keyed by rule id; a missing key is treated as an error (except in `cacheMode: 'only'`). */
export interface SemanticJudgeProvider {
  readonly name: string;
  /** Resolved wire API, model and endpoint for cache keying. */
  readonly identity?: JudgeProviderIdentity;
  /** Set by `withVerdictCache` to record how this provider uses the verdict cache. */
  readonly cacheMode?: VerdictCacheMode;
  evaluate(input: SemanticJudgeInput): Promise<Record<string, SemanticJudgeResult>>;
  /**
   * Optional: judge many nodes in one call, so a provider can fold them into fewer model calls. Returns one
   * result map per input, in order. A failure that affects only some inputs is reported as `{ error }`
   * results for those inputs' rules; throw only when nothing could be judged.
   */
  evaluateNodes?(inputs: SemanticJudgeInput[]): Promise<Array<Record<string, SemanticJudgeResult>>>;
}

/** Wire APIs a provider can speak. Names the request shape, never the vendor or model. */
export const MODEL_PROVIDER_APIS = [
  'openai-completions',
  'openai-decisions',
  'anthropic-messages',
  'openrouter-decisions',
  'typesafe-systemone',
  'fake',
] as const;
export type ModelProviderApi = (typeof MODEL_PROVIDER_APIS)[number];

/** How to reach a model: a bundled provider or config `modelProviders.<name>`, before hydration. */
export interface ModelProviderConfig {
  /** The wire API to speak. */
  api: ModelProviderApi;
  /** Fixed model override. Beats `modelEnv` and the bundled default. */
  model?: string;
  /** Environment variable that holds the model override. */
  modelEnv?: string;
  /** Fixed endpoint override. Beats `endpointEnv` and the bundled default. */
  endpoint?: string;
  /** Environment variable that holds the endpoint override. */
  endpointEnv?: string;
  /** Prefer `apiKeyEnv`: keys do not belong in config files. */
  apiKey?: string;
  /** Environment variable holding the key. */
  apiKeyEnv?: string;
}

/** A provider after hydration: every field is a concrete value; the implementation reads no environment. */
export interface HydratedProvider {
  api: ModelProviderApi;
  model?: string;
  endpoint?: string;
  apiKey?: string;
  /** The environment variable the key was read from, when one was named or defaulted. */
  keyEnv?: string;
}

/** Which model provider evaluates semantic rules: config `semantic`, at the top level or on a space. */
export interface JudgeConfig {
  /** Name of an entry in `modelProviders`, or a bundled provider. */
  provider?: string;
}
