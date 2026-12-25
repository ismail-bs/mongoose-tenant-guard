/**
 * Ways past the check that the MongoDB driver offers: options, cursors that are
 * changed later, other databases, and connections that move. Found by an outside review.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import { type Lab, MAJOR, QUIET, names, open, refused, uri } from './support/mongo';

const tenancy = createTenancy();
const asA = (work: () => unknown): any => tenancy.runAsTenant('a', work);
let lab: Lab;
let Item: any;
let Log: any;
let items: any;
const STORED = 'A1/a,B1/b';

/** Everything in the protected collection, read past the guard. */
const stored = async () =>
  (await items.find().toArray())
    .map((row: any) => `${row.name}/${row.tenantId}`)
    .sort()
    .join();

beforeAll(async () => {
  lab = await open();
  const schema = new lab.m.Schema({ name: String, at: Date });
  schema.plugin(tenancy.plugin);
  Item = lab.m.model('Item', schema);
  Log = lab.m.model('Log', new lab.m.Schema({ name: String }, { strict: false }));
  items = lab.db.collection('items');
});

beforeEach(async () => {
  await items.deleteMany({});
  await items.insertMany([
    { name: 'A1', tenantId: 'a' },
    { name: 'B1', tenantId: 'b' },
  ]);
  await lab.db.collection('logs').deleteMany({});
  await lab.db.collection('logs').insertOne({ name: 'L1' });
});

describe('the option "out"', () => {
  it('of a tenant is refused', async () => {
    const match = [{ $match: {} }];
    await refused(() => asA(() => Item.countDocuments({}, { out: 'items' })), 'NOT_ALLOWED');
    await refused(() => asA(() => Item.aggregate(match).option({ out: 'items' })), 'NOT_ALLOWED');
    await refused(
      () => asA(() => Item.collection.aggregate([], { out: 'x' }).toArray()),
      'NOT_ALLOWED',
    );
    expect(await stored()).toBe(STORED);
  });

  it('of an ordinary model cannot name a protected collection', async () => {
    const match = [{ $match: {} }];
    await refused(() => Log.countDocuments({}, { out: 'items' }), 'NOT_ALLOWED');
    await refused(() => Log.aggregate(match).option({ out: 'items' }), 'NOT_ALLOWED');
    expect(await stored()).toBe(STORED);
    await Log.aggregate(match).option({ out: 'copies' });
    expect(await lab.db.collection('copies').countDocuments()).toBe(1);
  });
});

describe('other options', () => {
  it('"upsert" is read once', async () => {
    let reads = 0;
    const options = {
      get upsert() {
        return reads++ > 0;
      },
    };
    await asA(() =>
      Item.collection.updateOne({ _id: { $in: [] } }, { $set: { name: 'x' } }, options),
    );
    expect(await stored()).toBe(STORED);
  });

  it('an object that changes while it is read is refused', async () => {
    let reads = 0;
    const filter = {
      get toBSON() {
        return reads++ > 0 ? () => ({}) : undefined;
      },
    };
    await refused(() => asA(() => Item.collection.find(filter).toArray()), 'INVALID_INPUT');
    expect(reads).toBeGreaterThan(1);
  });

  it('are not changed, and still work', async () => {
    const options = Object.freeze({ projection: { name: 1, _id: 0 } });
    const rows = await asA(() => Item.collection.find({}, options).toArray());
    expect(rows).toEqual([{ name: 'A1' }]);
  });
});

