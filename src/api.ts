// Public entry point: do not add exports without the maintainer's agreement (AGENTS.md, "Public API surface").
/**
 * Public API for structured-context.
 *
 * Import from this module to use structured-context as a library:
 *
 *   import { loadConfig, loadSpaceGraph, validateSpace, validateFile } from 'structured-context/api';
 *   import type { StructuredContextPlugin, PluginContext, ParseResult } from 'structured-context/api';
 *
 * Common patterns:
 *
 *   const config = loadConfig();
 *   const graph = await loadSpaceGraph('my-space', config, { filter: 'my-view' });
 *
 *   // Read once, then assemble a graph and validate from the same read and context:
 *   const ctx = createSpaceContext('my-space', config);
 *   const readResult = await readSpace(ctx);
 *   const graph = await assembleSpaceGraph(ctx, { readResult });
 *   const validation = await validateSpace(ctx, { readResult });
 */

export type { AnySchemaObject, SchemaObject, ValidateFunction } from 'ajv';
export { applyFilter, resolveFilterViewParameters, type SpaceGraph, type SpaceNode, spaceGraphFrom } from './browser';
export type { Config, SpaceConfig } from './config';
export { loadConfig, resolveConfigPath, resolveSchema, resolveSchemaPath, setConfigPath } from './config';
export { resourceDir } from './config/layout';
export { addSpace } from './config/write';
export { LOCAL_CONFIG_FILE, PLUGIN_PREFIX } from './constants';
export { SctxError, type SctxErrorCode } from './errors';
export { assembleSpaceGraph, loadSpaceGraph } from './load-space-graph';
export type {
  ParseHook,
  ParseResult,
  PluginContext,
  RenderFileOutput,
  RenderFormat,
  RenderHook,
  RenderMultiFileOutput,
  RenderOptions,
  RenderResult,
  StructuredContextPlugin,
  TemplateSyncHook,
  TemplateSyncOptions,
} from './plugins/util';
export {
  isRenderMultiFileOutput,
  resolvePluginDir,
  resolvePluginSchemasDir,
  resolveSpacePluginSchemas,
} from './plugins/util';
export { readSpace, refreshReadResult } from './read/read-space';
export {
  buildTargetIndex,
  formatWikilink,
  type ParsedWikilink,
  parseWikilink,
  wikilinkToTarget,
} from './read/wikilink-utils';
export { generateSchemaTypes } from './schema/generate-types';
export { listSchemas } from './schema/list-schemas';
export type { SharedEmbeddingFields } from './schema/metadata-contract';
export { bundledSchemasDir, loadSchema, type PluginSchemaSource, setBundledSchemasDir } from './schema/schema';
export { createSpaceContext } from './space-context';
export { buildSpaceGraph } from './space-graph';
export { exportSpaceGraph } from './space-graph-data';
export type {
  BaseNode,
  ContentLink,
  EdgeDefinition,
  FileNotInSpaceResult,
  FileValidationResult,
  Hierarchy,
  HierarchyLevel,
  ParseIssue,
  ReadSpaceResult,
  Relationship,
  ResolvedContentLink,
  RuleCategory,
  RuleSeverity,
  SchemaMetadata,
  SchemaWithMetadata,
  SourceLocation,
  SpaceContext,
  UnresolvedRef,
  ValidateFileOutput,
  ValidationIssue,
  ValidationIssueKind,
} from './types';
export { VALIDATION_ISSUE_KINDS } from './types';
export type { ValidationResult } from './validate';
export { validateFile, validateSpace } from './validate';
