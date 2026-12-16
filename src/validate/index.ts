import { isAbsolute, relative, resolve } from 'node:path';
import type { Config, SpaceConfig } from '../config';
import { SctxError } from '../errors';
import { applySpaceFilter } from '../filter/parameters';
import { withVerdictCache } from '../judge/cache';
import { createJudgeProvider } from '../judge/factory';
import type { JudgeSession } from '../judge/judge-node';
import type { VerdictCacheMode } from '../judge/types';
import { readSpace } from '../read/read-space';
import { evaluateRules, type FailedNodes, type RuleEvaluationResult } from '../rule/gating';
import { filterRules, parseRuleFilter, type RuleFilter } from '../rule/rule-filter';
import type { FilterParams } from '../schema/metadata-contract';
import { extractEntityInfo, resolveNodeType, typeValidatorFor } from '../schema/schema';
import { createSpaceContext } from '../space-context';
import { buildSpaceGraph, computeHierarchyDepths } from '../space-graph';
import type {
  FileNotInSpaceResult,
  FileValidationResult,
  NodeId,
  ParseIssue,
  ReadSpaceResult,
  SourceLocation,
  SpaceContext,
  SpaceNode,
  ValidateFileOutput,
  ValidationIssue,
} from '../types';
import { resolveChangedSpaceFiles } from './changed-files';
import { formatErrors, resolveIssueLocation } from './format-errors';
import { applyIssueSeverity, applyRuleSeverityOverrides } from './severity-overrides';
import { validateGraph } from './validate-graph';

// ============================================================================
// Types and options
// ============================================================================

export interface ValidationResult {
  /** Every issue the run found, of every severity. Only `error` issues fail validation. */
  issues: ValidationIssue[];
  /** Nodes that passed their type and schema checks. */
  validCount: number;
  /** Hierarchy nodes without a parent: informational, not issues. */
  orphans: Array<{ nodeId: NodeId; title: string }>;
  /** Semantic rule input that had content trimmed to fit the per-node input cap: the node count and the rule ids. */
  contextTrimmed: { nodeCount: number; ruleIds: string[] };
  /** Nodes excluded from validation entirely by a `depth` limit (breadth-first from hierarchy roots). */
  skippedByDepth: Array<{ nodeId: NodeId; title: string }>;
  /** The depth limit applied, if any (undefined means the full space was validated). */
  depthLimit?: number;
  /** Present during a cache-only semantic run: semantic rules that had no cached verdict. */
  uncachedSemantic?: Array<{ nodeId: NodeId; ruleId: string }>;
}

interface CommonValidateOptions {
  /** Reuse a previously read space result (for example, after `refreshReadResult`). */
  readResult?: ReadSpaceResult;
  /** Evaluate rules on gated nodes anyway (gates are still reported). */
  includeGated?: boolean;
  /** Evaluate only rules matching these `dimension=values` filters (category, severity, type, id). */
  ruleFilter?: string[];
  /**
   * Evaluate `semantic` rules with the model provider named here, or with the configured one for `true`.
   * Without it, a rule runs only its `expression`, and a semantic-only rule is skipped.
   */
  semantic?: boolean | string;
  /** How semantic validation uses the on-disk verdict cache (default `'use'`). */
  cacheMode?: VerdictCacheMode;
  /** Override the verdict cache root directory (defaults to `$XDG_CACHE_HOME/structured-context/`). */
  cacheDir?: string;
}

export interface ValidateSpaceOptions extends CommonValidateOptions {
  /** Limit validation to hierarchy nodes within N breadth-first levels from the top. */
  depth?: number;
  /** Named filter view (from space config or schema `$metadata.views`) or inline filter expression to scope validation. */
  filter?: string;
  /** Parameter values for a named filter view's declared parameters. */
  filterParams?: FilterParams;
  /** Validate only nodes whose source files changed since this git ref (including untracked files). */
  changedSince?: string;
}