describe('a cursor that is changed after the check', () => {
  it('find: the filter stays', async () => {
    await asA(async () => {
      const make = () => Item.collection.find({});
      await refused(() => make().filter({}), 'NOT_ALLOWED');
      await refused(() => make().addQueryModifier('$query', {}), 'NOT_ALLOWED');
      await refused(() => make().clone().filter({}), 'NOT_ALLOWED');
      const cursor = make();
      expect(() => {
        cursor.cursorFilter = {};
        cursor.cursorFilter.$and.length = 0;
      }).toThrow(TypeError);
      expect(names(await cursor.toArray())).toBe('A1');
      expect(names(await make().limit(5).sort({ name: 1 }).clone().toArray())).toBe('A1');
    });
  });

  it('find: also the one inside a Mongoose cursor', async () => {
    await asA(async () => {
      const cursor = Item.find({}).cursor();
      if (!cursor.cursor) await new Promise((resolve) => cursor.once('cursor', resolve));
      await refused(() => cursor.cursor.addQueryModifier('$query', {}), 'NOT_ALLOWED');
      expect(names([await cursor.next()])).toBe('A1');
      expect(await cursor.next()).toBeNull();
    });
  });

  it('aggregate: the pipeline cannot be changed from outside', async () => {
    await asA(async () => {
      const cursor = Item.collection.aggregate([]);
      expect(() => cursor.pipeline.shift()).toThrow(TypeError);
      expect(() => cursor.pipeline.push({ $unionWith: 'items' })).toThrow(TypeError);
      expect(names(await cursor.toArray())).toBe('A1');
    });
  });

  it('aggregate: stages that are added are checked, and work', async () => {
    const reading = [
      (cursor: any) => cursor.lookup({ from: 'items', pipeline: [], as: 'x' }),
      (cursor: any) => cursor.out('items'),
      (cursor: any) => cursor.clone().out('items'),
      ...(Log.collection.aggregate([]).addStage // Not in the first drivers of Mongoose 8.
        ? [(cursor: any) => cursor.addStage({ $unionWith: 'items' })]
        : []),
    ];
    for (const change of reading) {
      await refused(() => change(Log.collection.aggregate([])));
      await refused(() => asA(() => change(Log.collection.aggregate([]))), 'NOT_ALLOWED');
      await refused(() => asA(() => change(Item.collection.aggregate([]))), 'NOT_ALLOWED');
    }
    expect(await stored()).toBe(STORED);

    const more = (cursor: any) =>
      cursor
        .match({ name: { $ne: 'x' } })
        .sort({ name: 1 })
        .limit(9)
        .project({ _id: 0, name: 1 });
    expect(await asA(() => more(Item.collection.aggregate([])).toArray())).toEqual([
      { name: 'A1' },
    ]);
    expect(await more(Log.collection.aggregate([])).toArray()).toEqual([{ name: 'L1' }]);
    expect(await more(Log.collection.aggregate([]).clone()).clone().toArray()).toHaveLength(1);
    const cursor = more(Log.collection.aggregate([]));
    expect(cursor.pipeline).toHaveLength(4);
  });
});

it('a cursor does not read its options again', async () => {
  const cursor = Log.collection.aggregate([]);
  if (!('aggregateOptions' in cursor)) return; // Mongoose 6 and 7
  expect(() => (cursor.aggregateOptions.out = 'items')).toThrow(TypeError);
  expect(() => (cursor.aggregateOptions = { out: 'items' })).toThrow(TypeError);
  expect(await cursor.maxTimeMS(5000).batchSize(5).toArray()).toHaveLength(1);
  expect(await stored()).toBe(STORED);
});

