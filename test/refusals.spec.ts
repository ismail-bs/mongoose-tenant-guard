/**
 * A refused operation is an error for its caller, never one that ends the
 * process. In Mongoose 6 to 8, cursors call the collection in a callback where
 * nobody catches an error: one bad request would stop the server for everybody.
 *
 * Without the guard for that, these tests never end, and Vitest reports the
 * uncaught error.
 */
import { once } from 'node:events';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTenancy, TenantError } from '../src';
import { type Lab, MAJOR, open, refused } from './support/mongo';

const tenancy = createTenancy();
const as = (id: string, work: () => unknown): any => tenancy.runAsTenant(id, work);
let lab: Lab;
let Item: any;
let Plain: any;

function models({ m }: Lab) {
  const schema = new m.Schema({ name: String });
  schema.plugin(tenancy.plugin);
  return {
    Item: m.model('Item', schema),
    Plain: m.model('Plain', new m.Schema({ name: String }), 'plain'),
  };
}

beforeAll(async () => {
  lab = await open();
  ({ Item, Plain } = models(lab));
  await lab.db.collection('items').insertMany([
    { tenantId: 'a', name: 'A' },
    { tenantId: 'b', name: 'B' },
  ]);
  await lab.db.collection('plain').insertOne({ name: 'P' });
});

/** Deeper than the stack, in a form that the check follows. */
function deep(): any {
  let filter: any = { name: 'A' };
  for (let i = 0; i < 30_000; i++) filter = { $and: [filter] };
  return filter;
}

async function readAll(cursor: any) {
  const found = [];
  for await (const document of cursor) found.push(document);
  return found;
}

/** The ways to read an aggregation of Mongoose. */
const READERS: Record<string, (aggregate: any) => Promise<unknown>> = {
  await: async (aggregate) => await aggregate,
  'for await': (aggregate) => readAll(aggregate),
  'cursor, for await': (aggregate) => readAll(aggregate.cursor()),
  'cursor, next()': (aggregate) => aggregate.cursor().next(),
  'cursor, eachAsync()': (aggregate) => aggregate.cursor().eachAsync(() => undefined),
  'cursor, as a stream': async (aggregate) => {
    const stream = aggregate.cursor();
    stream.resume();
    await once(stream, 'end'); // Rejects with an error of the stream.
  },
};

describe.each(Object.entries(READERS))('aggregate(), %s', (_name, read) => {
  it('gives the error to the caller, and goes on', async () => {
    const pipelines: [any, string][] = [
      [[{ $match: { $where: '1' } }], 'NOT_ALLOWED'],
      [[{ $out: 'x' }], 'NOT_ALLOWED'],
      [[{ $lookup: { from: 'secret', pipeline: [], as: 'x' } }], 'UNDECLARED_COLLECTION'],
      [[{ $match: deep() }], 'INVALID_INPUT'],
    ];
    for (const [pipeline, code] of pipelines) {
      const error = await refused(() => as('a', () => read(Item.aggregate(pipeline))));
      expect(error.code).toBe(code);
    }
    await refused(() => read(Item.aggregate([{ $match: {} }])), 'NO_TENANT');
    // An ordinary model that joins a protected one.
    await refused(() => read(Plain.aggregate([{ $unionWith: 'items' }])), 'NO_TENANT');
    await as('a', () => read(Item.aggregate([{ $match: { name: 'A' } }])));
  });
});

it('a value of any depth gives an error to the caller, and never ends the process', async () => {
  // Every step has its own limit, so the depths where a certain one fails first are narrow. Up to here,
  // because Vitest gives the tests a larger stack than a server has.
  for (let depth = 200; depth <= 16_000; depth += 400) {
    const make = () => JSON.parse(`${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`);
    for (const Model of [Item, Plain]) {
      const works = [
        () =>
          Model.aggregate([{ $match: { name: make() } }])
            .cursor()
            .next(),
        () =>
          Model.aggregate([{ $addFields: { x: make() } }])
            .cursor()
            .next(),
        () => Model.collection.aggregate([]).match({ name: make() }).next(),
        () => Model.collection.find({ name: make() }).next(),
        () =>
          Model.find({ $or: [{ m: make() }] }, null, { strictQuery: false })
            .cursor()
            .next(),
      ];
      for (const [n, work] of works.entries()) {
        const failed = await as('a', async () => await work()).then(
          () => false,
          () => true,
        );
        expect(failed, `${Model.modelName}, ${n}, depth ${depth}`).toBe(true);
      }
    }
  }
}, 60_000);