export interface ValidateFileOptions extends CommonValidateOptions {
  configDir?: string;
}

/** What a validation run evaluates with: the options after the filter is parsed and the judge session is built. */
export interface ValidationOptions extends Pick<CommonValidateOptions, 'includeGated' | 'readResult' | 'cacheMode'> {
  ruleFilter?: RuleFilter;
  /** Judges `semantic` rules. Absent: a rule runs only its `expression`, and a semantic-only rule is skipped. */
  judge?: JudgeSession;
  /** When set, scope rule evaluation and reported results to these node ids while keeping full-space graph context. */
  targets?: ReadonlySet<string>;
}

// ============================================================================
// Public entry points
// ============================================================================

/**
 * Run full validation on a space and return a structured result.
 * Does not output to console or call process.exit.
 */
export async function validateSpace(
  context: SpaceContext,
  options: ValidateSpaceOptions = {},
): Promise<ValidationResult> {
  const metadata = context.schema.metadata;

  if (!options.filter && options.filterParams && Object.keys(options.filterParams).length > 0) {
    throw new SctxError('E_INVALID_OPTIONS', 'Filter parameters require a named filter view.');
  }
  const changedFiles =
    options.changedSince !== undefined ? resolveChangedSpaceFiles(context.space, options.changedSince) : undefined;

  const runOptions = toValidationOptions(context, options);
  const readResult = options.readResult ?? (await readSpace(context));
  let nodes = readResult.nodes;

  let targets: Set<string> | undefined;
  if (options.filter !== undefined) {
    const graphForFilter = buildSpaceGraph(nodes, metadata.hierarchy);
    const filtered = await applySpaceFilter(context, graphForFilter, options.filter, options.filterParams);
    targets = new Set<string>(filtered.nodes.keys());
  }
  if (changedFiles !== undefined) {
    const changedNodeIds = new Set<string>();
    for (const node of nodes) {
      if (node.source && changedFiles.has(node.source.file)) changedNodeIds.add(node.id);
    }
    targets = targets ? new Set([...targets].filter((id) => changedNodeIds.has(id))) : changedNodeIds;
  }

  // Depth limiting: evaluate only hierarchy nodes within N breadth-first levels from the
  // top. Non-hierarchy nodes are unaffected — depth scoping only applies to the hierarchy DAG.
  const skippedByDepth: ValidationResult['skippedByDepth'] = [];
  if (options.depth !== undefined && metadata.hierarchy) {
    const fullGraph = buildSpaceGraph(nodes, metadata.hierarchy);
    const depths = computeHierarchyDepths(fullGraph);
    const included: SpaceNode[] = [];
    for (const node of nodes) {
      const nodeDepth = depths.get(node.id);
      if (nodeDepth !== undefined && nodeDepth > options.depth) {
        if (targets === undefined || targets.has(node.id)) {
          skippedByDepth.push({ nodeId: node.id, title: node.title });
        }
      } else {
        included.push(node);
      }
    }
    nodes = included;
  }

  const result = await validateNodes(context, nodes, readResult, targets ? { ...runOptions, targets } : runOptions);
  const overrides = context.space.validation?.severity;
  const scopedParseIssues =
    targets === undefined
      ? readResult.parseIssues
      : changedFiles !== undefined && options.filter === undefined
        ? readResult.parseIssues.filter((issue) => changedFiles.has(issue.source.file))
        : [];
  // Parse issues enter after node validation, but share the same run-wide dedupe contract.
  const allIssues = new IssueCollector();
  allIssues.addAll(parseIssuesOf(scopedParseIssues, overrides));
  allIssues.addAll(result.issues);
  result.issues = allIssues.issues;
  result.skippedByDepth = skippedByDepth;
  result.depthLimit = options.depth;
  return result;
}