describe('connection.createCollection()', () => {
  /** MongoDB 6 does not create a collection that exists; 7 and later say nothing. */
  const recreate = async (create: () => Promise<any>) => {
    const items = lab.db.collection('items');
    const rows = await items.find().toArray();
    await items.drop();
    const collection = await create();
    await items.insertMany(rows);
    return collection;
  };

  it('gives a guarded collection, also if it exists', async () => {
    const { connection } = lab.m;
    let collection = await recreate(() => connection.createCollection('items'));
    const { version } = await lab.db.admin().serverInfo();
    if (parseInt(version) > 6) collection = await connection.createCollection('items');
    await refused(() => collection.find({}).toArray(), 'NO_TENANT');
    await refused(() => collection.deleteMany({}), 'NO_TENANT');
    expect(names(await asA(() => collection.find({}).toArray()))).toBe('A1');
    const fresh = await connection.createCollection('fresh', { capped: true, size: 4096 });
    expect(fresh.collectionName ?? fresh.name).toBe('fresh');
    expect(await fresh.isCapped()).toBe(true);
    const join = [{ $lookup: { from: 'items', pipeline: [], as: 'x' } }];
    await fresh.insertOne({ name: 'F' });
    await refused(() => fresh.aggregate(join).toArray(), 'NO_TENANT');
  });

  it('makes no view on protected data, unless its model is protected', async () => {
    const { connection } = lab.m;
    const views = [
      { viewOn: 'items', pipeline: [] },
      { viewOn: 'items' },
      { viewOn: 'logs', pipeline: [{ $unionWith: 'items' }] },
    ];
    for (const options of views) {
      await refused(() => connection.createCollection('open', options), 'NO_TENANT');
      await refused(() => asA(() => connection.createCollection('open', options)), 'NOT_ALLOWED');
    }
    await connection.createCollection('logview', { viewOn: 'logs', pipeline: [] });
    const schema = new lab.m.Schema({ name: String }, { autoCreate: false });
    schema.plugin(tenancy.plugin);
    const View = lab.m.model('View', schema, 'itemview');
    await connection.createCollection('itemview', views[0]);
    expect(names(await asA(() => View.find()))).toBe('A1');
  });

  it.runIf(MAJOR === 6)('takes a callback (Mongoose 6)', async () => {
    const { connection } = lab.m;
    const create = () =>
      new Promise((resolve, reject) =>
        connection.createCollection('items', {}, (error: any, result: any) =>
          error ? reject(error) : resolve(result),
        ),
      );
    const collection = await recreate(create);
    await refused(() => collection.find({}).toArray(), 'NO_TENANT');
    await refused(
      () =>
        new Promise((resolve, reject) =>
          connection.createCollection('v', { viewOn: 'items' }, (error: any) =>
            error ? reject(error) : resolve(1),
          ),
        ),
      'NO_TENANT',
    );
  });
});

