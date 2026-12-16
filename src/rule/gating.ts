import type { JudgeSession } from '../judge/judge-node';
import type { TrimReport } from '../judge/trim';
import type { Rule } from '../schema/metadata-contract';
import type { SpaceGraph } from '../space-graph';
import type { NodeId, RuleSeverity, SpaceNode, ValidationIssue, ValidationIssueKind } from '../types';
import { createRuleEvaluator } from './rule-evaluator';
import { ruleSeverities, ruleSeverity } from './rule-severity';

/** The gate policy: whether a rule violation can stop evaluation below its node. */
export type GatePolicy = {
  ruleGatesDescendants(rule: Rule, severity?: RuleSeverity): boolean;
  ruleMayGate(rule: Rule): boolean;
};

/** Whether a violation of this rule gates its subtree: explicit `gatesDescendants`, else only `error`. */
export function ruleGatesDescendants(rule: Rule, severity: RuleSeverity = ruleSeverity(rule)): boolean {
  return rule.gatesDescendants ?? severity === 'error';
}

/** Whether any violation this rule can report is a gating violation. */
function ruleMayGate(rule: Rule): boolean {
  return rule.gatesDescendants ?? ruleSeverities(rule).includes('error');
}

const gatePolicy: GatePolicy = { ruleGatesDescendants, ruleMayGate };

/**
 * Nodes that failed a check before rule evaluation, by issue kind: a node whose schema check or hierarchy
 * structure failed. Gating treats such a node as a gate: its own rules and its subtree's are suppressed.
 */
export type FailedNodes = Map<NodeId, ValidationIssueKind>;

/** The result of evaluating a space's rules: its issues, and the judge inputs trimmed to fit the per-node input cap. */
export type RuleEvaluationResult = {
  issues: ValidationIssue[];
  /** Present when semantic rules ran: the inputs trimmed to fit the per-node input cap. */
  trimReport?: TrimReport;
  /** Semantic checks that had no cached verdict during a cache-only run. */
  uncachedSemantic: Array<{ nodeId: NodeId; ruleId: string }>;
};

export interface RuleEvaluationOptions {
  /** Evaluates `semantic` rules. Without it, a rule runs only its `expression`, and a semantic-only rule is skipped. */
  judge?: JudgeSession;
  /** Evaluate rules on gated nodes anyway. Gated nodes are still reported with `gated` issues. */
  includeGated?: boolean;
  /** Evaluate rules only for these target nodes (and gating rules on their hierarchy ancestors), skipping global rules. */
  targets?: ReadonlySet<string>;
  /** Internal clock override for deterministic tests only. */
  nowOverride?: Date;
}

/**
 * Evaluate a space's rules with cascade gating (see docs/rules.md#cascade-gating). Gating decides which node sets
 * are evaluated, in what order, and which nodes are gated; the rule evaluator evaluates each set.
 *
 * Global rules run once. Non-hierarchy nodes are one set and are never gated. Hierarchy nodes are evaluated in
 * topological waves from roots and orphans so every parent is evaluated before its children. A failed node
 * (`failedNodes`) or a node with a gating violation becomes a gate, and every node below it is gated by it,
 * reported as a `gated` issue. In a multi-parent DAG, a shared child is gated if any parent gates it, picking the
 * lexicographically smallest gating `nodeId` deterministically. A failed node is gated by its own gate too; a node
 * that becomes a gate through its own gating violation is not.
 *
 * Without a hierarchy, every node in `graph` is a non-hierarchy node, so nothing is gated.
 */
