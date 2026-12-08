import jsonata from 'jsonata';
import type { Rule } from '../schema/metadata-contract';
import type { NodeId, RuleSeverity, SpaceNode, ValidationIssue } from '../types';
import { ruleSeverity } from './rule-severity';

/** The rule issue for a violation of the rule at a node: the message carries the finding, evidence and guidance. */
export function ruleIssue(
  rule: Rule,
  severity: RuleSeverity,
  nodeId: NodeId | null,
  message: string,
  extra?: Pick<ValidationIssue & { kind: 'rule' }, 'evidence' | 'verdict' | 'guidance'>,
): ValidationIssue {
  const evidence = extra?.evidence ? ` (Evidence: ${extra.evidence})` : '';
  const guidance = extra?.guidance ? ` Guidance: ${extra.guidance}` : '';
  return {
    kind: 'rule',
    key: `rule:${rule.id}`,
    severity,
    message: `${message}${evidence}${guidance}`,
    ...(nodeId !== null && { nodeId }),
    ruleId: rule.id,
    category: rule.category,
    ...extra,
  };
}

const expressionCache = new Map<string, ReturnType<typeof jsonata>>();

/** Local-time bindings exposed to rule expressions as `$today_local`, `$now_local`, and `$tzOffset`. */
type RuleTimeBindings = {
  today_local: string;
  now_local: string;
  tzOffset: string;
};

