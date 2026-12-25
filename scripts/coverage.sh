#!/usr/bin/env bash
# Runs all tests on Mongoose 6, 7, 8 and 9 and measures the coverage of the runs
# together: some code is only for one of them. Needs MongoDB (docker-compose.yml,
# or MTG_MONGODB_URI). Fails if a test fails, or below the thresholds in
# vitest.config.ts.
set -uo pipefail
cd "$(dirname "$0")/.."

rm -rf coverage
for version in 6 7 8 9; do
  MTG_MONGOOSE=$version MTG_COVERAGE_PART=$version npx vitest run --coverage \
    --reporter=default --reporter=blob --outputFile.blob="coverage/blob/$version.json" ||
    { echo "The tests failed on Mongoose $version." >&2; exit 1; }
done
npx vitest --merge-reports=coverage/blob --coverage
