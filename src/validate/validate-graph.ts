import { resolveNodeType } from '../schema/schema';
import type {
  Hierarchy,
  NodeId,
  ReadSpaceResult,
  SchemaMetadata,
  SpaceNode,
  UnresolvedRef,
  ValidationIssue,
} from '../types';
import { resolveIssueLocation } from './format-errors';

/** A hierarchy issue's per-variant fields, keyed off the node and its parent. */
type HierarchyFields = Extract<ValidationIssue, { kind: 'hierarchy' }>;

function hierarchyIssue(
  at: { nodeId: NodeId; nodeType: string; nodeTitle: string },
  via: { parentType: string; parentTitle: string },
  description: string,
  ownerNode: SpaceNode,
  field: string,
  fieldSources?: ReadSpaceResult['fieldSources'],
): HierarchyFields {
  const location = resolveIssueLocation(fieldSources?.[ownerNode.id], `/${field}`);
  return {
    kind: 'hierarchy',
    key: `hierarchy:${description}`,
    severity: 'error',
    message: description,
    ...at,
    ...via,
    ...(ownerNode.source !== undefined && { source: ownerNode.source }),
    ...(location ? { location } : {}),
  };
}

/**
 * Validate graph structure using pre-collected unresolved refs from resolveGraphEdges.
 * Assumes resolveGraphEdges has already been called to populate node.resolvedParents.
 */
export function validateGraph(
  nodes: SpaceNode[],
  metadata: SchemaMetadata,
  unresolvedRefs: UnresolvedRef[] = [],
  fieldSources?: ReadSpaceResult['fieldSources'],
): ValidationIssue[] {
  const brokenLinks: ValidationIssue[] = unresolvedRefs.map((u) => {
    const location = resolveIssueLocation(fieldSources?.[u.id], `/${u.field}`);
    return {
      kind: 'broken-link' as const,
      key: `broken-link:${u.ref}`,
      severity: 'error',
      message: `${u.ref} → ${u.message}`,
      nodeId: u.id,
      ...(u.source !== undefined && { source: u.source }),
      ...(location ? { location } : {}),
      ref: u.ref,
      reason: u.message,
    };
  });
  return [...brokenLinks, ...validateHierarchyStructure(nodes, metadata, fieldSources)];
}

/**
 * Validate that resolved parents follow hierarchy level rules and relationship type constraints.
 *
 * For hierarchy edges (fieldOn:'child', kind:'hierarchy'): validates level ordering within the edge's hierarchy.
 * For relationship edges (fieldOn:'child', kind:'relationship'): validates parent type.
 * For fieldOn:'parent' edges: validates child type, violation attributed to the field-owner node.
 *
 * Assumes resolveGraphEdges has already been called to populate node.resolvedParents.
 */
