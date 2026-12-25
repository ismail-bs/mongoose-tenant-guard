import { defineConfig } from 'vitest/config';

// MTG_MONGOOSE=6 (or 7, 8) runs the same tests on that version (installed as mongoose-v6 and so on). A path
// to an installed Mongoose works too: scripts/test-matrix.mjs tests the oldest versions that way.
// MTG_MONGODB_URI chooses the server; see test/support/mongo.ts and docker-compose.yml.
const version = process.env.MTG_MONGOOSE || '9';
const other = /^\d$/.test(version) ? `mongoose-v${version}` : version;
const name = version === '9' ? 'mongoose' : other;
// One of the runs of scripts/coverage.sh, which measures them together.
const part = process.env.MTG_COVERAGE_PART;

export default defineConfig({
  resolve: {
    alias: name === 'mongoose' ? [] : [{ find: /^mongoose$/, replacement: name }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.spec.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: part ? [] : ['text', 'json', 'lcov'],
      reportsDirectory: `coverage/${part ? `part-${part}` : 'all'}`,
      // Release gate (docs/RELEASING.md): at least 90% everywhere.
      thresholds: part ? {} : { lines: 90, statements: 90, functions: 90, branches: 90 },
    },
  },
});
