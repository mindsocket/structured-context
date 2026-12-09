// Local types for projection.js, bundled by scripts/build-mod-projection.ts from packages not
// installed in plugin/.

import type { NodeId, PaneValidation, RuleSeverity, SourceLocation } from '../types';

export type SpaceGraph = { readonly __brand: 'SpaceGraph' };

export type SpaceNode = {
  id: NodeId;
  title: string;
  resolvedType: string;
  source?: SourceLocation;
};

export type TreeOccurrence = {
  key: string;
  node: SpaceNode;
  children: TreeOccurrence[];
  repeatOf?: string;
};

export type Tree = {
  roots: TreeOccurrence[];
  orphans: TreeOccurrence[];
};

export type NodeAnnotation = {
  severity: RuleSeverity;
  message: string;
};

export type UnattachedAnnotation = NodeAnnotation & {
  nodeId?: NodeId;
  location?: SourceLocation;
};

export declare function spaceGraphFrom(data: Record<string, unknown>, options?: { hierarchy?: string }): SpaceGraph;
export declare function buildTree(graph: SpaceGraph, regionId: string): Tree;
export declare function annotationsFrom(
  input: PaneValidation,
  graph: SpaceGraph,
): {
  annotations: ReadonlyMap<NodeId, readonly NodeAnnotation[]>;
  unattached: UnattachedAnnotation[];
};
export declare function worstSeverity(annotations: readonly NodeAnnotation[]): RuleSeverity | undefined;
