/**
 * A visitor who can write a whole filter as JSON. Each one is sent twice: once
 * while other tenants have rows, and once while they have none. The answers must be the
 * same, or the filter tells something about the rows of the others. MongoDB can
 * calculate an expression on rows that it does not return, and its error shows a value.
 *
 *   MTG_SEED=7 MTG_OPS=20000 npx vitest run visitor
 *
 * No expression here fails on a row of the own tenant: see limit 12 in docs/SECURITY-MODEL.md.
 */
import { expect, it } from 'vitest';
import { createTenancy } from '../src';
import { tamed } from '../src/expressions';
import { createRewriter } from '../src/rewrite';
import { type Lab, open, refused } from './support/mongo';
import { randomFrom } from './support/operations';

/** With 2, it finds the hole that a `_bsontype` in JSON was. */
const SEED = Number(process.env.MTG_SEED ?? 2);
const COUNT = Number(process.env.MTG_OPS ?? 1500);
const SECRET = 'salary-90000';

/** What can stand behind the marker of BSON types in JSON. */
const MARKERS = [
  ...[null, '', 0, false, true, {}, [], 'x', 'ObjectId', 'ObjectID', 'Long', 'Int32', 'Double'],
  ...[
    'Decimal128',
    'Binary',
    'Code',
    'DBRef',
    'Symbol',
    'Timestamp',
    'MinKey',
    'BSONRegExp',
    'Map',
  ],
];

function createVisitor(seed: number) {
  const random = randomFrom(seed);
  const pick = <T>(all: readonly T[]): T => all[Math.floor(random() * all.length)]!;
  /** An object from text, as JSON.parse() makes it: `__proto__` is an ordinary key. */
  const object = (...entries: [string, unknown][]) =>
    JSON.parse(
      `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)}}`,
    );
  const NAMES = [
    'x',
    '_bsontype',
    'toBSON',
    '__proto__',
    'constructor',
    'length',
    '0',
    'id',
    'fields',
  ];

  /** Fails on the rows of others. */
  const failing = () =>
    pick<object>([
      { $toInt: '$secret' },
      { $convert: { input: '$secret', to: 'int' } },
      { $size: '$list' },
      { $divide: [1, '$zero'] },
      { $dateFromString: { dateString: '$date' } },
      { $arrayElemAt: ['$list', 0] },
      { $cond: [{ $eq: ['$secret', SECRET] }, { $toInt: '$secret' }, 1] },
    ]);
  const traps: ((inner: unknown) => unknown)[] = [
    (inner) => object([pick(NAMES), inner]),
    (inner) => object(['_bsontype', pick(MARKERS)], [pick(NAMES), inner]),
    (inner) => object([pick(NAMES), inner], ['_bsontype', pick(MARKERS)]),
    (inner) => object(['toBSON', pick(MARKERS)], ['x', inner]),
    (inner) => object(['$literal', 1], ['x', inner]),
    (inner) => object(['x', { $literal: 1 }], ['y', inner]),
    (inner) => object(['_bsontype', pick(MARKERS)], ...(Object.entries(inner as object) as any)),
  ];
  const ordinary: ((inner: unknown) => unknown)[] = [
    (inner) => [inner],
    (inner) => ({ $eq: [1, inner] }),
    (inner) => ({ $ne: [inner, 1] }),
    (inner) => ({ $and: [true, inner] }),
    (inner) => ({ $and: [{ $gte: ['$n', 0] }, inner, { $type: '$n' }] }),
    (inner) => ({ $or: [false, inner] }),
    (inner) => ({ $not: [inner] }),
    (inner) => ({ $cond: [true, inner, 1] }),
    (inner) => ({ $ifNull: [inner, 1] }),
    (inner) => ({ $in: [1, [inner]] }),
    (inner) => ({ $in: [inner, [1, 2]] }),
    (inner) => ({ $cmp: [inner, 1] }),
    (inner) => ({ $type: inner }),
    (inner) => ({ $isArray: [inner] }),
    (inner) => ({ $let: { vars: { v: inner }, in: '$$v' } }),
    (inner) => ({ $map: { input: [1], in: inner } }),
  ];
  const expression = () => {
    let made: unknown = failing();
    for (let depth = Math.floor(random() * 4); depth >= 0; depth--) {
      made = pick(random() < 0.4 ? traps : ordinary)(made);
    }
    return made;
  };
  const filters: ((of: { $expr: unknown }) => object)[] = [
    (of) => of,
    (of) => ({ _id: { $gte: 0 }, ...of }),
    (of) => ({ n: { $gte: 0 }, ...of }),
    (of) => ({ $and: [{ n: { $gte: 0 } }, of] }),
    (of) => ({ $or: [of, { n: -1 }] }),
    (of) => ({ $or: [{ $and: [of] }, { _id: { $lt: 0 } }] }),
    (of) => ({ $nor: [of] }),
    (of) => object(['_bsontype', pick(MARKERS)], ['$expr', of.$expr]),
    (of) => ({ $and: [object(['_bsontype', pick(MARKERS)], ['$expr', of.$expr])] }),
    (of) => ({ n: object(['_bsontype', pick(MARKERS)], ['$gte', 0]), ...of }),
  ];
  return { filter: () => pick(filters)({ $expr: expression() }), pick };
}