/** Format a timestamp into local-time bindings for rule expressions. */
export function buildTimeBindings(now: Date = new Date()): RuleTimeBindings {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  const datePart = `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const offsetMinutes = -now.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMinutes);
  const offsetHours = pad(Math.floor(absOffset / 60));
  const offsetMins = pad(absOffset % 60);
  return {
    today_local: datePart,
    now_local: `${datePart}T${timePart}${sign}${offsetHours}:${offsetMins}`,
    tzOffset: `${sign}${offsetHours}${offsetMins}`,
  };
}

/** Evaluation context for JSONata expressions */
export interface EvalContext {
  /** All nodes in the space (flattened) */
  nodes: Record<string, unknown>[];
  /** Current node being evaluated (flattened) */
  $$: Record<string, unknown>;
  /** First resolved parent node (undefined if no parent) (flattened) — provided as a convenience */
  parent?: Record<string, unknown>;
  /** All resolved parent nodes (flattened) */
  parents?: Record<string, unknown>[];
  /** Local-time bindings passed to JSONata. */
  bindings?: RuleTimeBindings;
}

/**
 * Evaluate a JSONata expression against a context.
 * Returns the result of the expression (boolean for rule checks). Throws {@link ExpressionError} if it fails.
 *
 * @param expr - JSONata expression string
 * @param context - Evaluation context with $, $$, parent, $lookup
 * @returns Result of expression evaluation
 */
async function evaluateExpression(expr: string, context: EvalContext): Promise<boolean | string | number> {
  // Build a structured input object for JSONata
  // This allows expressions to access nodes, current, and parent as properties
  const input: Record<string, unknown> = {
    nodes: context.nodes,
    current: context.$$,
  };

  // Only add parent if it exists (not undefined)
  if (context.parent !== undefined) {
    input.parent = context.parent;
  }

  // Add parents array if present
  if (context.parents !== undefined) {
    input.parents = context.parents;
  }

  try {
    let expression = expressionCache.get(expr);
    if (!expression) {
      expression = jsonata(expr);
      expressionCache.set(expr, expression);
    }
    // Pass the structured input - expressions access nodes, current, parent from it
    const result = await expression.evaluate(input, context.bindings);
    return result as boolean | string | number;
  } catch (error) {
    throw new ExpressionError(expr, error);
  }
}

/** A JSONata expression could not be compiled or evaluated. */
class ExpressionError extends Error {
  constructor(
    readonly expression: string,
    cause: unknown,
  ) {
    // JSONata throws plain objects ({ code, message, position }), not Error instances.
    const reason = (cause as { message?: unknown } | null)?.message ?? cause;
    super(`Expression "${expression}" failed: ${String(reason)}`);
  }
}

/** Result of evaluating a rule's `expression` or `when`: a value, or the error that stopped it (never thrown). */
export type ExpressionOutcome = { value: boolean | string | number } | { error: string };

/** Like {@link evaluateExpression} but reports a failure as data, so callers can turn it into a violation. */
export async function tryEvaluateExpression(expr: string, context: EvalContext): Promise<ExpressionOutcome> {
  try {
    return { value: await evaluateExpression(expr, context) };
  } catch (error) {
    return { error: error instanceof ExpressionError ? error.message : String(error) };
  }
}

/**
 * Flatten a SpaceNode for JSONata evaluation.
 * Creates a new object with schemaData properties at the top level.
 *
 * @param node - The node to flatten
 * @returns Flattened node with properties directly accessible
 */
function flattenNode(node: SpaceNode, nodeIndex: Map<NodeId, SpaceNode>): Record<string, unknown> {
  const parentTitle = (r: SpaceNode['resolvedParents'][number]) => nodeIndex.get(r.id)?.title ?? r.id;
  return {
    ...node.schemaData,
    id: node.id,
    resolvedType: node.resolvedType,
    resolvedParentId: node.resolvedParents[0]?.id, // first parent or undefined, provided for convenience
    resolvedParentIds: node.resolvedParents.map((r) => r.id), // full array of parent ids
    resolvedParentTitle: node.resolvedParents[0] && parentTitle(node.resolvedParents[0]), // display title of the first parent
    resolvedParentTitles: node.resolvedParents.map(parentTitle), // display titles of all parents
    resolvedLinks: node.resolvedLinks,
  };
}

/**
 * Build an evaluation context for a given node.
 *
 * @param node - The node to build context for
 * @param allNodes - All nodes in the space
 * @param nodeIndex - Map of node ids to nodes for efficient lookup
 * @returns Evaluation context for the node
 */
export function buildEvalContext(
  node: SpaceNode,
  allNodes: SpaceNode[],
  nodeIndex: Map<NodeId, SpaceNode>,
  bindings?: RuleTimeBindings,
): EvalContext {
  // Flatten all nodes for JSONata access
  const flattenedNodes = allNodes.map((n) => flattenNode(n, nodeIndex));

  // Build all parent objects from resolvedParents array
  const flattenedParents: Record<string, unknown>[] = [];
  for (const { id: parentId } of node.resolvedParents) {
    const parentNode = nodeIndex.get(parentId);
    if (parentNode) {
      flattenedParents.push(flattenNode(parentNode, nodeIndex));
    }
  }

  return {
    nodes: flattenedNodes,
    $$: flattenNode(node, nodeIndex),
    parent: flattenedParents[0],
    parents: flattenedParents.length > 0 ? flattenedParents : undefined,
    bindings,
  };
}

/** The issue for a rule's `expression` or `when` that cannot be evaluated: an authoring error, so always `error`. */
export function expressionErrorIssue(rule: Rule, nodeId: NodeId | null, error: string): ValidationIssue {
  return ruleIssue(rule, 'error', nodeId, `${rule.description} (Rule error: ${error})`);
}

/** The outcome of a rule's `expression` on one node. */
export type ExpressionRuleResult =
  | { passed: true }
  /** `failed` is the expression returning something other than true; otherwise it could not be evaluated. */
  | { passed: false; issue: ValidationIssue; failed: boolean };

/**
 * Evaluate a rule's `expression` against a node (`nodeId` null and `node` any node, for a global rule). A failure
 * reports the rule's severity; a rule with a semantic part names the expression in the evidence, so the
 * issue is not mistaken for a verdict. An evaluation error reports `error` and is not a `failed` result.
 */
export async function evaluateRuleExpression(
  rule: Rule,
  node: SpaceNode,
  allNodes: SpaceNode[],
  nodeIndex: Map<NodeId, SpaceNode>,
  nodeId: NodeId | null = node.id,
  bindings?: RuleTimeBindings,
): Promise<ExpressionRuleResult> {
  const expression = rule.expression as string;
  const outcome = await tryEvaluateExpression(expression, buildEvalContext(node, allNodes, nodeIndex, bindings));
  if ('error' in outcome) {
    return { passed: false, failed: false, issue: expressionErrorIssue(rule, nodeId, outcome.error) };
  }
  if (outcome.value === true) return { passed: true };
  return {
    passed: false,
    failed: true,
    issue: ruleIssue(rule, ruleSeverity(rule), nodeId, rule.description, {
      ...(rule.semantic !== undefined && { evidence: `expression failed: ${expression}` }),
    }),
  };
}
