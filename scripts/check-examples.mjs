/**
 * Example gate: every file in examples/ runs, and every ts sample in README.md
 * and docs/ type-checks against the built package. A broken example fails the
 * release. Run "npm run build" first.
 *
 * A sample that does not import this package is a fragment: it gets the names
 * that the text around it talks about (PRELUDE). examples/nestjs.ts is run by
 * scripts/runtimes.mjs, which installs NestJS. The examples need MongoDB, from
 * docker-compose.yml or MTG_MONGODB_URI, and remove their database.
 * Examples import the package by its own name: Node.js resolves that to this
 * repository through "exports", so they run against dist/ as a user's code does.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
let failed = 0;
const server = process.env.MTG_MONGODB_URI ?? 'mongodb://127.0.0.1:27608/?directConnection=true';
const uri = new URL(server);
uri.pathname = `/mtg_examples_${process.pid}`;
const run = (label, command, args) => {
  try {
    const out = execFileSync(command, args, {
      cwd: root,
      env: { ...process.env, MONGODB_URI: uri.href },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    console.log(`✔ ${label}${out.trim() ? `\n    ${out.trim().split('\n').join('\n    ')}` : ''}`);
  } catch (error) {
    failed++;
    console.error(`✘ ${label}\n${error.stdout ?? ''}${error.stderr ?? error.message}`);
  }
};

const work = join(root, '.examples-check');
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const docs = [
  'README.md',
  ...readdirSync(join(root, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`),
];
// What fragments use without defining it: the names of the quick start.
const PRELUDE = `
import mongoose, { Schema } from 'mongoose';
import express, { type RequestHandler } from 'express';
import { createTenancy, TenantError } from 'mongoose-tenant-guard';
const tenancy = createTenancy({ field: 'schoolId' });
const { runAsTenant, runForAllTenants } = tenancy;
const studentSchema = new Schema({ name: String, email: String, score: Number });
const Student = mongoose.model('Student', studentSchema);
const Country = mongoose.model('Country', new Schema({ name: String }));
const Plan = mongoose.model('Plan', new Schema({ name: String }));
const app = express();
declare const uri: string;
declare const id: string;
declare const email: string;
declare const User: typeof Student;
declare const uploadPhoto: RequestHandler;
declare const savePhoto: RequestHandler;
declare const schoolOf: (req: express.Request) => string;
`;
// A sample can also show where one of these names comes from.
const preludeFor = (code) =>
  PRELUDE.split('\n')
    .filter((line) => {
      const name = /^const (\w+) =/.exec(line)?.[1];
      return !name || !new RegExp(`const ${name} =`).test(code);
    })
    .join('\n');
// Not dependencies; the samples use only this much of them.
writeFileSync(
  join(work, 'others.d.ts'),
  `declare module '@nestjs/common' {
  import type { Observable } from 'rxjs';
  export interface ExecutionContext { switchToHttp(): { getRequest(): any }; }
  export interface CallHandler { handle(): Observable<unknown>; }
  export interface NestInterceptor {
    intercept(context: ExecutionContext, next: CallHandler): Observable<unknown>;
  }
}
declare module 'rxjs' {
  export interface Subscription { unsubscribe(): void; }
  export interface Subscriber<T> {
    next(value: T): void;
    error(error: unknown): void;
    complete(): void;
    add(teardown: Subscription): void;
  }
  export class Observable<T> {
    constructor(subscribe: (subscriber: Subscriber<T>) => void);
    subscribe(observer: Subscriber<T>): Subscription;
  }
}
`,
);
let samples = 0;
for (const file of docs) {
  const text = readFileSync(join(root, file), 'utf8');
  for (const [index, [, code]] of [...text.matchAll(/```ts\n([\s\S]*?)```/g)].entries()) {
    const complete = /from 'mongoose-tenant-guard'/.test(code);
    samples++;
    // Each sample is a module of its own; top-level await is allowed.
    writeFileSync(
      join(work, `${file.replace(/[/.]/g, '_')}_${index}.mts`),
      `${complete ? '' : preludeFor(code)}${code}\nexport {};\n`,
    );
  }
}
const examples = readdirSync(join(root, 'examples'))
  .filter((file) => file.endsWith('.ts') && file !== 'nestjs.ts')
  .sort();
for (const file of examples) copyFileSync(join(root, 'examples', file), join(work, file));
writeFileSync(
  join(work, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      ...{ rootDir: work, outDir: 'out', module: 'node16', moduleResolution: 'node16' },
      ...{ target: 'es2022', strict: true, skipLibCheck: true },
      ...{ types: ['node'], typeRoots: [join(root, 'node_modules/@types')] },
    },
    include: ['*.mts', '*.ts'],
  }),
);
run(`type-check ${samples} documentation samples and ${examples.length} examples`, 'npx', [
  'tsc',
  '-p',
  work,
]);
for (const file of examples) {
  run(`examples/${file}`, 'node', [join(work, 'out', file.replace(/\.ts$/, '.js'))]);
}
rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