it(`${COUNT} filters say nothing about the rows of others`, { timeout: 3_600_000 }, async () => {
  const tenancy = createTenancy();
  /** The same rows of tenant a, with or without others. */
  const prepare = async (lab: Lab, others: boolean) => {
    const own = { list: [1], zero: 1, date: '2020-01-01' };
    const foreign = { secret: SECRET, list: 'none', zero: 0, date: SECRET };
    const rows = (tenantId: string, first: number, more: object) =>
      [0, 1, 2].map((n) => ({ _id: first + n, tenantId, n, secret: String(n), ...more }));
    const make = async (name: string, isProtected: boolean) => {
      const { Mixed } = lab.m.Schema.Types;
      const more = { secret: Mixed, list: Mixed, zero: Mixed, date: Mixed };
      const schema = new lab.m.Schema({ _id: Number, n: Number, ...more });
      if (isProtected) schema.plugin(tenancy.plugin);
      const collection = lab.db.collection(name);
      await collection.createIndex({ n: 1 });
      if (isProtected) {
        await collection.createIndex({ tenantId: 1 });
        const all = others ? [...rows('b', 10, foreign), ...rows('b', 20, foreign)] : [];
        await collection.insertMany([...all, ...rows('a', 1, own)]);
      } else await collection.insertMany(rows('none', 1, own));
      return lab.m.model(name, schema, name);
    };
    return { Item: await make('items', true), Log: await make('logs', false) };
  };
  const full = await prepare(await open(), true);
  const empty = await prepare(await open(), false);

  const { filter, pick } = createVisitor(SEED);
  const ids = (found: any[]) => found.map((row) => row._id).sort();
  const sorted = { $sort: { n: 1 as const } };
  const uses: Record<string, (models: typeof full, given: any) => Promise<unknown>> = {
    find: async ({ Item }, given) => ids(await Item.find(given).lean()),
    'raw find': async ({ Item }, given) => ids(await Item.collection.find(given).toArray()),
    count: ({ Item }, given) => Item.countDocuments(given).exec(),
    distinct: async ({ Item }, given) => (await Item.distinct('n', given)).sort(),
    update: async ({ Item }, given) =>
      (await Item.updateMany(given, { $set: { seen: 1 } }, { strict: false })).matchedCount,
    match: async ({ Item }, given) => ids(await Item.aggregate([{ $match: given }])),
    'match after sort': async ({ Item }, given) =>
      ids(await Item.aggregate([sorted, { $match: given }])),
    'match after more': async ({ Item }, given) =>
      ids(await Item.aggregate([{ $addFields: { q: 1 } }, sorted, { $match: given }])),
    facet: async ({ Item }, given) =>
      ids((await Item.aggregate([{ $facet: { f: [{ $match: given }] } }]))[0].f),
    union: async ({ Log }, given) =>
      ids(await Log.aggregate([{ $unionWith: 'items' }, { $match: given }])),
    'union inside': async ({ Log }, given) => {
      const $unionWith = { coll: 'items', pipeline: [sorted, { $match: given }] };
      return ids(await Log.aggregate([{ $unionWith }]));
    },
    join: async ({ Log }, given) => {
      const $lookup = { from: 'items', pipeline: [{ $match: given }], as: 'all' };
      return (await Log.aggregate([{ $lookup }])).map((row: any) => ids(row.all));
    },
    'join on a field': async ({ Log }, given) => {
      const on = { localField: 'n', foreignField: 'n' };
      const $lookup = { from: 'items', ...on, pipeline: [{ $match: given }], as: 'all' };
      return (await Log.aggregate([{ $lookup }])).map((row: any) => ids(row.all));
    },
    'match after a join': async ({ Log }, given) => {
      const $lookup = { from: 'items', localField: 'n', foreignField: 'n', as: 'all' };
      const rows = [{ $unwind: '$all' }, { $replaceRoot: { newRoot: '$all' } }];
      return ids(await Log.aggregate([{ $lookup }, ...rows, { $match: given }]));
    },
    graph: async ({ Log }, given) => {
      const on = { startWith: '$n', connectFromField: 'n', connectToField: 'n' };
      const $graphLookup = { from: 'items', ...on, restrictSearchWithMatch: given, as: 'all' };
      return (await Log.aggregate([{ $graphLookup }])).map((row: any) => ids(row.all));
    },
    group: async ({ Item }, given) => {
      const $group = { _id: null, sum: { $sum: '$n' }, count: { $sum: 1 } };
      return Item.aggregate([{ $match: given }, { $group }]);
    },
    hint: async ({ Item }, given) => ids(await Item.find(given).hint({ n: 1 }).lean()),
    'find one and update': async ({ Item }, given) =>
      (await Item.findOneAndUpdate(given, { $set: { zero: 1 } }, { sort: { _id: 1 } }).lean())?._id,
    bulk: async ({ Item }, given) => {
      const updateMany = { filter: given, update: { $set: { zero: 1 } } };
      return (await Item.bulkWrite([{ updateMany }])).matchedCount;
    },
    // Undone, so that the next filters still find rows.
    delete: ({ Item }, given) =>
      undone(Item, async (session) => (await Item.deleteMany(given, { session })).deletedCount),
    upsert: ({ Item }, given) =>
      undone(Item, async (session) => {
        const options = { session, upsert: true };
        const done = await Item.updateOne(given, { $set: { zero: 1 } }, options);
        return [done.matchedCount, done.upsertedCount];
      }),
  };
  const undone = async (Item: any, work: (session: any) => Promise<unknown>) => {
    const session = await Item.db.startSession();
    try {
      session.startTransaction();
      return await work(session);
    } finally {
      if (session.inTransaction()) await session.abortTransaction();
      await session.endSession();
    }
  };
  const answer = async (models: typeof full, use: string, text: string) =>
    tenancy.runAsTenant('a', async () => {
      try {
        return JSON.stringify((await uses[use]!(models, JSON.parse(text))) ?? null);
      } catch (error: any) {
        return `error: ${error.message}`;
      }
    });
  let worked = 0;
  for (let n = 0; n < COUNT; n++) {
    const use = pick(Object.keys(uses));
    const text = JSON.stringify(filter());
    const got = await answer(full, use, text);
    // An error can also quote the filter itself.
    const label = `${use}, seed ${SEED}, number ${n}: ${text}`;
    if (!text.includes(SECRET)) expect(got, label).not.toContain(SECRET);
    expect(got, label).toBe(await answer(empty, use, text));
    if (!got.startsWith('error')) worked++;
  }
  // Otherwise most filters would be wrong in themselves, and the test would show nothing.
  expect(worked).toBeGreaterThan(COUNT / 4);
});

