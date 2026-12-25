import { defineConfig } from 'tsup';

// CommonJS only: scripts/write-esm-entry.mjs adds an ES module entry that
// re-exports it, so import and require share one copy of the code.
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs'],
  dts: true,
  clean: true,
  target: 'node20',
});
