import type { FromSchema } from 'json-schema-to-ts';

/** The JSON Schema dialect the structured-context dialect extends. */
export const JSON_SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';

export const SCHEMA_META_BASE_URL =
  'https://raw.githubusercontent.com/mindsocket/structured-context/main/schemas/generated';
export const SCHEMA_META_FILE = '_structured_context_schema_meta.json';

/** Meta-schema `$id` for a dialect version folder, e.g. `.../generated/0.12.0/_structured_context_schema_meta.json`. */
export function schemaMetaId(folder: string): string {
  return `${SCHEMA_META_BASE_URL}/${folder}/${SCHEMA_META_FILE}`;
}

/** The URL schemas set as `$schema` to follow the newest dialect. Resolves to the newest versioned meta-schema. */
export const SCHEMA_META_ID = schemaMetaId('latest');

/** Graph edge routing fields shared by hierarchy levels and relationships. */
export const EDGE_PROPS = {
  field: { type: 'string', minLength: 1 },
  fieldOn: { enum: ['child', 'parent'] },
  multiple: { type: 'boolean' },
} as const;

/** Embedding/template hint fields shared by hierarchy levels and relationships. */
export const EMBEDDING_PROPS = {
  templateFormat: { enum: ['heading', 'list', 'table', 'page'] },
  matchers: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
  embeddedTemplateFields: { type: 'array', items: { type: 'string', minLength: 1 } },
} as const;

/** Schema objects wrapping each prop group for type derivation via FromSchema. */
const EDGE_SCHEMA = {
  type: 'object',
  properties: EDGE_PROPS,
  additionalProperties: false,
} as const;

const EMBEDDING_SCHEMA = {
  type: 'object',
  properties: EMBEDDING_PROPS,
  additionalProperties: false,
} as const;

const HIERARCHY_LEVEL_SCHEMA = {
  type: 'object',
  properties: {
    type: { type: 'string', minLength: 1 },
    ...EDGE_PROPS,
    ...EMBEDDING_PROPS,
    selfRef: { type: 'boolean' },
    selfRefField: { type: 'string', minLength: 1 },
  },
  required: ['type'],
  additionalProperties: false,
} as const;

const SEVERITY_SCHEMA = { enum: ['error', 'warning', 'info'] } as const;

/** The verdicts the evaluation reserves besides a rule's own; a verdict map may set a severity for them. */
export const RESERVED_VERDICTS = ['missing-context'] as const;

/** Related-node kinds a semantic rule's `scope` can add: main-hierarchy edges only. `branch` is ancestors plus descendants. */
export const SEMANTIC_SCOPES = ['parent', 'siblings', 'children', 'ancestors', 'descendants', 'branch'] as const;

export const VERDICT_SEVERITY_SCHEMA = { enum: ['error', 'warning', 'info', 'ignore'] } as const;

/** The semantic part of a rule: a model evaluates the node against a rubric and returns a verdict. */
const SEMANTIC_SCHEMA = {
  type: 'object',
  properties: {
    /** What the model judges the node against. Falls back to the rule's `description`. */
    rubric: { type: 'string', minLength: 1 },
    /** What this rule adds to its rubric: the model reads it after the rubric. Lets a template's rubric stay generic. */
    criterion: { type: 'string', minLength: 1 },
    /**
     * The closed set of verdicts the model may return. Each is a description (what the verdict means, for the
     * model) or `{ description, guidance }`, where `guidance` is shown to the user when it fires.
     * Defaults to `pass`/`fail`.
     */
    verdicts: {
      type: 'object',
      additionalProperties: {
        oneOf: [
          { type: 'string', minLength: 1 },
          {
            type: 'object',
            properties: { description: { type: 'string', minLength: 1 }, guidance: { type: 'string', minLength: 1 } },
            required: ['description'],
            additionalProperties: false,
          },
        ],
      },
      minProperties: 2,
    },
    /**
     * Severity per verdict in effect (declared, default or reserved). A verdict mapped to `ignore` is judged but
     * not reported, and a verdict left out passes. Required with `verdicts`; with the default verdicts, `fail`
     * takes the rule's own `severity` instead.
     */
    severity: {
      type: 'object',
      additionalProperties: VERDICT_SEVERITY_SCHEMA,
      minProperties: 1,
    },
    /**
     * Related nodes, along main-hierarchy edges, sent with the evaluated node. Additive; left out or empty means
     * the evaluated node alone.
     */
    scope: {
      type: 'array',
      items: { enum: SEMANTIC_SCOPES },
      uniqueItems: true,
    },
    /**
     * Which node bodies are sent: `nodeOnly` (the evaluated node's), `fullScope` (it and every related node's),
     * or `true` for `fullScope`. Left out: no bodies.
     */
    includeContent: { enum: ['nodeOnly', 'fullScope', true] },
  },
  additionalProperties: false,
} as const;

