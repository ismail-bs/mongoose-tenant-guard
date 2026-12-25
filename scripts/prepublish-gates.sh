#!/usr/bin/env bash
# Every pre-publish gate, in one script, the same locally and in CI.
# It never publishes. Exits non-zero at the first failing gate.
#
#   npm run gates              # all gates
#   npm run gates -- --quick   # skip the test suites and the installs of the tarball
#
# The tests need MongoDB: docker compose --profile mongo8 up -d --wait
# Every version of Node.js and MongoDB is in scripts/test-matrix.mjs and CI.
set -euo pipefail
cd "$(dirname "$0")/.."

QUICK=0
[[ "${1:-}" == "--quick" ]] && QUICK=1

gate() {
  echo
  echo "▶ $1"
  shift
  "$@"
}

gate "format" npx prettier --check .
gate "lint" npx eslint .
gate "types" npx tsc -p tsconfig.json --noEmit
gate "TSDoc / API reference" npx typedoc --emit none
gate "build" npm run -s build
gate "types of the build, on Mongoose 6 to 9" node scripts/check-types.mjs
gate "publint + arethetypeswrong" npm run -s lint:package
gate "size-limit" npx size-limit
gate "tarball allowlist" node scripts/check-pack.mjs
gate "npm audit of what users install (high+)" bash scripts/audit.sh

if [[ "$QUICK" == 0 ]]; then
  gate "tests on Mongoose 6 to 9, coverage" bash scripts/coverage.sh
  gate "examples, README and docs samples" node scripts/check-examples.mjs
  gate "packed tarball in fresh projects" node scripts/runtimes.mjs --only node,webpack,nest12,next16
fi

echo
echo "✔ all gates passed"
