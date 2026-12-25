/**
 * The guard compared with a tenant filter that is written by hand, on the same
 * Mongoose and the same data.
 *
 *   npm run bench        MongoDB from docker-compose.yml, or MTG_MONGODB_URI
 *
 * 100 tenants with 100 documents each. Both sides take turns, so that a slow
 * moment of the computer hits both. Run it on an idle computer, at least twice.
 * Needs "npm run build". Results of a run are not for the documentation as they
 * are: it gives rounded differences only.
 */
import mongoose from 'mongoose';
import { createTenancy } from 'mongoose-tenant-guard';

const TENANTS = 100;
const EACH = 100;
const WARM_UP = 500;
const ROUNDS = 15;

const uri = new URL(
  process.env.MTG_MONGODB_URI ?? 'mongodb://127.0.0.1:27608/?directConnection=true',
);
uri.pathname = `/mtg_bench_${process.pid}`;
const fields = { name: String, email: String, score: Number, group: Number };
const connect = async () => {
  const instance = new mongoose.Mongoose();
  await instance.connect(uri.href, { autoIndex: false });
  return instance;
};

// Two Mongoose instances: the one by hand has nothing of this package in its way.
const [plain, guarded] = [await connect(), await connect()];
const tenancy = createTenancy();
const schemas = [plain, guarded].map((own, i) => {
  return new own.Schema(i ? fields : { ...fields, tenantId: String });
});
schemas[1].plugin(tenancy.plugin);
const Hand = plain.model('Hand', schemas[0], 'hand');
const Guard = guarded.model('Guard', schemas[1], 'guard');

const rows = Array.from({ length: TENANTS * EACH }, (_, i) => ({
  tenantId: `tenant-${i % TENANTS}`,
  name: `name ${i}`,
  email: `user${Math.floor(i / TENANTS)}@example.com`,
  score: i % 10,
  group: i % 5,
}));
for (const Model of [Hand, Guard]) {
  const collection = plain.connection.db.collection(Model.collection.name);
  await collection.insertMany(rows.map((row) => ({ ...row })));
  await collection.createIndex({ tenantId: 1, email: 1 });
}

const tenantId = 'tenant-7';
const email = 'user42@example.com';
const lookup = (more) => ({ $lookup: { ...more, localField: 'group', foreignField: 'group' } });
const many = (add) => Array.from({ length: 1000 }, (_, i) => ({ name: `new ${i}`, ...add }));
const updates = (add) =>
  Array.from({ length: 1000 }, (_, i) => ({
    updateOne: { filter: { email: `user${i % EACH}@example.com`, ...add }, update: { score: i } },
  }));
/** Name, repetitions in a round, by hand, with the guard. */
const CASES = [
  [
    'findOne, by index',
    300,
    () => Hand.findOne({ tenantId, email }),
    () => Guard.findOne({ email }),
  ],
  ['find, 100 documents', 60, () => Hand.find({ tenantId }), () => Guard.find({})],
  [
    'updateOne',
    200,
    () => Hand.updateOne({ tenantId, email }, { $inc: { score: 1 } }),
    () => Guard.updateOne({ email }, { $inc: { score: 1 } }),
  ],
  [
    'aggregate with $lookup',
    15,
    () =>
      Hand.aggregate([
        { $match: { tenantId } },
        lookup({ from: 'hand', pipeline: [{ $match: { tenantId } }], as: 'all' }),
      ]),
    () => Guard.aggregate([lookup({ from: 'guard', pipeline: [], as: 'all' })]),
  ],
  [
    'insertMany, 1000 documents',
    3,
    () => Hand.insertMany(many({ tenantId: 'other' })),
    () => Guard.byTenant('other').insertMany(many({})),
  ],
  [
    'bulkWrite, 1000 updates',
    3,
    () => Hand.bulkWrite(updates({ tenantId })),
    () => Guard.bulkWrite(updates({})),
  ],
];

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
console.log(`Node.js ${process.version}, Mongoose ${mongoose.version}, median of ${ROUNDS} rounds`);
for (const [name, times, hand, guard] of CASES) {
  const sides = { hand, guard: () => tenancy.runAsTenant(tenantId, guard) };
  const results = { hand: [], guard: [] };
  const warmUp = Math.min(WARM_UP, times * 3);
  for (const run of Object.values(sides)) for (let i = 0; i < warmUp; i++) await run();
  for (let round = 0; round < ROUNDS; round++) {
    const order = round % 2 ? ['hand', 'guard'] : ['guard', 'hand'];
    for (const side of order) {
      const start = performance.now();
      for (let i = 0; i < times; i++) await sides[side]();
      results[side].push((performance.now() - start) / times);
    }
  }
  const [a, b] = [median(results.hand), median(results.guard)];
  const difference = `${b - a >= 0 ? '+' : ''}${((b - a) * 1000).toFixed(0)} µs`;
  console.log(
    `${name.padEnd(28)} by hand ${a.toFixed(3)} ms   guard ${b.toFixed(3)} ms   ${difference} (${((b / a - 1) * 100).toFixed(0)}%)`,
  );
}
await plain.connection.db.dropDatabase();
await Promise.all([plain.disconnect(), guarded.disconnect()]);