export function validateHierarchyStructure(
  nodes: SpaceNode[],
  metadata: SchemaMetadata,
  fieldSources?: ReadSpaceResult['fieldSources'],
): HierarchyFields[] {
  const violations: HierarchyFields[] = [];
  const hierarchies = metadata.hierarchies ?? [];
  const relationships = metadata.relationships ?? [];
  const typeAliases = metadata.typeAliases;

  const hierarchiesByName = new Map<string, Hierarchy>(hierarchies.map((h) => [h.name, h]));
  const levelTypesByName = new Map<string, string[]>(
    hierarchies.map((h) => [h.name, h.levels.map((level) => resolveNodeType(level.type, typeAliases))]),
  );
  const allHierarchyTypes = new Set([...levelTypesByName.values()].flat());

  // Build type rules: (ownerType, field) → set of valid target types.
  // For fieldOn:'child': owner=childType, target=parentType.
  // For fieldOn:'parent': owner=parentType (field owner), target=childType.
  const typeRules = new Map<string, Map<string, Set<string>>>();

  function addTypeRule(ownerType: string, field: string, targetType: string): void {
    const owner = resolveNodeType(ownerType, typeAliases);
    const target = resolveNodeType(targetType, typeAliases);
    if (!typeRules.has(owner)) typeRules.set(owner, new Map());
    const fieldMap = typeRules.get(owner)!;
    if (!fieldMap.has(field)) fieldMap.set(field, new Set());
    fieldMap.get(field)!.add(target);
  }

  for (const { levels } of hierarchies) {
    for (let i = 1; i < levels.length; i++) {
      const level = levels[i]!;
      const parentLevel = levels[i - 1]!;
      if (level.fieldOn === 'parent') {
        addTypeRule(parentLevel.type, level.field, level.type);
        if (level.selfRef) addTypeRule(level.type, level.field, level.type);
      } else {
        addTypeRule(level.type, level.field, parentLevel.type);
        if (level.selfRef) addTypeRule(level.type, level.field, level.type);
      }
    }
  }

  for (const rel of relationships) {
    if (rel.fieldOn === 'parent') {
      addTypeRule(rel.parent, rel.field, rel.type);
    } else {
      addTypeRule(rel.type, rel.field, rel.parent);
    }
  }

  const nodeIndex = new Map<NodeId, SpaceNode>();
  for (const node of nodes) nodeIndex.set(node.id, node);

  for (const node of nodes) {
    const nodeType = node.resolvedType;
    const nodeTitle = node.title;

    for (const parentRef of node.resolvedParents) {
      const parentNode = nodeIndex.get(parentRef.id);
      if (!parentNode) continue;

      const parentType = parentNode.resolvedType;
      const parentTitle = parentNode.title;

      if (parentRef.fieldOn === 'parent') {
        // Field is on the parent node; validate that this node's type matches the expected child type.
        // Violation is attributed to the field-owner (parent) node.
        const allowedChildTypes = typeRules.get(parentType)?.get(parentRef.field);
        if (allowedChildTypes && !allowedChildTypes.has(nodeType)) {
          const expected = [...allowedChildTypes].join(' or ');
          violations.push(
            hierarchyIssue(
              { nodeId: parentNode.id, nodeType: parentType, nodeTitle: parentTitle },
              { parentType: nodeType, parentTitle: nodeTitle },
              `Invalid relationship: ${parentType} "${parentTitle}" has "${nodeTitle}" in field "${parentRef.field}" which is of type ${nodeType}, expected ${expected}`,
              parentNode,
              parentRef.field,
              fieldSources,
            ),
          );
        }
      } else if (parentRef.kind === 'relationship') {
        // Relationship edge (fieldOn:'child'): validate parent type matches relationship definition.
        const allowedTypes = typeRules.get(nodeType)?.get(parentRef.field);
        if (allowedTypes && !allowedTypes.has(parentType)) {
          const expected = [...allowedTypes].join(' or ');
          violations.push(
            hierarchyIssue(
              { nodeId: node.id, nodeType, nodeTitle },
              { parentType, parentTitle },
              `Invalid relationship: ${nodeType} "${nodeTitle}" has "${parentTitle}" in field "${parentRef.field}" which is of type ${parentType}, expected ${expected}`,
              node,
              parentRef.field,
              fieldSources,
            ),
          );
        }
      } else {
        // Hierarchy edge (fieldOn:'child', kind:'hierarchy'): validate level ordering within its hierarchy.
        const edgeHierarchy =
          parentRef.hierarchy !== undefined ? hierarchiesByName.get(parentRef.hierarchy) : undefined;
        if (!edgeHierarchy) continue;
        const levelTypes = levelTypesByName.get(edgeHierarchy.name)!;
        const typeIndex = levelTypes.indexOf(nodeType);
        const parentIndex = levelTypes.indexOf(parentType);

        // A parent from another hierarchy is invalid; a parent of a type outside every hierarchy is not checked here.
        if (typeIndex === -1 || (parentIndex === -1 && !allHierarchyTypes.has(parentType))) continue;

        const level = edgeHierarchy.levels[typeIndex]!;
        const canSelfRef = level.selfRef || level.selfRefField !== undefined;
        const allowSkipLevels = edgeHierarchy.allowSkipLevels ?? false;

        let isValidHierarchy = false;
        if (parentIndex === -1) {
          isValidHierarchy = false;
        } else if (parentIndex === typeIndex - 1) {
          isValidHierarchy = true;
        } else if (canSelfRef && parentIndex === typeIndex) {
          isValidHierarchy = true;
        } else if (allowSkipLevels && parentIndex < typeIndex) {
          isValidHierarchy = true;
        }

        if (!isValidHierarchy) {
          violations.push(
            hierarchyIssue(
              { nodeId: node.id, nodeType, nodeTitle },
              { parentType, parentTitle },
              `Invalid parent: ${nodeType} "${nodeTitle}" cannot have ${parentType} "${parentTitle}" as parent`,
              node,
              parentRef.field,
              fieldSources,
            ),
          );
        }
      }
    }
  }

  return violations;
}