/**
 * Validate a single file within its space. Accepts either a `Config` (resolving which space owns
 * the file) or a `SpaceContext` the caller already holds.
 *
 * Checks the full space (required for graph correctness), judging only the target file and its
 * gating ancestors, then selects the file's issues from the result.
 * Returns `{ inSpace: false }` when the file does not belong to the space.
 */
export async function validateFile(
  filePath: string,
  target: Config | SpaceContext,
  options: ValidateFileOptions = {},
): Promise<ValidateFileOutput> {
  if (isSpaceContext(target)) {
    const label = labelInSpace(filePath, target.space);
    if (label === null) return fileNotInSpace(filePath);
    return validateResolvedFile(filePath, label, target, options);
  }

  const resolved = resolveFileSpace(filePath, target);
  if (!resolved) return fileNotInSpace(filePath);

  const context = createSpaceContext(resolved.space.name, target, { configDir: options.configDir });
  return validateResolvedFile(filePath, resolved.label, context, options);
}

// ============================================================================
// Core pipeline
// ============================================================================

/** Throws `SctxError` when `semantic` or `cacheMode` options are invalid or the provider cannot be built. */
function toValidationOptions(context: SpaceContext, options: CommonValidateOptions): ValidationOptions {
  const cacheMode = options.cacheMode ?? 'use';
  if (cacheMode === 'only' && !options.semantic) {
    throw new SctxError('E_INVALID_OPTIONS', 'Cache-only mode requires semantic validation to be enabled.');
  }
  const raw = createJudgeProvider(context.config, context.space, options.semantic, {
    requireKey: cacheMode !== 'only',
  });
  const provider = raw && withVerdictCache(raw, context, { cacheDir: options.cacheDir, mode: cacheMode });
  return {
    includeGated: options.includeGated,
    readResult: options.readResult,
    ruleFilter: options.ruleFilter && parseRuleFilter(options.ruleFilter),
    cacheMode,
    ...(provider && { judge: { provider } }),
  };
}

/**
 * The one validation pipeline: type and schema checks, duplicate titles, reference and hierarchy
 * checks, cascade-gated rules, and unresolved content links. Returns every entry (or only `options.targets`
 * when scoped); `validateSpace` and `validateFile` are views over it, so a subset's results match its
 * entries in a full run.
 */
