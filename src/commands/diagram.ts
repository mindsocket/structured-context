import { writeFileSync } from 'node:fs';
import { executeRender } from '../render/render';
import type { FilterParams } from '../schema/metadata-contract';
import type { SpaceContext } from '../types';

export async function diagram(
  context: SpaceContext,
  options: { output?: string; filter?: string; param?: FilterParams; hierarchy?: string },
): Promise<void> {
  const result = await executeRender('mermaid.graph', context, {
    filter: options.filter,
    filterParams: options.param,
    hierarchy: options.hierarchy,
  });
  if (typeof result !== 'string') {
    throw new Error('Expected string output from mermaid diagram renderer');
  }
  if (options.output) {
    writeFileSync(options.output, result);
    console.log(`Mermaid diagram written to ${options.output}`);
  } else {
    console.log(result);
  }
}
