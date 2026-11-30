import { statSync } from 'node:fs';
import type { FromSchema } from 'json-schema-to-ts';
import { BUILTIN_PLUGIN_NAMES } from '../builtin-names';
import type { ParseOptions, ParseResult, PluginContext, StructuredContextPlugin } from '../util';
import { readSpaceDirectory, readSpaceOnAPage } from './read-space';
import { renderBullets } from './render-bullets';
import { renderMarkdownDirectory } from './render-directory';
import { templateSync } from './template-sync';

const TYPE_INFERENCE_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['folder-name', 'off'] },
    folderMap: { type: 'object', additionalProperties: { type: 'string' } },
  },
  additionalProperties: false,
} as const;
const EMBEDDED_HEADINGS_SPEC_SCHEMA = {
  type: 'object',
  properties: {
    type: { type: 'string', minLength: 1 },
    minDepth: { type: 'integer', minimum: 1, maximum: 6 },
    maxDepth: { type: 'integer', minimum: 1, maximum: 6 },
  },
  required: ['type'],
  additionalProperties: false,
} as const;
const EMBEDDED_PARSE_SPEC_SCHEMA = {
  type: 'object',
  properties: {
    headings: { oneOf: [{ const: false }, EMBEDDED_HEADINGS_SPEC_SCHEMA] },
    lists: { type: 'boolean' },
    tables: { type: 'boolean' },
    yamlBlocks: { type: 'boolean' },
  },
  additionalProperties: false,
} as const;
const EMBEDDED_CONFIG_SCHEMA = {
  type: 'object',
  additionalProperties: EMBEDDED_PARSE_SPEC_SCHEMA,
} as const;
export const MARKDOWN_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    templateDir: { type: 'string', format: 'path' }, // format is hint to config loader to resolve relative directories
    fieldMap: { type: 'object', additionalProperties: { type: 'string' } },
    templatePrefix: { type: 'string' },
    folderIndex: { type: 'array', items: { type: 'string' } },
    typeInference: TYPE_INFERENCE_CONFIG_SCHEMA,
    embedded: EMBEDDED_CONFIG_SCHEMA,
  },
  additionalProperties: false,
} as const;

export type MarkdownPluginConfig = FromSchema<typeof MARKDOWN_CONFIG_SCHEMA>;
export type TypeInferenceConfig = FromSchema<typeof TYPE_INFERENCE_CONFIG_SCHEMA>;
export type EmbeddedHeadingsSpec = FromSchema<typeof EMBEDDED_HEADINGS_SPEC_SCHEMA>;
export type EmbeddedParseSpec = FromSchema<typeof EMBEDDED_PARSE_SPEC_SCHEMA>;
export type EmbeddedConfig = FromSchema<typeof EMBEDDED_CONFIG_SCHEMA>;

export function getMarkdownConfig(plugins?: Record<string, Record<string, unknown>>): MarkdownPluginConfig {
  return (plugins?.[BUILTIN_PLUGIN_NAMES.markdown] ?? {}) as MarkdownPluginConfig;
}

async function parse(context: PluginContext, options?: ParseOptions): Promise<ParseResult | null> {
  if (statSync(context.space.path).isFile()) {
    if (!context.space.path.toLowerCase().endsWith('.md')) return null;
    return readSpaceOnAPage(context);
  }
  return await readSpaceDirectory(context, options?.files ? { files: options.files } : undefined);
}

export const markdownPlugin: StructuredContextPlugin = {
  name: BUILTIN_PLUGIN_NAMES.markdown,
  configSchema: MARKDOWN_CONFIG_SCHEMA,
  parse,
  templateSync,
  render: {
    formats: [
      { name: 'bullets', description: 'Indented bullet list' },
      { name: 'directory', description: 'Markdown space directory with one file per node' },
    ],
    render(context, graph, { format, data }) {
      if (format === 'bullets') return renderBullets(graph);
      if (format === 'directory') return renderMarkdownDirectory(context, graph, { format, data });
      throw new Error(`Unknown markdown render format: "${format}"`);
    },
  },
};