export async function evaluateRules(
  nodes: SpaceNode[],
  rules: Rule[],
  graph: SpaceGraph,
  failedNodes: FailedNodes = new Map(),
  options: RuleEvaluationOptions = {},
): Promise<RuleEvaluationResult> {
  const evaluator = createRuleEvaluator(
    nodes,
    rules,
    graph,
    options.judge,
    gatePolicy,
    options.nowOverride,
    options.targets,
  );
  const issues = options.targets !== undefined ? [] : await evaluator.evaluateGlobalRules();
  const nonHierarchyNodes =
    options.targets !== undefined
      ? graph.nonHierarchy.filter((node) => options.targets!.has(node.id))
      : graph.nonHierarchy;
  const nonHierarchy = await evaluator.evaluateNodeSet(nonHierarchyNodes);
  issues.push(...nonHierarchy.issues);
  let trimReport = nonHierarchy.trimReport;
  const uncachedSemantic = [...nonHierarchy.uncachedSemantic];

  const failureOf = new Map<NodeId, ValidationIssueKind>();
  for (const [id, kind] of failedNodes) {
    // A node with both failures reports schema.
    if (kind === 'schema' || !failureOf.has(id)) failureOf.set(id, kind);
  }

  // Each gate, keyed by the node that started it: the issue kind that made it a gate, and the nodes it gated.
  type Gate = { nodeId: NodeId; kind: ValidationIssueKind; ruleId?: string; gatedNodeIds: NodeId[] };
  const gates = new Map<NodeId, Gate>();
  const inheritedGates = new Map<NodeId, Gate[]>();

  // Deduplicated hierarchy adjacency and in-degrees for topological waves so every parent
  // is evaluated before its children in multi-parent DAGs.
  const childrenOf = new Map<NodeId, SpaceNode[]>();
  const inDegree = new Map<NodeId, number>();
  for (const id of graph.hierarchyIds) {
    inDegree.set(id, 0);
  }
  for (const id of graph.hierarchyIds) {
    const seenChild = new Set<NodeId>();
    const uniqueChildren: SpaceNode[] = [];
    for (const child of graph.hierarchyChildren.get(id) ?? []) {
      if (!graph.hierarchyIds.has(child.id) || seenChild.has(child.id)) continue;
      seenChild.add(child.id);
      uniqueChildren.push(child);
      inDegree.set(child.id, (inDegree.get(child.id) ?? 0) + 1);
    }
    childrenOf.set(id, uniqueChildren);
  }

  const visited = new Set<NodeId>();
  const reached = new Set<NodeId>();
  let wave: SpaceNode[] = [...graph.hierarchyRoots, ...graph.orphans];
  while (wave.length > 0) {
    const current = wave.filter((node) => !visited.has(node.id) && visited.add(node.id));
    if (current.length === 0) break;

    const currentEntries = current.map((node) => ({
      node,
      gate: pickGate(inheritedGates.get(node.id)),
    }));
    const isGated = (node: SpaceNode, gate: Gate | undefined) => gate !== undefined || failureOf.has(node.id);
    const {
      issues: found,
      gatingRules,
      trimReport: levelTrim,
      uncachedSemantic: levelUncached,
    } = await evaluator.evaluateNodeSet(
      currentEntries.filter(({ node, gate }) => options.includeGated || !isGated(node, gate)).map((e) => e.node),
    );
    issues.push(...found);
    uncachedSemantic.push(...levelUncached);
    if (levelTrim) {
      trimReport ??= { nodes: new Set(), ruleIds: new Set() };
      for (const nodeId of levelTrim.nodes) trimReport.nodes.add(nodeId);
      for (const ruleId of levelTrim.ruleIds) trimReport.ruleIds.add(ruleId);
    }

    const nextWave: SpaceNode[] = [];
    for (const { node, gate: inherited } of currentEntries) {
      let gate = inherited;
      let failed = false;
      if (!gate) {
        const failure = failureOf.get(node.id);
        const gatingRule = gatingRules.get(node.id);
        if (failure) {
          gate = { nodeId: node.id, kind: failure, gatedNodeIds: [] };
        } else if (gatingRule !== undefined) {
          gate = { nodeId: node.id, kind: 'rule', ruleId: gatingRule, gatedNodeIds: [] };
        }
        if (gate) gates.set(node.id, gate);
        failed = failure !== undefined;
      }
      if (inherited || failed) gate!.gatedNodeIds.push(node.id);
      for (const child of childrenOf.get(node.id) ?? []) {
        reached.add(child.id);
        if (gate) {
          const list = inheritedGates.get(child.id);
          if (list) list.push(gate);
          else inheritedGates.set(child.id, [gate]);
        }
        const remaining = (inDegree.get(child.id) ?? 0) - 1;
        inDegree.set(child.id, remaining);
        if (remaining === 0 && !visited.has(child.id)) {
          nextWave.push(child);
        }
      }
    }

    if (nextWave.length === 0 && visited.size < graph.hierarchyIds.size) {
      // Break any reachable cycle deterministically so unvisited nodes are still processed.
      const unvisitedReached = [...reached].filter((id) => !visited.has(id)).sort();
      const fallbackIds =
        unvisitedReached.length > 0
          ? unvisitedReached
          : [...graph.hierarchyIds].filter((id) => !visited.has(id)).sort();
      const nextNode = fallbackIds.length > 0 ? graph.nodes.get(fallbackIds[0]!) : undefined;
      if (nextNode) nextWave.push(nextNode);
    }
    wave = nextWave;
  }

  const gateIssues: ValidationIssue[] = [];
  for (const gate of gates.values()) {
    for (const nodeId of gate.gatedNodeIds) gateIssues.push(gatedIssue(nodeId, gate, options.includeGated === true));
  }
  return { issues: issues.concat(gateIssues), trimReport, uncachedSemantic };
}

/** Pick a deterministic gate when multiple parents gate a shared child (smallest `nodeId`). */
function pickGate<T extends { nodeId: NodeId }>(candidates: T[] | undefined): T | undefined {
  if (!candidates || candidates.length === 0) return undefined;
  let chosen = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (candidate.nodeId < chosen.nodeId) chosen = candidate;
  }
  return chosen;
}

/** The `gated` issue naming the gate and the issue kind that made it, worded by whether the node's rules ran anyway. */
function gatedIssue(
  nodeId: NodeId,
  gate: { nodeId: NodeId; kind: ValidationIssueKind; ruleId?: string },
  evaluatedAnyway: boolean,
): ValidationIssue {
  const cause = gate.kind === 'rule' ? `rule "${gate.ruleId}"` : `${gate.kind} failure`;
  return {
    kind: 'gated',
    key: `gated:${gate.nodeId}`,
    severity: 'info',
    nodeId,
    gatedBy: gate.nodeId,
    message: `Rule checks ${evaluatedAnyway ? 'evaluated anyway' : 'not evaluated'}: gated by ${cause} on ${gate.nodeId}`,
  };
}