it('the cursor of the collection behaves like one', async () => {
  const cursor = () => as('a', () => [Item.collection.aggregate([{ $out: 'x' }])]);
  const make = async () => (await cursor())[0];
  for (const name of ['next', 'tryNext', 'hasNext', 'toArray', 'explain']) {
    const failed = await make();
    await refused(() => failed[name](), 'NOT_ALLOWED');
  }
  const uses: ((failed: any) => unknown)[] = [
    (failed) => failed.forEach(() => undefined),
    (failed) => readAll(failed),
    (failed) => failed.match({}).batchSize(5).clone().toArray(),
    (failed) => readAll(failed.stream()),
  ];
  for (const use of uses) {
    const failed = await make();
    await refused(() => use(failed), 'NOT_ALLOWED');
  }
  await (await make()).close();
});

it('the cursor is closed after the error, like one of the driver', async () => {
  // The same with a pipeline that MongoDB refuses, on a collection without the guard.
  const make: Record<string, () => Promise<any>> = {
    guard: async () => (await as('a', () => [Item.collection.aggregate([{ $out: 'x' }])]))[0],
    driver: async () => lab.db.collection('plain').aggregate([{ $unknown: 1 }]),
  };
  const isError = (work: Promise<unknown>) =>
    work.then(
      () => false,
      () => true,
    );
  for (const [name, cursor] of Object.entries(make)) {
    const ends = { next: null, tryNext: null, hasNext: false, toArray: [] };
    for (const [method, end] of Object.entries(ends)) {
      const own = await cursor();
      const closed = once(own, 'close');
      expect(await isError(own[method]()), `${name} ${method}`).toBe(true);
      await closed;
      expect(own.closed).toBe(true);
      expect(await isError(own.clone()[method]()), `${name} ${method}, clone`).toBe(true);
      // Older drivers give errors of their own when a closed cursor is read again.
      if (name === 'driver') continue;
      expect(await own[method](), `${name} ${method}, again`).toEqual(end);
      own.rewind();
      expect(await isError(own[method]()), `${name} ${method}, rewound`).toBe(true);
    }
    // These loops must come to an end.
    const own = await cursor();
    while (!own.closed) await own.next().catch(() => undefined);
    const other = await cursor();
    while (await other.hasNext().catch(() => true));
    const parallel = await cursor();
    const reads = [parallel.next(), parallel.next(), parallel.next()];
    const failed = (await Promise.allSettled(reads)).filter(({ status }) => status === 'rejected');
    // Older drivers let only the first one fail.
    if (name === 'guard') expect(failed).toHaveLength(3);
  }
});

it('the cursor of find() too, and a filter that is too deep', async () => {
  await refused(() => as('a', () => readAll(Item.find({ $where: '1' }).cursor())));
  await refused(() => readAll(Item.find().cursor()), 'NO_TENANT');
  const calls = [
    () => Item.collection.find(deep()).toArray(),
    () => Item.collection.updateOne(deep(), { $set: { name: 'x' } }),
    () => Item.collection.deleteMany(deep()),
    () => Item.collection.aggregate([{ $match: deep() }]).toArray(),
  ];
  for (const call of calls) await refused(() => as('a', call), 'INVALID_INPUT');
  expect(await lab.db.collection('items').countDocuments()).toBe(2);
});

it('before connecting', async () => {
  const late = await open({ connect: false });
  const own = models(late);
  const pipeline = [{ $match: { $where: '1' } }];
  const waiting = [
    as('a', () => readAll(own.Item.aggregate(pipeline).cursor())),
    as('a', () => own.Item.aggregate(pipeline)),
    readAll(own.Item.aggregate([{ $match: {} }]).cursor()),
  ].map((work) =>
    work.then(
      () => 'no error',
      (error: unknown) => error instanceof TenantError,
    ),
  );
  await late.connect();
  expect(await Promise.all(waiting)).toEqual([true, true, true]);
});

it.runIf(MAJOR === 6)('callbacks get the error', async () => {
  const pipeline = [{ $match: deep() }];
  const error = await new Promise<any>((resolve) => {
    void as('a', () => void Item.aggregate(pipeline).exec(resolve));
  });
  expect(error.code).toBe('INVALID_INPUT');
  const cursor = (await as('a', () => [Item.collection.aggregate([{ $out: 'x' }])]))[0];
  for (const name of ['next', 'toArray', 'explain']) {
    const failed = cursor.clone();
    expect((await new Promise<any>((resolve) => failed[name](resolve))).code).toBe('NOT_ALLOWED');
  }
  expect((await new Promise<any>((resolve) => cursor.forEach(() => undefined, resolve))).code).toBe(
    'NOT_ALLOWED',
  );
  await new Promise<void>((resolve) => cursor.close(resolve));
  expect(
    await new Promise((resolve) => cursor.next((_: unknown, end: unknown) => resolve(end))),
  ).toBe(null);
});
