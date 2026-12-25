/**
 * MongoDB may calculate an expression of a filter for rows of other tenants before
 * it looks at the tenant. If that fails, the error shows their values, or at least
 * that such a row exists. Found by an outside review.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import { isCalmFilter } from '../src/expressions';
import { type Lab, names, open, refused } from './support/mongo';

const tenancy = createTenancy();
const as = (id: string, work: () => unknown): any => tenancy.runAsTenant(id, work);
let lab: Lab;
let Item: any;
let Log: any;

/** Fails for every row whose name is not a number: only for the row of tenant b. */
const toNumber = (path = '$name') => ({ $eq: [{ $toInt: path }, 1] });
const early = (path?: string) => ({ $or: [{ $expr: toNumber(path) }, { score: -1 }] });

beforeAll(async () => {
  lab = await open();
  const schema = new lab.m.Schema({ name: String, score: Number, friend: String });
  schema.plugin(tenancy.plugin);
  Item = lab.m.model('Item', schema);
  Log = lab.m.model('Log', new lab.m.Schema({ name: String, score: Number }));
  await lab.db.collection('items').insertMany([
    { name: '1', score: 1, tenantId: 'a' },
    { name: 'SECRET', score: 1, tenantId: 'b' },
    { name: 'SECRET', score: 1, tenantId: 'A' },
    // Looking at the tenant may not fail either.
    { name: 'SECRET', score: 1, tenantId: 5 },
    { name: 'SECRET', score: 1, tenantId: { a: 1 } },
    { name: 'SECRET', score: 1 },
  ]);
  await lab.db.collection('logs').insertOne({ name: '1', score: 1 });
});

/** The test is worth nothing if the expression does not fail without the guard. */
it('fails without the guard', async () => {
  const filter = { $and: [{ tenantId: 'a' }], ...early() };
  await expect(lab.db.collection('items').find(filter).toArray()).rejects.toThrow('SECRET');
});

describe.each(['without an index', 'with indexes'])('%s', (kind) => {
  beforeAll(async () => {
    if (kind === 'without an index') return;
    await lab.db.collection('items').createIndex({ tenantId: 1 });
    await lab.db.collection('items').createIndex({ score: 1 });
  });

  it('filters', async () => {
    const filters = [
      early(),
      { $expr: toNumber() },
      { score: 1, ...early() },
      { $and: [early()] },
      { $or: [{ $and: [{ $or: [{ $expr: toNumber() }] }] }] },
      { $nor: [{ $expr: { $eq: [{ $toInt: '$name' }, 2] } }] },
    ];
    for (const filter of filters) {
      expect(names(await as('a', () => Item.find(filter)))).toBe('1');
      expect(await as('a', () => Item.countDocuments(filter))).toBe(1);
      expect(names(await as('a', () => Item.find(filter).hint({ $natural: 1 })))).toBe('1');
      // Collations treat "a" and "A" as equal.
      const loose = { locale: 'en', strength: 2 };
      expect(names(await as('a', () => Item.find(filter).collation(loose)))).toBe('1');
      expect(await as('a', () => Item.updateMany(filter, { friend: 'x' }))).toMatchObject({
        matchedCount: 1,
      });
    }
    expect(await as('c', () => Item.deleteMany(early()))).toMatchObject({ deletedCount: 0 });
  });

  it('pipelines, also a $match that MongoDB moves forward', async () => {
    const pipelines = [
      [{ $match: early() }],
      [{ $match: {} }, { $match: early() }],
      [{ $project: { other: '$name' } }, { $match: early('$other') }],
      [{ $sort: { score: 1 } }, { $addFields: { other: '$name' } }, { $match: early('$other') }],
      [{ $unionWith: 'items' }, { $match: early() }],
      [{ $facet: { rows: [{ $match: early() }] } }, { $unwind: '$rows' }],
      [
        { $lookup: { from: 'items', localField: 'score', foreignField: 'score', as: 'j' } },
        { $unwind: '$j' },
        { $match: early('$j.name') },
      ],
      [{ $graphLookup: graph() }, { $unwind: '$j' }],
    ];
    for (const pipeline of pipelines) {
      expect((await as('a', () => Item.aggregate(pipeline))).length).toBeGreaterThan(0);
    }
    for (const pipeline of pipelines.slice(4).filter((_, i) => i !== 1)) {
      expect((await as('a', () => Log.aggregate(pipeline))).length).toBeGreaterThan(0);
    }
  });
});