describe('from an ordinary collection into a protected one', () => {
  it('rename() and mapReduce() are refused', async () => {
    await refused(() => Log.collection.rename('items', { dropTarget: true }), 'NOT_ALLOWED');
    if (MAJOR === 6) {
      for (const out of ['items', { merge: 'items' }, { replace: 'items', db: lab.name }]) {
        const job = { map: 'function () { emit(1, 1) }', reduce: 'function () { return 1 }', out };
        await refused(() => Log.mapReduce(job), 'NOT_ALLOWED');
      }
      const { results } = await Log.mapReduce({
        map: 'function () { emit(1, 1) }',
        reduce: 'function () { return 1 }',
      });
      expect(results).toHaveLength(1);
    }
    expect(await stored()).toBe(STORED);
  });

  it('$merge and $out from another database are refused', async () => {
    const other = await lab.m.createConnection(uri(`${lab.name}_o`), QUIET).asPromise();
    const Far = other.model('Far', new lab.m.Schema({ name: String }));
    await Far.create({ name: 'F1' });
    const target = { db: lab.name, coll: 'items' };
    for (const stage of [{ $merge: { into: target } }, { $out: target }]) {
      await refused(() => Far.aggregate([{ $match: {} }, stage]), 'NOT_ALLOWED');
    }
    expect(await stored()).toBe(STORED);
    // The same name in the own database is another collection.
    const near = { db: other.name, coll: 'items' };
    await Far.aggregate([{ $match: {} }, { $merge: { into: near } }]);
    expect(await other.db.collection('items').countDocuments()).toBe(1);

    // The driver runs some commands in the database of an option.
    const Same = other.model('Same', new lab.m.Schema({ name: String }), 'items');
    const options = { dbName: lab.name };
    await refused(() => Same.collection.distinct('name', {}, options), 'NOT_ALLOWED');
    await refused(() => Same.collection.findOneAndDelete({}, options), 'NOT_ALLOWED');
    await refused(() => Same.collection.drop(options), 'NOT_ALLOWED');
    await refused(() => Same.collection.find({}).count(options), 'NOT_ALLOWED');
    await refused(() => Same.collection.find({}).clone().count(options), 'NOT_ALLOWED');
    await refused(() => asA(() => Item.collection.find({}).count(options)), 'NOT_ALLOWED');
    expect(await Same.collection.find({}).count({ limit: 5 })).toBe(1);
    expect(await Same.collection.find({}).count()).toBe(1);
    await refused(() => other.dropCollection('items', options), 'NO_TENANT');
    await refused(() => asA(() => Item.collection.distinct('name', {}, options)), 'NOT_ALLOWED');
    expect(await Same.collection.distinct('name', {})).toEqual(['F1']);
    expect(await stored()).toBe(STORED);
    await other.dropCollection('items');
    await other.db.dropDatabase();
  });

  it('the internal collection of a time series is protected', async () => {
    const schema = new lab.m.Schema(
      { at: Date, value: Number },
      { timeseries: { timeField: 'at', metaField: 'tenantId' }, autoCreate: false },
    );
    schema.plugin(tenancy.plugin);
    const Metric = lab.m.model('Metric', schema);
    await Metric.createCollection();
    await asA(() => Metric.create({ at: new Date(0), value: 1 }));
    const buckets = lab.m.connection.collection('system.buckets.metrics');
    await refused(() => buckets.find({}).toArray(), 'NO_TENANT');
    expect(await asA(() => Metric.find())).toHaveLength(1);
    expect(await tenancy.byTenant(Metric, 'b').find()).toHaveLength(0);
  });
});

it('a connection that is opened again elsewhere is protected from the start', async () => {
  const first = `${lab.name}_m`;
  const connection = lab.m.createConnection(uri(first), QUIET);
  await connection.asPromise();
  await connection.close();
  // Mongoose 6 and 7 keep such a call until the connection is open, wherever that is.
  const Early = connection.model('Early', new lab.m.Schema({ name: String }), 'items');
  await refused(() => Early.find(), 'NO_TENANT');
  const opening = connection.openUri(uri(lab.name), QUIET);
  const Late = connection.model('Late', new lab.m.Schema({ name: String }), 'items');
  await refused(() => connection.dropCollection('items'), 'NO_TENANT');
  await refused(() => connection.dropDatabase(), 'NO_TENANT');
  await refused(() => Late.find(), 'NO_TENANT');
  await refused(() => Late.deleteMany({}), 'NO_TENANT');
  await opening;
  await refused(() => Late.find(), 'NO_TENANT');
  expect(await stored()).toBe(STORED);
});

it('a connection that could not be opened again is not where it was', async () => {
  const connection = await lab.m.createConnection(uri(`${lab.name}_f`), QUIET).asPromise();
  await connection.close();
  const nowhere = 'mongodb://127.0.0.1:1/x?serverSelectionTimeoutMS=50';
  await connection.openUri(nowhere, QUIET).catch(() => {});
  const Late = connection.model('Late', new lab.m.Schema({ name: String }), 'items');
  await refused(() => Late.find(), 'NO_TENANT');
  await refused(() => Late.deleteMany({}), 'NO_TENANT');
  await connection.close();
});