const RULE_PROPERTIES = {
  id: { type: 'string', minLength: 1 },
  category: { enum: ['validation', 'coherence', 'workflow', 'best-practice'] },
  /**
   * Severity of a failed `expression` and of the default `fail` verdict. Defaults from the category.
   */
  severity: SEVERITY_SCHEMA,
  description: { type: 'string', minLength: 1 },
  /** JSONata test a node must pass. When the rule also has `semantic`, a failing node is reported without being evaluated by the model. */
  expression: { type: 'string', minLength: 1 },
  /** Optional JSONata applicability condition, evaluated per node before the rule runs. The rule applies only when it returns true. */
  when: { type: 'string', minLength: 1 },
  /** A model evaluates the node against a rubric. `{}` takes every default; `true` means the same. */
  semantic: { oneOf: [{ const: true }, SEMANTIC_SCHEMA] },
  type: { type: 'string', minLength: 1 },
  /** Run once for the whole space instead of once per node. */
  global: { type: 'boolean' },
  override: { type: 'boolean' },
  /** Whether a failure of this rule gates (suppresses) downstream rules on the node's hierarchy subtree. Defaults to true when the failure's severity is `error`. */
  gatesDescendants: { type: 'boolean' },
} as const;

const RULE_CONSTRAINTS = [
  // A rule has an expression, a semantic part, or both.
  { anyOf: [{ required: ['expression'] }, { required: ['semantic'] }] },
  // A global rule has no node to apply to or to evaluate.
  {
    if: { required: ['global'], properties: { global: { const: true } } },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema `if`/`then` keyword, not a thenable
    then: { not: { anyOf: [{ required: ['when'] }, { required: ['type'] }, { required: ['semantic'] }] } },
  },
  // Custom verdicts need a severity for each failing verdict.
  {
    if: { required: ['semantic'], properties: { semantic: { type: 'object', required: ['verdicts'] } } },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema `if`/`then` keyword, not a thenable
    then: { properties: { semantic: { type: 'object', required: ['severity'] } } },
  },
  // With the default verdicts, `fail` takes the rule's severity.
  {
    if: { required: ['semantic'], properties: { semantic: { type: 'object', not: { required: ['verdicts'] } } } },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema `if`/`then` keyword, not a thenable
    then: {
      properties: {
        semantic: { type: 'object', properties: { severity: { type: 'object', not: { required: ['fail'] } } } },
      },
    },
  },
  // A rule with custom verdicts and no expression has no failure for the top-level severity to describe.
  {
    if: {
      required: ['semantic'],
      properties: { semantic: { type: 'object', required: ['verdicts'] } },
      not: { required: ['expression'] },
    },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema `if`/`then` keyword, not a thenable
    then: { not: { required: ['severity'] } },
  },
] as const;

/** A rule as it runs: declared in full, or resolved from the template it extends. */
export const RULE_SCHEMA = {
  type: 'object',
  properties: RULE_PROPERTIES,
  required: ['id', 'category', 'description'],
  additionalProperties: false,
  allOf: RULE_CONSTRAINTS,
} as const;