export async function validateNodes(
  context: SpaceContext,
  nodes: SpaceNode[],
  read: Pick<ReadSpaceResult, 'unresolvedRefs' | 'unresolvedContentLinks' | 'fieldSources'>,
  options: ValidationOptions = {},
): Promise<ValidationResult> {
  const { unresolvedRefs, fieldSources } = read;
  const { schema, schemaRefRegistry, schemaValidator } = context;
  const metadata = schema.metadata;
  const targets = options.targets;

  // Pre-extract valid types for early type validation
  const validTypes = Array.isArray(schema.oneOf) ? extractEntityInfo(schema, schemaRefRegistry).map((e) => e.type) : [];
  const overrides = context.space.validation?.severity;

  const collected = new IssueCollector(overrides);
  let validCount = 0;

  for (const node of nodes) {
    // Check the type first: an unknown type reports one error instead of one per oneOf branch.
    const nodeType = (node.schemaData as Record<string, unknown>).type as string | undefined;
    const canonicalType = nodeType !== undefined ? resolveNodeType(nodeType, metadata.typeAliases) : undefined;
    const at = node.source ? { source: node.source } : {};
    if (canonicalType !== undefined && validTypes.length > 0 && !validTypes.includes(canonicalType)) {
      const sortedTypes = [...validTypes].sort();
      const location = resolveIssueLocation(fieldSources?.[node.id], '/type');
      collected.add({
        kind: 'schema',
        key: `schema:type:${sortedTypes.join(',')}`,
        severity: 'error',
        message: `Invalid type "${nodeType}". Valid types are: ${sortedTypes.join(', ')}`,
        nodeId: node.id,
        ...at,
        ...(location ? { location } : {}),
      });
      continue;
    }

    // A valid type is checked against its own branch only, so errors come from that type alone.
    const validate =
      (canonicalType !== undefined && typeValidatorFor(schemaValidator, canonicalType)) || schemaValidator;
    const dataToValidate =
      canonicalType !== undefined && canonicalType !== nodeType
        ? { ...(node.schemaData as Record<string, unknown>), type: canonicalType }
        : node.schemaData;
    if (validate(dataToValidate)) {
      if (!targets || targets.has(node.id)) validCount++;
    } else {
      for (const { message, dedupeKey, field } of formatErrors(
        validate.errors || [],
        schema,
        schemaRefRegistry,
        dataToValidate as Record<string, unknown>,
      )) {
        const location = resolveIssueLocation(fieldSources?.[node.id], field);
        collected.add({
          kind: 'schema',
          key: `schema:${dedupeKey}`,
          severity: 'error',
          message,
          nodeId: node.id,
          ...at,
          ...(location ? { location } : {}),
        });
      }
    }
  }

  collected.addAll(findDuplicateIds(nodes));

  // Validate all hierarchy constraints (field references and structure)
  const hierarchyIssues = validateGraph(nodes, metadata, unresolvedRefs, fieldSources);
  collected.addAll(hierarchyIssues);

  // Calculate orphans across every hierarchy (informational, not a validation error)
  const orphans: SpaceNode[] = [];
  for (const hierarchy of metadata.hierarchies ?? []) {
    orphans.push(...buildSpaceGraph(nodes, hierarchy).orphans);
  }

  // Load and execute rules validation if schema defines rules (with cascade gating, see docs/rules.md).
  let contextTrimmed: ValidationResult['contextTrimmed'] = { nodeCount: 0, ruleIds: [] };
  let uncachedSemantic: Array<{ nodeId: NodeId; ruleId: string }> | undefined =
    options.cacheMode === 'only' ? [] : undefined;
  if (metadata.rules) {
    const failedNodes: FailedNodes = new Map();
    for (const issue of collected.ofKind('schema')) {
      if (issue.severity === 'error') failedNodes.set(issue.nodeId, 'schema');
    }
    for (const issue of collected.ofKind('hierarchy')) {
      if (issue.severity === 'error' && !failedNodes.has(issue.nodeId)) failedNodes.set(issue.nodeId, 'hierarchy');
    }
    const evaluation = await evaluateSpaceRules(nodes, context, failedNodes, options, overrides?.rules);
    collected.addAll(evaluation.issues);
    if (evaluation.trimReport) contextTrimmed = summariseTrim(evaluation.trimReport);
    if (evaluation.uncachedSemantic.length > 0) uncachedSemantic = evaluation.uncachedSemantic;
  }

  const ids = new Set(nodes.map((node) => node.id));
  const unresolvedContentLinks = read.unresolvedContentLinks.filter((link) => ids.has(link.nodeId));
  for (const { nodeId, target } of unresolvedContentLinks) {
    // Info: a target outside the space is often valid elsewhere
    collected.add({
      kind: 'content-link',
      key: `content-link:${target}`,
      severity: 'info',
      message: `Unresolved content link: ${target}`,
      nodeId,
      target,
    });
  }

  const scopedIssues = targets
    ? collected.issues.filter((issue) => issue.nodeId !== undefined && targets.has(issue.nodeId))
    : collected.issues;
  const scopedOrphans = targets ? orphans.filter((node) => targets.has(node.id)) : orphans;
  const scopedUncached =
    targets && uncachedSemantic ? uncachedSemantic.filter((entry) => targets.has(entry.nodeId)) : uncachedSemantic;

  return {
    issues: scopedIssues,
    validCount,
    orphans: scopedOrphans.map((node) => ({ nodeId: node.id, title: node.title })),
    contextTrimmed,
    skippedByDepth: [],
    uncachedSemantic: scopedUncached,
  };
}

