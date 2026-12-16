import { type JudgeSession, judgeNodes, type NodeJudgement } from '../judge/judge-node';
import type { TrimReport } from '../judge/trim';
import type { Rule } from '../schema/metadata-contract';
import type { SpaceGraph } from '../space-graph';
import type { NodeId, SpaceNode, ValidationIssue } from '../types';
import {
  buildEvalContext,
  buildTimeBindings,
  evaluateRuleExpression,
  expressionErrorIssue,
  ruleIssue,
  tryEvaluateExpression,
} from './expression';
import type { GatePolicy } from './gating';
import { ruleSeverities, ruleSeverity } from './rule-severity';

/** The outcome of evaluating a node set: its issues, and each node's first rule with a gating violation. */
export type NodeSetEvaluation = {
  issues: ValidationIssue[];
  /** The node's first gating violation was from this rule. Gating turns these nodes into gates. */
  gatingRules: Map<NodeId, string>;
  /** Present when the set sent semantic parts to the judge: the inputs trimmed to fit the per-node input cap. */
  trimReport?: TrimReport;
  /** Semantic checks that had no cached verdict during a cache-only run. */
  uncachedSemantic: Array<{ nodeId: NodeId; ruleId: string }>;
};

/**
 * Evaluates a space's rules on the node sets that gating hands it. It decides which rules apply to a node,
 * evaluates their expressions, and sends the remaining semantic parts to the judge. It does not decide order
 * or suppression. Without a `judge`, a rule runs only its `expression`, and a semantic-only rule is skipped.
 */
