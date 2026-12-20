// Vikunja API v1 reminder and rich-task plugin for Pebble / Index 01.
// Bundled into dist/index.js by esbuild (`npm run bundle`).

import { registerActions } from './handlers/actions.js';
import { registerConfig } from './handlers/config.js';
import { registerSources } from './handlers/sources.js';

registerSources();
registerActions();
registerConfig();
