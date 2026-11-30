import { jsonPlugin } from './json';
import { mapViewsPlugin } from './map-views';
import { markdownPlugin } from './markdown';
import { mermaidPlugin } from './mermaid';
import { miroPlugin } from './miro';
import type { StructuredContextPlugin } from './util';

/** All built-in plugins, in default load order. */
export const builtinPlugins: StructuredContextPlugin[] = [
  markdownPlugin,
  jsonPlugin,
  mermaidPlugin,
  miroPlugin,
  mapViewsPlugin,
];