export function createRuleEvaluator(
  nodes: SpaceNode[],
  rules: Rule[],
  graph: SpaceGraph,
  judge: JudgeSession | undefined,
  gatePolicy: GatePolicy,
  now?: Date,
  targets?: ReadonlySet<string>,
) {
  const nodeIndex = new Map(nodes.map((node) => [node.id, node]));
  const timeBindings = buildTimeBindings(now);
  const nodeRules = rules.filter(
    (r) => !r.global && (r.expression !== undefined || (r.semantic !== undefined && judge)),
  );
  const targetAncestors = new Set<NodeId>();
  if (targets) {
    for (const target of targets) {
      for (const ancestor of hierarchyAncestors(graph, target)) targetAncestors.add(ancestor);
    }
  }

  /** Rules that apply to the node: matching `type`, passing `when`, and (when scoped to targets) relevant to them. */
  async function applicableRules(node: SpaceNode, found: ValidationIssue[]): Promise<Rule[]> {
    const applicable: Rule[] = [];
    for (const rule of nodeRules) {
      if (rule.type && rule.type !== node.resolvedType) continue;
      if (targets !== undefined && !targets.has(node.id)) {
        // An ancestor matters only through the gates it could raise.
        if (!(targetAncestors.has(node.id) && gatePolicy.ruleMayGate(rule))) continue;
      }
      if (rule.when) {
        const outcome = await tryEvaluateExpression(rule.when, buildEvalContext(node, nodes, nodeIndex, timeBindings));
        if ('error' in outcome) {
          found.push(expressionErrorIssue(rule, node.id, outcome.error));
          continue;
        }
        if (outcome.value !== true) continue;
      }
      applicable.push(rule);
    }
    return applicable;
  }

  return {
    /** Issues of the global rules, each evaluated once against the whole node set. */
    async evaluateGlobalRules(): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      // Any node serves as the evaluation context; the node set is what a global rule reads.
      const contextNode = nodes[0];
      if (!contextNode) return issues;
      for (const rule of rules) {
        if (!rule.global || rule.expression === undefined) continue;
        const result = await evaluateRuleExpression(rule, contextNode, nodes, nodeIndex, null, timeBindings);
        if (!result.passed) issues.push(result.issue);
      }
      return issues;
    },

    /**
     * Evaluate the per-node rules on a set of nodes: expressions first, then every remaining semantic part in one
     * judge call, so a judge with `evaluateNodes` can share model calls. Issues are in node order.
     */
    async evaluateNodeSet(set: readonly SpaceNode[]): Promise<NodeSetEvaluation> {
      const gatingRules = new Map<NodeId, string>();
      const perNode: Array<{ node: SpaceNode; found: ValidationIssue[]; rules: Rule[] }> = [];

      for (const node of set) {
        if (targets !== undefined && !targets.has(node.id) && !targetAncestors.has(node.id)) continue;
        const found: ValidationIssue[] = [];
        const semantic: Rule[] = [];
        for (const rule of await applicableRules(node, found)) {
          if (rule.expression !== undefined) {
            const result = await evaluateRuleExpression(rule, node, nodes, nodeIndex, node.id, timeBindings);
            if (!result.passed) {
              found.push(result.issue);
              if (
                result.failed &&
                gatePolicy.ruleGatesDescendants(rule, result.issue.severity) &&
                !gatingRules.has(node.id)
              ) {
                gatingRules.set(node.id, rule.id);
              }
              // A semantic part runs only when its own expression passes.
              continue;
            }
          }
          if (rule.semantic !== undefined && judge) semantic.push(rule);
        }
        // A node with a gating violation has none of its semantic parts evaluated.
        perNode.push({ node, found, rules: gatingRules.has(node.id) ? [] : semantic });
      }

      let trimReport: TrimReport | undefined;
      const uncachedSemantic: Array<{ nodeId: NodeId; ruleId: string }> = [];
      if (judge) {
        trimReport = { nodes: new Set(), ruleIds: new Set() };
        const judgements = await judgeNodes(judge, perNode, graph, trimReport);
        perNode.forEach(({ node, found }, i) => {
          for (const j of judgements[i] ?? []) {
            if (j.uncached) {
              uncachedSemantic.push({ nodeId: node.id, ruleId: j.rule.id });
              continue;
            }
            if (!j.violated) continue;
            const issue = judgementIssue(node.id, j);
            found.push(issue);
            // An evaluation error says nothing about the node, so it never gates.
            if (!j.error && gatePolicy.ruleGatesDescendants(j.rule, issue.severity) && !gatingRules.has(node.id)) {
              gatingRules.set(node.id, j.rule.id);
            }
          }
        });
      }

      return {
        issues: perNode.flatMap(({ found }) => found),
        gatingRules,
        trimReport,
        uncachedSemantic,
      };
    },
  };
}

/** The issue a semantic judgement reports. A judge error takes the rule's own severity. */
function judgementIssue(nodeId: NodeId, j: NodeJudgement): ValidationIssue {
  const severity = j.severity ?? ruleSeverities(j.rule)[0] ?? ruleSeverity(j.rule);
  const message = j.error ? `${j.rule.description} (Semantic evaluation error: ${j.error})` : j.rule.description;
  return ruleIssue(j.rule, severity, nodeId, message, {
    ...(j.evidence !== undefined && { evidence: j.evidence }),
    ...(j.verdict !== undefined && { verdict: j.verdict }),
    ...(j.guidance !== undefined && { guidance: j.guidance }),
  });
}

/** Ids of the node's ancestors along the graph's hierarchy edges. */
function hierarchyAncestors(graph: SpaceGraph, id: string): Set<NodeId> {
  const parentsOf = new Map<NodeId, NodeId[]>();
  for (const [parent, children] of graph.hierarchyChildren) {
    for (const child of children) parentsOf.set(child.id, [...(parentsOf.get(child.id) ?? []), parent]);
  }
  const ancestors = new Set<NodeId>();
  const pending = graph.nodes.has(id as NodeId) ? [id as NodeId] : [];
  while (pending.length > 0) {
    for (const parent of parentsOf.get(pending.pop()!) ?? []) {
      if (!ancestors.has(parent)) {
        ancestors.add(parent);
        pending.push(parent);
      }
    }
  }
  return ancestors;
}
