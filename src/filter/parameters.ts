import { SctxError } from '../errors';
import {
  type FilterParams,
  type FilterViewConfig,
  isSelectOnlyExpression,
  RESERVED_FILTER_PARAM_NAMES,
} from '../schema/metadata-contract';
import { extractSchemaTypeNames, resolveNodeType } from '../schema/schema';
import type { SpaceGraph } from '../space-graph';
import type { SpaceContext } from '../types';
import { filterNodes } from './filter-nodes';

function lookupFilterView(context: SpaceContext, viewName: string): FilterViewConfig | undefined {
  return Object.hasOwn(context.views, viewName) ? context.views[viewName] : undefined;
}

type FilterParameterOption = {
  value: string;
  label: string;
};

export type ResolvedFilterParameter = {
  name: string;
  title: string;
  options: FilterParameterOption[];
};

/**
 * JSONata helper bound as `$matchesIfSet(value, $param)` when evaluating parameterised filter views.
 * Returns `true` when `$param` is empty so unset parameters do not filter out nodes.
 */
function matchesIfSet(value: unknown, param: unknown): boolean {
  if (!Array.isArray(param) || param.length === 0) return true;
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) {
    return value.some((item) => item !== undefined && item !== null && param.includes(String(item)));
  }
  return param.includes(String(value));
}

function resolveAndValidateType(
  context: SpaceContext,
  viewName: string,
  paramName: string,
  rawType: string,
  validTypes: Set<string> | undefined,
): string {
  const canonical = resolveNodeType(rawType, context.schema.metadata.typeAliases);
  if (validTypes && !validTypes.has(canonical)) {
    throw new SctxError(
      'E_CONFIG_INVALID',
      `Filter view "${viewName}" parameter "${paramName}" references unknown node type "${rawType}".`,
    );
  }
  return canonical;
}

function assertValidViewParameters(viewName: string, view: FilterViewConfig | undefined) {
  if (!view?.parameters) return;
  const names = Object.keys(view.parameters);
  if (names.length > 0 && isSelectOnlyExpression(view.expression)) {
    throw new SctxError(
      'E_CONFIG_INVALID',
      `Filter view "${viewName}" declares parameters but its expression has no WHERE clause.`,
    );
  }
  for (const name of names) {
    if (RESERVED_FILTER_PARAM_NAMES.has(name)) {
      throw new SctxError('E_CONFIG_INVALID', `Filter view "${viewName}" parameter "${name}" uses a reserved name.`);
    }
  }
}

/** Resolve a named filter view's declared parameters and available choices from the space graph. */
export function resolveFilterViewParameters(
  context: SpaceContext,
  viewName: string,
  graph: SpaceGraph,
): ResolvedFilterParameter[] {
  const view = lookupFilterView(context, viewName);
  if (!view) {
    throw new SctxError('E_INVALID_OPTIONS', `Unknown filter view "${viewName}" in space "${context.space.name}".`);
  }
  if (!view.parameters) return [];
  assertValidViewParameters(viewName, view);

  const validTypes = Array.isArray(context.schema.oneOf)
    ? extractSchemaTypeNames(context.schema, context.schemaRefRegistry)
    : undefined;

  const resolved: ResolvedFilterParameter[] = [];

  for (const [name, spec] of Object.entries(view.parameters)) {
    let options: FilterParameterOption[];

    if ('nodeOf' in spec) {
      const canonicalType = resolveAndValidateType(context, viewName, name, spec.nodeOf, validTypes);
      const matchingNodes = [...graph.nodes.values()].filter((node) => node.resolvedType === canonicalType);

      // Disambiguate duplicate titles while keeping node.id as the option value.
      const titleCounts = new Map<string, number>();
      for (const node of matchingNodes) {
        titleCounts.set(node.title, (titleCounts.get(node.title) ?? 0) + 1);
      }

      options = matchingNodes
        .map((node) => ({
          value: node.id,
          label: (titleCounts.get(node.title) ?? 0) > 1 ? `${node.title} (${node.id})` : node.title,
        }))
        .sort((a, b) => a.label.localeCompare(b.label));
    } else {
      const canonicalType = spec.type
        ? resolveAndValidateType(context, viewName, name, spec.type, validTypes)
        : undefined;
      const values = new Set<string>();

      for (const node of graph.nodes.values()) {
        if (canonicalType && node.resolvedType !== canonicalType) continue;
        const raw =
          spec.valueOf === 'title'
            ? node.title
            : spec.valueOf === 'id'
              ? node.id
              : (node.schemaData as Record<string, unknown>)[spec.valueOf];

        if (raw === undefined || raw === null) continue;
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (item !== undefined && item !== null && typeof item !== 'object') {
              values.add(String(item));
            }
          }
        } else if (typeof raw !== 'object') {
          values.add(String(raw));
        }
      }

      options = [...values].sort((a, b) => a.localeCompare(b)).map((value) => ({ value, label: value }));
    }

    resolved.push({
      name,
      title: spec.title ?? name,
      options,
    });
  }

  return resolved;
}

/**
 * Drop parameter names not in `parameters` and values not present in each parameter's resolved options.
 * Useful when restoring saved or URL-encoded selections after a view or space has changed.
 */
export function pruneFilterParams(
  parameters: readonly ResolvedFilterParameter[],
  filterParams: FilterParams | undefined,
): Record<string, string[]> {
  if (!filterParams) return {};
  const pruned: Record<string, string[]> = {};
  for (const param of parameters) {
    const raw = Object.hasOwn(filterParams, param.name) ? filterParams[param.name] : undefined;
    if (!raw || raw.length === 0) continue;
    const valid = new Set(param.options.map((opt) => opt.value));
    const kept = raw.filter((val) => valid.has(val));
    if (kept.length > 0) {
      pruned[param.name] = kept;
    }
  }
  return pruned;
}

function prepareFilterBindings(
  view: FilterViewConfig | undefined,
  filterName: string,
  filterParams: FilterParams | undefined,
): Record<string, unknown> | undefined {
  assertValidViewParameters(filterName, view);
  const suppliedKeys = filterParams ? Object.keys(filterParams) : [];

  if (suppliedKeys.length > 0) {
    if (!view) {
      throw new SctxError(
        'E_INVALID_OPTIONS',
        `Filter parameters cannot be used with inline expression "${filterName}".`,
      );
    }
    const declared = view.parameters ?? {};
    const declaredKeys = Object.keys(declared);
    for (const key of suppliedKeys) {
      if (!Object.hasOwn(declared, key)) {
        const hint =
          declaredKeys.length > 0
            ? ` Declared parameters: ${declaredKeys.join(', ')}.`
            : ' This view has no parameters.';
        throw new SctxError('E_INVALID_OPTIONS', `Unknown parameter "${key}" for filter view "${filterName}".${hint}`);
      }
    }
  }

  const declared = view?.parameters;
  if (!declared || Object.keys(declared).length === 0) {
    return undefined;
  }

  const bindings: Record<string, unknown> = { matchesIfSet };
  for (const key of Object.keys(declared)) {
    bindings[key] = filterParams?.[key] ?? [];
  }
  return bindings;
}

/** Resolve a named filter view (or inline expression), bind any parameters, and filter the space graph. */
export async function applySpaceFilter(
  context: SpaceContext,
  graph: SpaceGraph,
  filter: string,
  filterParams?: FilterParams,
): Promise<SpaceGraph> {
  const view = lookupFilterView(context, filter);
  const bindings = prepareFilterBindings(view, filter, filterParams);
  const expression = view?.expression ?? filter;
  return filterNodes(expression, graph, bindings);
}