it('a marker of a BSON type in JSON does not hide an expression', async () => {
  const tenancy = createTenancy();
  const lab = await open();
  const schema = new lab.m.Schema({ _id: Number, secret: String });
  schema.plugin(tenancy.plugin);
  const Item = lab.m.model('Item', schema, 'items');
  const collection = lab.db.collection('items');
  await collection.createIndex({ tenantId: 1 });
  const rows = [0, 1, 2, 3].map((n) => ({ _id: n, tenantId: 'b', secret: SECRET }));
  await collection.insertMany([...rows, { _id: 9, tenantId: 'a', secret: '1' }]);
  const $expr = (marker: unknown) => ({
    $eq: [1, { _bsontype: marker, x: { $toInt: '$secret' } }],
  });
  const works: ((given: any) => PromiseLike<unknown>)[] = [
    (given) => Item.find(given),
    (given) => Item.byTenant('a').find(given),
    (given) => Item.countDocuments(given),
    (given) => Item.updateMany(given, { secret: '2' }),
    (given) => Item.aggregate([{ $sort: { _id: 1 } }, { $match: given }]),
  ];
  for (const marker of [null, '', 0, 'ObjectId']) {
    for (const work of works) {
      const given = JSON.parse(JSON.stringify({ _id: { $gte: 0 }, $expr: $expr(marker) }));
      const answer = await tenancy.runAsTenant('a', async () => {
        try {
          return JSON.stringify(await work(given));
        } catch (error: any) {
          return String(error.message);
        }
      });
      expect(answer).not.toContain(SECRET);
      if (marker === null) expect(answer).toMatch(/^(\[\]|0|\{.*"matchedCount":0.*\})$/);
    }
  }
});