/**
 * Evaluate a space's rules, with cascade gating when the schema has a main hierarchy: a failed node or a
 * gating violation suppresses rule evaluation for the node's subtree.
 * Semantic rules run only when a `judge` is supplied.
 */
async function evaluateSpaceRules(
  nodes: SpaceNode[],
  schemaContext: Pick<SpaceContext, 'schema' | 'schemaRefRegistry'>,
  failedNodes: FailedNodes,
  options: ValidationOptions = {},
  ruleOverrides?: Parameters<typeof applyRuleSeverityOverrides>[1],
): Promise<RuleEvaluationResult> {
  const { metadata } = schemaContext.schema;
  if (!metadata.rules) return { issues: [], uncachedSemantic: [] };
  const { rules: adjusted, ignoredExpressionRuleIds } = applyRuleSeverityOverrides(metadata.rules, ruleOverrides);
  const rules = filterRules(adjusted, options.ruleFilter);
  const graph = buildSpaceGraph(nodes, metadata.hierarchy);
  const result = await evaluateRules(nodes, rules, graph, failedNodes, {
    ...options,
    judge: options.judge && { ...options.judge, schemaContext },
  });
  if (ignoredExpressionRuleIds.size === 0) return result;
  return {
    ...result,
    issues: result.issues.filter(
      (issue) => !(issue.kind === 'rule' && issue.verdict === undefined && ignoredExpressionRuleIds.has(issue.ruleId)),
    ),
  };
}

// ============================================================================
// Helpers
// ============================================================================

function isSpaceContext(target: Config | SpaceContext): target is SpaceContext {
  return 'space' in target && 'schema' in target;
}

/** Space-relative label for a local filesystem file inside `space`, or null when outside it. */
function labelInSpace(filePath: string, space: SpaceConfig): string | null {
  if (/^https?:\/\//i.test(space.path)) return null;
  const absFile = isAbsolute(filePath) ? filePath : resolve(process.cwd(), filePath);
  const absSpace = isAbsolute(space.path) ? space.path : resolve(process.cwd(), space.path);
  const rel = relative(absSpace, absFile);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    return rel.replace(/\\/g, '/');
  }
  return null;
}

/** Find which local filesystem space contains a file. */
export function resolveFileSpace(filePath: string, config: Config): { space: SpaceConfig; label: string } | null {
  for (const space of config.spaces) {
    const label = labelInSpace(filePath, space);
    if (label !== null) return { space, label };
  }
  return null;
}

/** The result for a file that belongs to no configured space. */
export function fileNotInSpace(filePath: string): FileNotInSpaceResult {
  return {
    file: filePath,
    inSpace: false,
    message: 'File does not belong to any configured space.',
  };
}

/**
 * Validate a file in an already-resolved space. Checks the whole space (required for graph
 * correctness), judging only the file, then selects the file's issues from the result.
 */
export function validateResolvedFile(
  filePath: string,
  label: string,
  context: SpaceContext,
  options: Omit<ValidateFileOptions, 'configDir'> = {},
): Promise<FileValidationResult> {
  return validateResolvedFileWith(filePath, label, context, toValidationOptions(context, options));
}

/** `validateResolvedFile` with the options already resolved, so a caller can supply its own judge. */
export async function validateResolvedFileWith(
  filePath: string,
  label: string,
  context: SpaceContext,
  validationOptions: ValidationOptions,
): Promise<FileValidationResult> {
  const readResult = validationOptions.readResult ?? (await readSpace(context));
  const fileNodeIds = new Set<string>([label]);
  for (const node of readResult.nodes) {
    if (node.source?.file === label) fileNodeIds.add(node.id);
  }
  const result = await validateNodes(context, readResult.nodes, readResult, {
    ...validationOptions,
    targets: fileNodeIds,
  });
  const overrides = context.space.validation?.severity;
  const issues = [
    ...parseIssuesOf(readResult.parseIssues, overrides).filter((issue) => issue.source?.file === label),
    ...result.issues,
  ];
  const errorCount = issues.filter((issue) => issue.severity === 'error').length;

  return {
    file: isAbsolute(filePath) ? filePath : resolve(process.cwd(), filePath),
    label,
    space: context.space.name,
    issues,
    errorCount,
    warningCount: issues.length - errorCount,
    uncachedSemantic: result.uncachedSemantic,
    inSpace: true,
  };
}

