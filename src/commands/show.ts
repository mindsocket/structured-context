import { executeRender } from '../render/render';
import type { FilterParams } from '../schema/metadata-contract';
import type { SpaceContext } from '../types';

export async function show(
  context: SpaceContext,
  options?: { filter?: string; param?: FilterParams; hierarchy?: string },
) {
  const result = await executeRender('markdown.bullets', context, {
    filter: options?.filter,
    filterParams: options?.param,
    hierarchy: options?.hierarchy,
  });
  if (typeof result !== 'string') {
    throw new Error('Expected string output from markdown.bullets renderer');
  }
  process.stdout.write(result);
  if (!result.endsWith('\n')) process.stdout.write('\n');
}
