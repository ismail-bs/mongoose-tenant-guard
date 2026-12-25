/**
 * Runs the tests over Node.js x Mongoose x MongoDB.
 *
 *   node scripts/test-matrix.mjs                    everything, two runs at a time
 *   node scripts/test-matrix.mjs --versions         one Node.js and MongoDB, every Mongoose
 *   node scripts/test-matrix.mjs --only "mongo 9"   combinations whose name has "mongo 9"
 *                                                   (several: --only "node 20,mongo 6")
 *   node scripts/test-matrix.mjs --list             print the combinations
 *
 * Needs Docker (one container per MongoDB version, data in memory, removed at
 * the end) and the Node.js versions below in nvm. The full product would be
 * mostly repetition, so: every Mongoose with every MongoDB on one Node.js, every
 * Node.js with one MongoDB, and the oldest supported version of each Mongoose major, with 9.11.4.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const PORTS = { 6: 27716, 7: 27717, 8: 27718, 9: 27719 };
const IMAGES = { 6: 'mongo:6.0', 7: 'mongo:7.0', 8: 'mongo:8.0', 9: 'mongo:9.0' };
const NODES = ['20', '22', '24', '26'];
const MONGOOSE = ['6', '7', '8', '9'];
/** The lowest versions of the peer range in package.json, and the last one whose driver mixes up answers (src/timeout.ts). */
const OLDEST = ['6.6.0', '7.0.0', '8.0.0', '9.0.0', '9.11.4'];
const PARALLEL = 2;
// A run takes about a minute. An endless loop in the code must not block the matrix.
const LIMIT_MS = 10 * 60_000;
const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : '';
const root = join(import.meta.dirname, '..');

/** @type {{ node: string, mongoose: string, mongo: string }[]} */
const all = [];
for (const mongo of Object.keys(PORTS)) {
  for (const mongoose of MONGOOSE) all.push({ node: '24', mongoose, mongo });
  if (mongo !== '8') continue;
  for (const mongoose of OLDEST) all.push({ node: '24', mongoose, mongo });
  for (const node of NODES.filter((own) => own !== '24')) {
    for (const mongoose of MONGOOSE) all.push({ node, mongoose, mongo });
  }
}
const label = ({ node, mongoose, mongo }) => `node ${node} | mongoose ${mongoose} | mongo ${mongo}`;
const isShort = args.includes('--versions');
const runs = all.filter(
  (run) =>
    only.split(',').some((part) => label(run).includes(part)) &&
    (!isShort || (run.node === '24' && run.mongo === '8')),
);
if (args.includes('--list')) {
  for (const run of runs) console.log(label(run));
  process.exit(0);
}

const nvm = join(process.env.NVM_DIR ?? join(homedir(), '.nvm'), 'versions/node');
const compare = (a, b) => a.localeCompare(b, undefined, { numeric: true });
const nodeBinary = (major) => {
  const found = readdirSync(nvm)
    .filter((name) => name.startsWith(`v${major}.`))
    .sort(compare)
    .pop();
  if (!found) throw new Error(`Node.js ${major} is not installed: nvm install ${major}`);
  return join(nvm, found, 'bin/node');
};

const container = (mongo) => `mtg-matrix-${process.pid}-${mongo}`;
const docker = (...rest) => execFileSync('docker', rest, { stdio: ['ignore', 'pipe', 'pipe'] });
const started = [];
const folders = [];

async function start(mongo) {
  const publish = `127.0.0.1:${PORTS[mongo]}:27017`;
  const options = ['--name', container(mongo), '--tmpfs', '/data/db', '--tmpfs', '/data/configdb'];
  docker('run', '-d', '--rm', ...options, '-p', publish, IMAGES[mongo], '--replSet', 'rs0');
  started.push(container(mongo));
  // A replica set of one server, because transactions need one.
  const initiate =
    "try { rs.status() } catch (e) { rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'localhost:27017' }] }) }; if (!db.hello().isWritablePrimary) quit(1)";
  for (let i = 0; i < 120; i++) {
    try {
      docker('exec', container(mongo), 'mongosh', '--quiet', '--eval', initiate);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`MongoDB ${mongo} did not start`);
}

/** Installs an exact version of Mongoose in a folder of its own, and returns where it is. */
const installed = new Map();
function install(version) {
  if (!installed.has(version)) {
    const folder = mkdtempSync(join(tmpdir(), 'mtg-mongoose-'));
    folders.push(folder);
    writeFileSync(join(folder, 'package.json'), '{ "private": true }');
    const options = ['--ignore-scripts', '--no-audit', '--no-fund'];
    execFileSync('npm', ['install', ...options, `mongoose@${version}`], { cwd: folder });
    installed.set(version, join(folder, 'node_modules/mongoose'));
  }
  return installed.get(version);
}

/** Process groups of the runs: a test runner has worker processes of its own. */
const running = new Set();
const stop = (pid) => {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // It has ended already.
  }
};
const cleanUp = () => {
  for (const pid of running) stop(pid);
  for (const name of started.splice(0)) docker('stop', '-t', '1', name);
};
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanUp();
    process.exit(130);
  });
}

function test(run) {
  const env = {
    ...process.env,
    NO_COLOR: '1',
    MTG_MONGODB_URI: `mongodb://127.0.0.1:${PORTS[run.mongo]}/?directConnection=true`,
    MTG_MONGOOSE: OLDEST.includes(run.mongoose) ? install(run.mongoose) : run.mongoose,
  };
  const vitest = join(root, 'node_modules/vitest/vitest.mjs');
  return new Promise((resolve) => {
    const child = spawn(nodeBinary(run.node), [vitest, 'run'], {
      cwd: root,
      env,
      detached: true, // a process group of its own, see stop()
    });
    running.add(child.pid);
    let output = '';
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      stop(child.pid);
    }, LIMIT_MS);
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child.pid);
      const result = /Tests +(.*)/.exec(output)?.[1] ?? 'no result';
      const summary = late ? `stopped after ${LIMIT_MS / 60_000} minutes` : result;
      const ok = code === 0 && !/failed/.test(summary);
      console.log(`${ok ? 'pass' : 'FAIL'}  ${label(run)}: ${summary}`);
      if (!ok) {
        const lines = output.split('\n').filter((line) => /FAIL|Error/.test(line));
        console.log(lines.slice(0, 12).join('\n'));
      }
      resolve(ok);
    });
  });
}

// One server after the other: all at once would need a lot of memory.
let failed = 0;
try {
  for (const mongo of new Set(runs.map((run) => run.mongo))) {
    await start(mongo);
    const queue = runs.filter((run) => run.mongo === mongo);
    const worker = async () => {
      for (let run = queue.shift(); run; run = queue.shift()) if (!(await test(run))) failed += 1;
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    cleanUp();
  }
} finally {
  cleanUp();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
}
console.log(`${runs.length - failed} of ${runs.length} combinations pass`);
process.exitCode = failed > 0 ? 1 : 0;
