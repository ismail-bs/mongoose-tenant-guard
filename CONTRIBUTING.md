# Contributing

Thanks for helping. Security problems: please report them privately, see
[SECURITY.md](SECURITY.md).

## Setup

```bash
yarn install
docker compose --profile mongo8 up -d --wait
npm test
```

The tests need a MongoDB replica set, because of transactions. They create and
drop databases of their own, with names that start with `mtg_`. Still, never use a
server that holds real data.

| Task                                  | Command                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| Lint, format, types                   | `npm run lint`, `npm run format`, `npm run typecheck`                        |
| Tests on Mongoose 9                   | `npm test`                                                                   |
| Tests on Mongoose 6, 7 or 8           | `MTG_MONGOOSE=6 npm test`                                                    |
| On another server                     | `MTG_MONGODB_URI=mongodb://… npm test`                                       |
| Every Node.js, Mongoose and MongoDB   | `npm run test:matrix` (needs Docker, and nvm with Node.js 20, 22, 24 and 26) |
| Types of the build, on every Mongoose | `npm run build && npm run test:types`                                        |
| Examples and code samples of the docs | `npm run build && npm run test:examples`                                     |
| NestJS, Next.js, Bun, Deno, bundlers  | `npm run build && node scripts/runtimes.mjs`                                 |
| Benchmark                             | `npm run build && npm run bench`                                             |
| API reference                         | `npm run docs` (writes `docs/api/`)                                          |
| Every release gate                    | `npm run gates`                                                              |

## The one rule

An operation reads and changes the data of one tenant, or it is an error. So:

- The guard is an allow-list (`operations` and `LOCAL_STAGES` in
  `src/rewrite.ts`, `PASS` in `src/collection.ts`). Allow something new only when
  you can show that it stays inside one tenant on every version of Mongoose.
- Every new way to reach data needs an attack in `test/attacks.spec.ts`.
- A wrong refusal is a bug. Data of another tenant is a security problem.

`test/random.spec.ts` runs random operations, and compares the results with
databases that hold only the data of one tenant. After a change of the guard, run
it for longer with another seed, on every version of Mongoose:

```bash
MTG_SEED=7 MTG_OPS=10000 npx vitest run random
```

Then check that the tests still find mistakes: break the guard on purpose, and
see them fail.

## Changes that need extra care

- **New Mongoose versions:** the package wraps functions of Mongoose that are not
  public API. The list is at the top of `src/mongoose.ts`. The `canary` workflow
  runs the tests on the newest versions twice a week.
- **State between two copies of this package:** `src/mongoose.ts` keeps it on the
  Mongoose instance, with a version number. Raise that number if its form changes.
- **Dependencies:** the package has none at run time, and stays so.

## Comments and docs

Explain why, not what. Every module starts with a header: responsibility, what
it depends on, what uses it. Security code says which attack it prevents. Quirks
of Mongoose name the versions. Every export has TSDoc with `@param`, `@returns`,
`@throws` with the code, `@example` and `@since`. TODO only with a reason and an
issue link. Errors never contain ids or data.

## Commits and pull requests

Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`), each passing
build, lint and tests. Add a changeset for changes that users notice
(`npx changeset`).

CI tests a pull request on the oldest and newest Node.js and MongoDB. Pushes to
`main`, a weekly run and a manual run test every combination.
