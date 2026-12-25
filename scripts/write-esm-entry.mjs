/**
 * Writes the ES module entry: dist/index.mjs re-exports the CommonJS build, and
 * dist/index.d.mts types it. One copy of the code matters here: the current
 * tenant lives in module state, and "instanceof TenantError" must be true
 * whether the error comes from an import or a require.
 *
 * It imports the namespace, never the default: "import cjs from './index.js'"
 * means module.exports in Node.js, but exports.default in tools that honour
 * __esModule (Bun, Turbopack, webpack, Rollup and Vite when they bundle).
 */
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dist = join(import.meta.dirname, '..', 'dist');
const names = Object.keys(createRequire(import.meta.url)(join(dist, 'index.js'))).filter(
  (name) => name !== 'default' && name !== '__esModule',
);
writeFileSync(
  join(dist, 'index.mjs'),
  [
    "import * as cjs from './index.js';",
    '',
    ...names.map((name) => `export const ${name} = cjs.${name};`),
    '',
  ].join('\n'),
);
writeFileSync(join(dist, 'index.d.mts'), "export * from './index.js';\n");