/**
 * A rule as a schema declares it. A rule template (`abstract: true`) is a full rule that never runs. A rule with
 * `extends` names a template and declares only what it changes; it is checked as a full rule once resolved.
 */
const DECLARED_RULE_SCHEMA = {
  oneOf: [
    { ...RULE_SCHEMA, properties: { ...RULE_PROPERTIES, abstract: { type: 'boolean' } } },
    {
      type: 'object',
      properties: { ...RULE_PROPERTIES, extends: { type: 'string', minLength: 1 } },
      required: ['id', 'extends'],
      additionalProperties: false,
    },
  ],
} as const;

const REF_SCHEMA = {
  type: 'object',
  properties: {
    $ref: { type: 'string', minLength: 1 },
  },
  required: ['$ref'],
  additionalProperties: false,
} as const;

const HIERARCHY_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    override: { type: 'boolean' },
    levels: {
      type: 'array',
      minItems: 1,
      items: {
        oneOf: [{ type: 'string', minLength: 1 }, HIERARCHY_LEVEL_SCHEMA],
      },
    },
    allowSkipLevels: { type: 'boolean' },
  },
  required: ['levels'],
  additionalProperties: false,
} as const;

const RELATIONSHIP_SCHEMA = {
  type: 'object',
  properties: {
    parent: { type: 'string', minLength: 1 },
    type: { type: 'string', minLength: 1 },
    ...EDGE_PROPS,
    ...EMBEDDING_PROPS,
    override: { type: 'boolean' },
  },
  required: ['parent', 'type'],
  additionalProperties: false,
} as const;

/** An alias target: a type name, or `{ type, override: true }` to replace an imported alias. */
const ALIAS_SCHEMA = {
  oneOf: [
    { type: 'string', minLength: 1 },
    {
      type: 'object',
      properties: {
        type: { type: 'string', minLength: 1 },
        override: { type: 'boolean' },
      },
      required: ['type'],
      additionalProperties: false,
    },
  ],
} as const;

/**
 * Names that cannot be declared as filter view parameters: JSONata built-in functions,
 * structured-context's `$matchesIfSet` helper, and `Object.prototype` keys.
 */
export const RESERVED_FILTER_PARAM_NAMES: ReadonlySet<string> = new Set([
  'abs',
  'append',
  'assert',
  'average',
  'base64decode',
  'base64encode',
  'boolean',
  'ceil',
  'clone',
  'contains',
  'count',
  'decodeUrl',
  'decodeUrlComponent',
  'distinct',
  'each',
  'encodeUrl',
  'encodeUrlComponent',
  'error',
  'eval',
  'exists',
  'filter',
  'floor',
  'formatBase',
  'formatInteger',
  'formatNumber',
  'fromMillis',
  'join',
  'keys',
  'length',
  'lookup',
  'lowercase',
  'map',
  'match',
  'max',
  'merge',
  'millis',
  'min',
  'not',
  'now',
  'number',
  'pad',
  'parseInteger',
  'power',
  'random',
  'reduce',
  'replace',
  'reverse',
  'round',
  'shuffle',
  'sift',
  'single',
  'sort',
  'split',
  'spread',
  'sqrt',
  'string',
  'substring',
  'substringAfter',
  'substringBefore',
  'sum',
  'toMillis',
  'trim',
  'type',
  'uppercase',
  'zip',
  'matchesIfSet',
  'constructor',
  '__proto__',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

export type FilterParams = Record<string, string[]>;

/** True when a filter expression starts with `SELECT` without a `WHERE` clause (so parameters cannot be evaluated). */
export function isSelectOnlyExpression(expression: string): boolean {
  const trimmed = expression.trim();
  return /^SELECT\b/i.test(trimmed) && !/^SELECT\s+[\s\S]+?\s+WHERE\s+[\s\S]+$/i.test(trimmed);
}

const FILTER_VIEW_PARAMETER_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: {
        nodeOf: { type: 'string', minLength: 1 },
        title: { type: 'string', minLength: 1 },
        description: { type: 'string', minLength: 1 },
      },
      required: ['nodeOf'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        valueOf: { type: 'string', minLength: 1 },
        type: { type: 'string', minLength: 1 },
        title: { type: 'string', minLength: 1 },
        description: { type: 'string', minLength: 1 },
      },
      required: ['valueOf'],
      additionalProperties: false,
    },
  ],
} as const;

