## What and why

## Checklist

- [ ] Build, lint, types and tests pass (`npm run gates`)
- [ ] No operation can reach the data of another tenant: a new way has a test in `test/attacks.spec.ts`, on Mongoose 6 to 9
- [ ] After a change of the guard: `MTG_OPS=20000 npx vitest run random`
- [ ] New behavior has tests; tests that guard a bug or attack say so
- [ ] Comments, TSDoc and docs (SECURITY-MODEL, ARCHITECTURE) match the code
- [ ] A changeset is added for user-facing changes (`npx changeset`)
- [ ] No secrets or real personal data