/** Processor time in ms, the best of three: other programs on the computer count as little as possible. */
const costOf = (work: () => void) => {
  const runs = [1, 2, 3].map(() => {
    const start = process.cpuUsage();
    work();
    const { user, system } = process.cpuUsage(start);
    return (user + system) / 1000;
  });
  return Math.max(Math.min(...runs), 1);
};

it('the time for a list of conditions does not grow with the square of its length', () => {
  const cost = (length: number) => {
    const $and = Array.from({ length }, (_, i) => ({ $eq: ['$n', i % 2 ? 1 : { $toInt: '1' }] }));
    return costOf(() => tamed({ $expr: { $and } }, true));
  };
  // 16 times the length: about 16 times the time, and 256 times if it grows with the square.
  expect(cost(160_000) / cost(10_000)).toBeLessThan(64);
});

it('a long filter that is nested deeply takes no longer than it should', () => {
  const { equalities } = createRewriter('tenantId');
  const cost = (depth: number) => {
    let filter: any = { $and: Array.from({ length: 100_000 }, () => ({ tenantId: 'a' })) };
    for (let i = 0; i < depth; i++) filter = { $and: [filter] };
    return costOf(() => expect(equalities(filter)).toHaveLength(100_000));
  };
  // It was a copy of the list for every level.
  expect(cost(600) / cost(1)).toBeLessThan(20);
});

it('an object with the marker of a BSON type is no tenant id', async () => {
  for (const idType of ['string', 'objectId'] as const) {
    const tenancy = createTenancy({ idType });
    for (const marker of ['ObjectId', 'ObjectID']) {
      const id: any = { _bsontype: marker, id: 'x' };
      await refused(() => tenancy.runAsTenant(id, () => 1), 'INVALID_TENANT_ID');
    }
  }
});