const FILTER_VIEW_PROPERTIES = {
  expression: { type: 'string', minLength: 1 },
  parameters: {
    type: 'object',
    propertyNames: {
      pattern: '^[A-Za-z_][A-Za-z0-9_]*$',
      not: { enum: [...RESERVED_FILTER_PARAM_NAMES] },
    },
    additionalProperties: FILTER_VIEW_PARAMETER_SCHEMA,
  },
} as const;

/** Schema for a named filter view. */
export const FILTER_VIEW_SCHEMA = {
  type: 'object',
  properties: FILTER_VIEW_PROPERTIES,
  required: ['expression'],
  additionalProperties: false,
} as const;

/** Schema for a named filter view in `$metadata.views` (supports `override: true` across schema imports). */
const DECLARED_FILTER_VIEW_SCHEMA = {
  type: 'object',
  properties: {
    ...FILTER_VIEW_PROPERTIES,
    override: { type: 'boolean' },
  },
  required: ['expression'],
  additionalProperties: false,
} as const;

export const METADATA_SCHEMA = {
  type: 'object',
  properties: {
    // $ids of schemas whose metadata (and their imports' metadata) is merged into this schema's.
    imports: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
    },
    // Either declares this schema's hierarchy, or (root schema only) selects an imported one via $ref.
    hierarchy: {
      oneOf: [HIERARCHY_SCHEMA, REF_SCHEMA],
    },
    relationships: {
      type: 'array',
      items: RELATIONSHIP_SCHEMA,
    },
    aliases: {
      type: 'object',
      additionalProperties: ALIAS_SCHEMA,
    },
    rules: {
      type: 'array',
      items: DECLARED_RULE_SCHEMA,
    },
    views: {
      type: 'object',
      additionalProperties: DECLARED_FILTER_VIEW_SCHEMA,
    },
  },
  additionalProperties: false,
} as const;

/** The dialect meta-schema, published under `$id`. */
export function buildDialectMetaSchema(id: string) {
  return {
    $schema: JSON_SCHEMA_DIALECT,
    $id: id,
    title: 'structured-context schema dialect',
    description:
      'Extends JSON Schema 2020-12 with top-level $metadata for imports, hierarchy, relationships, aliases, rules and views.',
    type: 'object',
    allOf: [{ $ref: JSON_SCHEMA_DIALECT }],
    properties: {
      $metadata: METADATA_SCHEMA,
    },
  } as const;
}

export type MetadataContract = FromSchema<typeof METADATA_SCHEMA>;
export type MetadataContractHierarchy = FromSchema<typeof HIERARCHY_SCHEMA>;
export type MetadataContractHierarchyLevel = FromSchema<typeof HIERARCHY_LEVEL_SCHEMA>;
export type MetadataContractRelationship = FromSchema<typeof RELATIONSHIP_SCHEMA>;
export type SharedEdgeFields = FromSchema<typeof EDGE_SCHEMA>;
export type SharedEmbeddingFields = FromSchema<typeof EMBEDDING_SCHEMA>;
export type Rule = FromSchema<typeof RULE_SCHEMA>;
export type DeclaredRule = FromSchema<typeof DECLARED_RULE_SCHEMA>;
export type RuleSemantic = FromSchema<typeof SEMANTIC_SCHEMA>;
export type MetadataRef = FromSchema<typeof REF_SCHEMA>;
export type FilterViewParameterSpec = FromSchema<typeof FILTER_VIEW_PARAMETER_SCHEMA>;
export type FilterViewConfig = FromSchema<typeof FILTER_VIEW_SCHEMA>;