const graph = () => ({
  from: 'items',
  startWith: '$score',
  connectFromField: 'none',
  connectToField: 'score',
  restrictSearchWithMatch: early(),
  as: 'j',
});

it('a stage with such an expression cannot be added to a cursor later', async () => {
  await refused(
    () => as('a', () => Item.collection.aggregate([]).match(early()).toArray()),
    'NOT_ALLOWED',
  );
  expect(await Log.collection.aggregate([]).match(early()).toArray()).toHaveLength(1);
});

it('$where is refused at every depth, but not on ordinary collections', async () => {
  const $where = 'this.name === "1"';
  for (const filter of [{ $where }, { $or: [{ $where }] }, { $and: [{ $nor: [{ $where }] }] }]) {
    const find = () => as('a', () => Item.collection.find(filter).toArray());
    expect((await refused(find, 'NOT_ALLOWED')).message).toContain('Use $expr instead');
  }
  expect(await Log.collection.find({ $where }).toArray()).toHaveLength(1);
});

it('operators that are not known are refused: some of MongoDB hide an expression', async () => {
  const hidden = { $_internalSchemaXor: [{ $expr: toNumber() }, { score: -1 }] };
  const filters = [
    hidden,
    { $or: [hidden, { score: -1 }] },
    { $future: 1 },
    { name: { $_internalSchemaType: 'string' } },
    { name: { $elemMatch: { a: { $not: { $_internalSchemaEq: 1 } } } } },
  ];
  for (const filter of filters) {
    await refused(() => as('a', () => Item.collection.find(filter).toArray()), 'NOT_ALLOWED');
  }
  // In a later stage, on own rows only.
  const later = [{ $match: {} }, { $match: { $or: [hidden, { score: -1 }] } }];
  expect(await as('a', () => Item.aggregate(later))).toHaveLength(1);
  const known = { $comment: 'x', $jsonSchema: { required: ['name'] }, $alwaysTrue: 1 };
  expect(await as('a', () => Item.collection.find(known).toArray())).toHaveLength(1);
});

it('a first $match with an expression does not slow down the rest of the pipeline', async () => {
  const pipeline = [{ $match: early() }, { $sort: { score: 1 } }];
  const sent = await as('a', () => Item.collection.aggregate(pipeline).pipeline);
  expect(sent).toHaveLength(2);
});

it('a $lookup with let still finds its rows on an index', async () => {
  const collection = lab.db.collection('items');
  await collection.createIndex({ tenantId: 1, name: 1 });
  const pipeline = [
    {
      $lookup: {
        from: 'items',
        let: { wanted: '$name' },
        pipeline: [{ $match: { $expr: { $eq: ['$name', '$$wanted'] } } }],
        as: 'j',
      },
    },
  ];
  let sent: any;
  await as('a', () => {
    sent = Item.collection.aggregate(pipeline).pipeline;
  });
  expect(sent[1].$lookup.pipeline[0].$match.$expr).toEqual({ $eq: ['$name', '$$wanted'] });
  expect(sent.some((stage: any) => '$limit' in stage)).toBe(false);
});

it('what counts as an expression that cannot fail', () => {
  const calm = [
    {},
    null,
    { name: 'x', at: new Date(), pattern: /x/ },
    { $expr: { $and: [{ $eq: ['$a', '$$b'] }, { $not: [{ $gt: ['$a', 1] }] }] } },
    { $expr: { $eq: ['$a', { $literal: { $toInt: 'x' } }] } },
    { $or: [{ $expr: true }] },
  ];
  const others = [
    { $expr: { $in: ['$n', '$tags'] } },
    { $expr: { $toInt: '$a' } },
    { $expr: { $eq: ['$a', { $divide: [1, '$b'] }] } },
    { $expr: { $futureOperator: 1 } },
    { $where: 'x' },
    { $or: [{ $_internalSchemaXor: [] }] },
    { $or: [{ $nor: [{ $expr: { $toInt: '$a' } }] }] },
    { $expr: { toBSON: () => ({ $toInt: '$a' }) } },
    new Map([['$expr', 1]]),
    Object.defineProperty({}, '$expr', { enumerable: true, get: () => true }),
  ];
  for (const filter of calm) expect(isCalmFilter(filter)).toBe(true);
  for (const filter of others) expect(isCalmFilter(filter)).toBe(false);
});
