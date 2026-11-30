import type { SpaceConfig } from '../config';
import { ruleSemantic } from '../rule/rule-severity';
import type { Rule, RuleSemantic } from '../schema/metadata-contract';
import type { ValidationIssue } from '../types';

type SeverityOverrides = NonNullable<NonNullable<SpaceConfig['validation']>['severity']>;
type SeverityValue = NonNullable<RuleSemantic['severity']>[string];

function overrideForIssue(issue: ValidationIssue, overrides: SeverityOverrides): SeverityValue | undefined {
  switch (issue.kind) {
    case 'parse':
      return issue.type === 'no-type' ? (overrides['no-type'] ?? overrides.parse) : overrides.parse;
    case 'schema':
      return issue.key.startsWith('schema:type:') ? (overrides['invalid-type'] ?? overrides.schema) : overrides.schema;
    case 'duplicate':
      return overrides.duplicate;
    case 'broken-link':
      return overrides['broken-link'];
    case 'hierarchy':
      return overrides.hierarchy;
    case 'content-link':
      return overrides['content-link'];
    case 'gated':
      return overrides.gated;
    case 'rule':
      return undefined;
  }
}

/** Apply non-rule severity overrides to an issue. Returns null when overridden to `ignore`. */
export function applyIssueSeverity(
  issue: ValidationIssue,
  overrides: SeverityOverrides | undefined,
): ValidationIssue | null {
  if (!overrides) return issue;
  const override = overrideForIssue(issue, overrides);
  if (override === undefined) return issue;
  if (override === 'ignore') return null;
  return { ...issue, severity: override };
}

/**
 * Apply config `validation.severity.rules` overrides to schema rules before filtering and evaluation.
 * Returns the adjusted rules and the set of rule ids whose expression violations should be suppressed (`ignore`).
 */
export function applyRuleSeverityOverrides(
  rules: Rule[],
  ruleOverrides: SeverityOverrides['rules'],
): { rules: Rule[]; ignoredExpressionRuleIds: Set<string> } {
  const ignoredExpressionRuleIds = new Set<string>();
  if (!ruleOverrides || Object.keys(ruleOverrides).length === 0) {
    return { rules, ignoredExpressionRuleIds };
  }

  const adjusted = rules.map((rule) => {
    const override = ruleOverrides[rule.id];
    if (override === undefined) return rule;

    const semantic = ruleSemantic(rule);
    if (semantic) {
      if (typeof override === 'string') {
        const nextSemanticSeverity: Record<string, SeverityValue> = { ...semantic.severity };
        if (semantic.verdicts) {
          for (const [verdict, sev] of Object.entries(nextSemanticSeverity)) {
            if (sev !== 'ignore') nextSemanticSeverity[verdict] = override;
          }
        } else {
          nextSemanticSeverity.fail = override;
        }
        if (override === 'ignore' && rule.expression !== undefined) {
          ignoredExpressionRuleIds.add(rule.id);
        }
        return {
          ...rule,
          ...(override !== 'ignore' ? { severity: override } : {}),
          semantic: { ...semantic, severity: nextSemanticSeverity },
        };
      }

      // Verdict map override: merge onto semantic.severity.
      return {
        ...rule,
        semantic: { ...semantic, severity: { ...semantic.severity, ...override } },
      };
    }

    // Deterministic rule (no semantic part)
    if (typeof override === 'string') {
      if (override === 'ignore') {
        ignoredExpressionRuleIds.add(rule.id);
        return { ...rule, gatesDescendants: false };
      }
      return { ...rule, severity: override };
    }

    return rule;
  });

  return { rules: adjusted, ignoredExpressionRuleIds };
}