it('a database stays protected after its connection has moved', async () => {
  const schema = new lab.m.Schema({ name: String });
  schema.plugin(tenancy.plugin);
  const [first, second] = [`${lab.name}_3`, `${lab.name}_4`];
  const early = await lab.m.createConnection(uri(first), QUIET).asPromise();
  const late = lab.m.createConnection();
  for (const moving of [early, late]) moving.model('Left', schema, `left${moving.id}`);
  await late.openUri(uri(first), QUIET);
  for (const moving of [early, late]) {
    await moving.close(); // Nobody has used the collection yet.
    await moving.openUri(uri(second), QUIET);
  }
  const other = await lab.m.createConnection(uri(first), QUIET).asPromise();
  for (const { id } of [early, late]) {
    const Plain = other.model(`Plain${id}`, new lab.m.Schema({ name: String }), `left${id}`);
    await refused(() => Plain.find(), 'NO_TENANT');
  }
});

it('while a protected connection moves, others are protected too', async () => {
  const schema = new lab.m.Schema({ name: String });
  schema.plugin(tenancy.plugin);
  const moving = await lab.m.createConnection(uri(`${lab.name}_1`), QUIET).asPromise();
  const other = await lab.m.createConnection(uri(`${lab.name}_2`), QUIET).asPromise();
  moving.model('Moving', schema, 'moving');
  const Plain = other.model('Plain', new lab.m.Schema({ name: String }), 'moving');
  expect(await Plain.find()).toEqual([]); // Another database.
  await moving.close();
  const opening = moving.openUri(uri(`${lab.name}_2`), QUIET);
  await refused(() => Plain.find(), 'NO_TENANT');
  await opening;
  await refused(() => Plain.find(), 'NO_TENANT');
});

describe('runForAllTenants()', () => {
  const forAll = (work: () => unknown): any => tenancy.runForAllTenants('test', work);
  const upsert = { upsert: true };

  it('an upsert needs a tenant', async () => {
    const name = 'new';
    const update = { $set: { score: 1 } };
    await refused(() => forAll(() => Item.updateOne({ name }, update, upsert)), 'NO_TENANT');
    await refused(() => forAll(() => Item.findOneAndUpdate({ name }, update, upsert)), 'NO_TENANT');
    await refused(
      () => forAll(() => Item.bulkWrite([{ updateOne: { filter: { name }, update, ...upsert } }])),
      'NO_TENANT',
    );
    await refused(
      () => forAll(() => Item.collection.updateOne({ name }, [{ $set: { name } }], upsert)),
      'NO_TENANT',
    );
    expect(await stored()).toBe(STORED);
  });

  it('an upsert with a tenant stores it, also if the filter cannot match', async () => {
    const never = { _id: { $in: [] } };
    await forAll(async () => {
      await Item.updateOne({ name: 'N1', tenantId: 'a' }, { $set: { name: 'N1' } }, upsert);
      await Item.updateOne({ ...never, tenantId: 'a' }, { $set: { name: 'N2' } }, upsert);
      await Item.updateOne({ name: 'N3' }, { $setOnInsert: { tenantId: 'b' } }, upsert);
      await Item.collection.updateOne({ name: 'N4' }, { $set: { tenantId: 'b' } }, upsert);
      const pipeline = [{ $set: { name: 'N5' } }];
      await Item.collection.updateOne({ name: 'N5', tenantId: 'a' }, pipeline, upsert);
      const seven = [{ $set: { name: 'N7' } }];
      await Item.collection.updateOne({ ...never, tenantId: 'b' }, seven, upsert);
      for (const wrong of [5, '', ['b'], null]) {
        const stages = [{ $set: { tenantId: wrong } }, { $unset: 'name' }];
        await Item.collection.updateOne({ name: `W${wrong}`, tenantId: 'a' }, stages, upsert);
      }
      expect(await items.countDocuments({ name: null, tenantId: 'a' })).toBe(4);
      await items.deleteMany({ name: null });
      const update = { $set: { name: 'N6' } };
      await Item.bulkWrite([
        { updateOne: { filter: { ...never, tenantId: 'a' }, update, ...upsert } },
      ]);
    });
    expect(await stored()).toBe('A1/a,B1/b,N1/a,N2/a,N3/b,N4/b,N5/a,N6/a,N7/b');
  });
});