/** `file`, `file:line` or `file:line:column`, for messages. */
export function formatSource({ file, line, column }: SourceLocation): string {
  return line === undefined ? file : `${file}:${line}${column === undefined ? '' : `:${column}`}`;
}

const summariseTrim = (
  report: NonNullable<RuleEvaluationResult['trimReport']>,
): ValidationResult['contextTrimmed'] => ({
  nodeCount: report.nodes.size,
  ruleIds: [...report.ruleIds].sort(),
});

/** The nodes an issue is about, deduped by its scope: a finding repeated on its node (or file) is kept once. */
class IssueCollector {
  private readonly seen = new Set<string>();
  readonly issues: ValidationIssue[] = [];
  constructor(private readonly overrides?: NonNullable<SpaceConfig['validation']>['severity']) {}
  add(issue: ValidationIssue): void {
    const adjusted = applyIssueSeverity(issue, this.overrides);
    if (!adjusted) return;
    const scope = adjusted.nodeId ?? (adjusted.kind === 'parse' ? adjusted.source.file : '');
    const dedupe = `${scope}\0${adjusted.key}`;
    if (this.seen.has(dedupe)) return;
    this.seen.add(dedupe);
    this.issues.push(adjusted);
  }
  addAll(issues: Iterable<ValidationIssue>): void {
    for (const issue of issues) this.add(issue);
  }
  /** The issues of one kind, narrowed to that kind's fields. */
  ofKind<K extends ValidationIssue['kind']>(kind: K) {
    return this.issues.filter((issue): issue is Extract<ValidationIssue, { kind: K }> => issue.kind === kind);
  }
}

/** The nodes that share an id, with where each is defined. A plugin should keep ids unique, so this guards that contract.
 * Display titles may repeat. */
export function findDuplicateIds(nodes: SpaceNode[]): Extract<ValidationIssue, { kind: 'duplicate' }>[] {
  const idToNodes = new Map<NodeId, SpaceNode[]>();
  for (const node of nodes) {
    if (!idToNodes.has(node.id)) idToNodes.set(node.id, []);
    idToNodes.get(node.id)!.push(node);
  }
  const issues: Extract<ValidationIssue, { kind: 'duplicate' }>[] = [];
  for (const [id, sameId] of idToNodes) {
    if (sameId.length < 2) continue;
    const sources = sameId.flatMap((n) => (n.source ? [n.source] : []));
    issues.push({
      kind: 'duplicate',
      key: `duplicate:${id}`,
      severity: 'error',
      message: `Duplicate id "${id}" is used by ${sameId.length} nodes${sources.length > 0 ? `: ${sources.map(formatSource).join(', ')}` : ''}`,
      nodeId: id,
      sources,
    });
  }
  return issues;
}

/** The issues for the files a plugin excluded or could not parse. */
function parseIssuesOf(
  parseIssues: ParseIssue[],
  overrides?: NonNullable<SpaceConfig['validation']>['severity'],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const { message, source, severity, type } of parseIssues) {
    const issue = applyIssueSeverity(
      {
        kind: 'parse' as const,
        key: `parse:${type}`,
        severity,
        message: message ?? (type === 'no-type' ? 'No type field' : `Excluded during parsing (${type})`),
        source,
        type,
      },
      overrides,
    );
    if (issue) issues.push(issue);
  }
  return issues;
}
