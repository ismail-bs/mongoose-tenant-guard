/**
 * Normal code must go on working, and stay fast. Each case was broken once, and
 * found by an outside review that ran the same code with and without the plugin.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTenancy } from '../src';
import { Collations } from '../src/collations';
import { type Lab, QUIET, names, open, refused, uri } from './support/mongo';

const tenancy = createTenancy();
const as = (id: string, work: () => unknown): any => tenancy.runAsTenant(id, work);
let lab: Lab;
let Item: any;

/** The guard learns in the background that a collection has no collation. */
const known = (Model: any, tenant = 'a') =>
  vi.waitFor(async () => {
    const sent = await as(tenant, () => Model.collection.aggregate([]).pipeline);
    expect(sent[0].$match.$and).toHaveLength(1);
  });

beforeAll(async () => {
  lab = await open();
  const schema = new lab.m.Schema({ key: String, name: String, n: Number, tags: [String] });
  schema.plugin(tenancy.plugin);
  Item = lab.m.model('Item', schema);
  await lab.db.createCollection('items');
  await lab.db.collection('items').createIndex({ tenantId: 1, key: 1 }, { unique: true });
});

beforeEach(() => lab.db.collection('items').deleteMany({}));

describe('upserts of the same new key at the same time', () => {
  /** 20 rounds of 20 upserts; each must count. */
  const race = async (Model: any, change: (key: string) => unknown) => {
    for (let round = 0; round < 20; round++) {
      const key = `k${round}`;
      await as('a', () => Promise.all(Array.from({ length: 20 }, () => change(key))));
    }
    const rows = await as('a', () => Model.find().lean());
    expect(rows).toHaveLength(20);
    expect(rows.every((row: any) => row.n === 20 && row.tenantId === 'a')).toBe(true);
  };
  const upsert = { upsert: true };
  const add = { $inc: { n: 1 } };

  it('all succeed', async () => {
    await known(Item);
    await race(Item, (key) => Item.updateOne({ key }, add, upsert));
    await lab.db.collection('items').deleteMany({});
    await race(Item, (key) => Item.findOneAndUpdate({ key }, add, upsert));
    await lab.db.collection('items').deleteMany({});
    await race(Item, (key) =>
      Item.bulkWrite([{ updateOne: { filter: { key }, update: add, ...upsert } }]),
    );
  });

  it('all succeed with a collation, where the guard repeats them', async () => {
    const collation = { locale: 'en', strength: 2 };
    const other = await open();
    const schema = new other.m.Schema({ key: String, n: Number });
    const own = createTenancy();
    schema.plugin(own.plugin);
    await other.db.createCollection('items', { collation });
    await other.db.collection('items').createIndex({ tenantId: 1, key: 1 }, { unique: true });
    const Loose = other.m.model('Item', schema);
    for (let round = 0; round < 20; round++) {
      const work = () => Loose.updateOne({ key: `k${round}` }, add, upsert);
      await own.runAsTenant('a', () => Promise.all(Array.from({ length: 10 }, work)));
    }
    const rows = await own.runAsTenant<any[]>('a', () => Loose.find().lean());
    expect(rows.map((row) => row.n)).toEqual(Array(20).fill(10));
  });

  it('are not repeated in a transaction, which has ended', async () => {
    const other = await open();
    const schema = new other.m.Schema({ key: String, name: String });
    const own = createTenancy();
    schema.plugin(own.plugin);
    await other.db.createCollection('items', { collation: { locale: 'en', strength: 2 } });
    await other.db.collection('items').createIndex({ tenantId: 1, key: 1 }, { unique: true });
    const Loose = other.m.model('Item', schema);
    await own.runAsTenant('a', async () => {
      await Loose.create({ key: 'x' });
      const session = await other.m.startSession();
      session.startTransaction();
      const change = Loose.updateOne({ name: 'n' }, { key: 'x' }, { upsert: true, session });
      await expect(change.exec()).rejects.toMatchObject({ code: 11000 });
      await session.abortTransaction();
      await session.endSession();
    });
  });

  it('a real duplicate is still an error', async () => {
    await as('a', () => Item.create({ key: 'x' }));
    const change = () => Item.updateOne({ name: 'new' }, { $set: { key: 'x' } }, upsert);
    await expect(as('a', change)).rejects.toMatchObject({ code: 11000 });
  });
});

describe('collations are noticed', () => {
  const loose = { locale: 'en', strength: 2 };

  it('in an option, also if the collection has none', async () => {
    await lab.db.collection('items').insertMany([
      { key: '1', name: 'x', tenantId: 'a' },
      { key: '1', name: 'X', tenantId: 'A' },
    ]);
    await known(Item);
    await as('a', async () => {
      expect(names(await Item.find({ name: 'X' }).collation(loose))).toBe('x');
      expect(await Item.countDocuments({ name: 'X' }, { collation: loose })).toBe(1);
      expect(names(await Item.aggregate([{ $match: {} }]).collation(loose))).toBe('x');
      await refused(() => Item.collection.find({}).collation(loose), 'NOT_ALLOWED');
      const update = { $set: { n: 1 } };
      const operation = { updateMany: { filter: {}, update, collation: loose } };
      expect((await Item.bulkWrite([operation])).modifiedCount).toBe(1);
      const byName = {
        updateMany: { ...operation.updateMany, filter: { name: 'X' }, update: { n: 2 } },
      };
      expect((await Item.bulkWrite([byName])).matchedCount).toBe(1);
      expect((await Item.deleteMany({}).collation(loose)).deletedCount).toBe(1);
    });
    expect(await lab.db.collection('items').countDocuments()).toBe(1);
  });

  it('are never trusted: another process can make the collection again', async () => {
    const other = await open();
    const own = createTenancy();
    const schema = new other.m.Schema({ name: String, n: Number });
    schema.plugin(own.plugin);
    const Row = other.m.model('Row', schema);
    const Log = other.m.model('Log', new other.m.Schema({ name: String }));
    await Row.createCollection();
    const run = (work: () => unknown): any => own.runAsTenant('acme', work);
    await vi.waitFor(async () => {
      const sent = await run(() => Row.collection.aggregate([]).pipeline);
      expect(sent[0].$match.$and).toHaveLength(1);
    });
    // Not through this Mongoose, so the guard cannot know.
    await other.db.dropCollection('rows');
    await other.db.createCollection('rows', { collation: loose });
    await other.db.collection('rows').insertMany([
      { name: 'x', tenantId: 'acme' },
      { name: 'X', tenantId: 'ACME' },
    ]);
    await Log.create({ name: 'x' });
    await run(async () => {
      expect(names(await Row.find())).toBe('x');
      expect(names([await Row.findOne({ name: /X/i }).sort('-_id')])).toBe('x');
      expect(await Row.countDocuments()).toBe(1);
      expect(await Row.distinct('name')).toEqual(['x']);
      expect(names(await Row.aggregate([{ $match: {} }]))).toBe('x');
      const join = { from: 'rows', pipeline: [], as: 'all' };
      expect((await Log.aggregate([{ $lookup: join }]))[0].all).toHaveLength(1);
      expect((await Row.updateMany({}, { n: 1 })).modifiedCount).toBe(1);
      const update = { $set: { n: 2 } };
      expect((await Row.bulkWrite([{ updateMany: { filter: {}, update } }])).modifiedCount).toBe(1);
      expect((await Row.findOneAndUpdate({ name: /X/i }, { n: 3 }, { sort: '-_id' })).name).toBe(
        'x',
      );
      expect((await Row.deleteMany({})).deletedCount).toBe(1);
    });
    expect(names(await other.db.collection('rows').find().toArray())).toBe('X');
    // The collation of a join is the one of the collection that asks.
    const from = { from: 'rows', pipeline: [], as: 'all' };
    await vi.waitFor(async () => {
      const sent = await run(() => Log.collection.aggregate([{ $lookup: from }]).pipeline);
      expect(sent[0].$lookup.pipeline[0].$match.$and).toHaveLength(1);
    });
    await other.db.dropCollection('logs');
    await other.db.createCollection('logs', { collation: loose });
    await other.db.collection('logs').insertOne({ name: 'x' });
    const joined = await run(() => Log.aggregate([{ $lookup: from }]));
    expect(joined[0].all).toEqual([]);
  });

  it('are read only from an open connection, and again after it moved', async () => {
    let calls = 0;
    const database = (names: string[]) => ({
      listCollections: () => (calls++, { toArray: async () => names.map((name) => ({ name })) }),
    });
    const connection: any = { readyState: 0, db: database(['a']) };
    const collations = new Collations();
    expect(collations.isExact(connection, 'a')).toBe(false);
    expect(calls).toBe(0);
    connection.readyState = 1;
    expect(collations.isExact(connection, 'a')).toBe(false);
    await new Promise(setImmediate);
    expect(collations.isExact(connection, 'a')).toBe(true);
    expect(calls).toBe(1);
    connection.db = database([]);
    expect(collations.isExact(connection, 'a')).toBe(false);
    connection.db = { listCollections: () => ({ toArray: () => Promise.reject(new Error('no')) }) };
    collations.isExact(connection, 'a');
    await new Promise(setImmediate);
    expect(collations.isExact(connection, 'a')).toBe(false);
  });

  it('of a collection that is made again with one', async () => {
    const other = await open();
    const own = createTenancy();
    const schema = new other.m.Schema({ name: String });
    schema.plugin(own.plugin);
    const Row = other.m.model('Row', schema);
    const find = () => own.runAsTenant('a', () => Row.collection.aggregate([]).pipeline);
    await Row.createCollection();
    await vi.waitFor(async () => {
      expect((await find())[0]!.$match!.$and).toHaveLength(1);
    });
    await own.runForAllTenants('test', () => other.m.connection.dropCollection('rows'));
    await other.m.connection.createCollection('rows', { collation: loose });
    expect((await find())[0]!.$match!.$and).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await find())[0]!.$match!.$and).toHaveLength(2);
    await other.db.collection('rows').insertMany([{ tenantId: 'a' }, { tenantId: 'A' }]);
    expect(await own.runAsTenant('a', () => Row.countDocuments())).toBe(1);
  });
});

describe('speed: MongoDB can use its fast plans', () => {
  beforeAll(() => known(Item));

  it('distinct and count read the index only', async () => {
    const documents = Array.from({ length: 500 }, (_, i) => ({ key: `k${i}`, tenantId: 'a' }));
    await lab.db.collection('items').insertMany(documents);
    const filter = await as('a', () => Item.collection.aggregate([]).pipeline[0].$match);
    const plan = await lab.db.command({
      explain: { distinct: 'items', key: 'key', query: filter },
      verbosity: 'executionStats',
    });
    expect(plan.executionStats.totalDocsExamined).toBe(0);
  });

  it('a join with $expr keeps the equality that finds the rows', async () => {
    const equal = { $eq: ['$key', '$$key'] };
    const risky = { $gt: [{ $size: '$tags' }, 0] };
    const inner = [{ $match: { $expr: { $and: [equal, risky] } } }];
    const join = { from: 'items', let: { key: '$key' }, pipeline: inner, as: 'x' };
    const sent = await as('a', () => Item.collection.aggregate([{ $lookup: join }]).pipeline);
    const { $and } = sent[1].$lookup.pipeline[0].$match.$expr;
    expect($and[0]).toEqual(equal);
    expect($and[1].$cond[1]).toEqual({ $and: [risky] });
    const calm = { $match: { $expr: { $in: ['$key', ['a', 'b']] } } };
    expect(
      (await as('a', () => Item.collection.aggregate([calm]).pipeline))[0].$match.$expr,
    ).toEqual(calm.$match.$expr);
  });

  it('$sort before an expression can still use an index', async () => {
    const risky = { $match: { $expr: { $gt: [{ $size: '$tags' }, 0] } } };
    const pipeline = [{ $match: {} }, { $sort: { key: 1 } }, risky, risky, { $limit: 5 }];
    const sent = await as('a', () => Item.collection.aggregate(pipeline).pipeline);
    const stages = sent.map((stage: object) => Object.keys(stage)[0]);
    expect(stages).toEqual(['$match', '$sort', '$limit', '$match', '$match', '$limit']);
    // In $facet, the documents come from the stages before it.
    const facet = [{ $facet: { x: [risky] } }];
    const inner = await as('a', () => Item.collection.aggregate(facet).pipeline);
    expect(Object.keys(inner[1].$facet.x[0])).toEqual(['$limit']);
  });
});

it('a document whose tenant field is populated can be used', async () => {
  const other = await open();
  const own = createTenancy({ field: 'company', idType: 'objectId' });
  const { Schema } = other.m;
  const Company = other.m.model('Company', new Schema({ name: String }));
  const schema = new Schema({
    name: String,
    company: { type: Schema.Types.ObjectId, ref: 'Company' },
  });
  schema.method('toJSON', function (this: any) {
    return { name: this.name };
  });
  schema.plugin(own.plugin);
  const User = other.m.model('User', schema);
  const [a, b] = await Company.create([{ name: 'a' }, { name: 'b' }]);
  await own.runAsTenant(a._id, async () => {
    const made = await User.create({ name: 'u', company: a });
    made.name = 'v';
    await made.save();
    const user = await User.findOne().populate('company');
    expect(user.company.name).toBe('a');
    expect(JSON.stringify(user)).toBe('{"name":"v"}');
    user.name = 'w';
    await user.save();
    await refused(() => own.runAsTenant(b._id, () => user.save()), 'OTHER_TENANT');
    await user.deleteOne();
    expect(await User.countDocuments()).toBe(0);
  });
});

it('new documents get their _id back, as from the driver', async () => {
  await as('a', async () => {
    const [one, two, three]: any[] = [{ key: '1' }, { key: '2' }, { key: '3' }];
    await Item.collection.insertOne(one);
    const rows = await Item.insertMany([two], { lean: true });
    await Item.collection.insertMany([three]);
    const ids = [one, rows[0], three].map((row) => String(row._id));
    expect((await Item.find()).map((row: any) => row.id).sort()).toEqual(ids.sort());
    const frozen = Object.freeze({ key: '4' });
    await Item.collection.insertOne(frozen);
  });
});

it('a required tenant field is filled in without validation too', async () => {
  const { m, db } = await open();
  const own = createTenancy();
  const schema = new m.Schema({ name: String, tenantId: { type: String, required: true } });
  schema.plugin(own.plugin);
  const Row = m.model('Row', schema);
  await own.runAsTenant('a', async () => {
    const document = new Row({ name: 'x' });
    if (Row.bulkSave) await Row.bulkSave([document]);
    else await document.save();
    expect(document.tenantId).toBe('a');
    const other = new Row({ name: 'y' });
    await other.save({ validateBeforeSave: false });
    expect(other.tenantId).toBe('a');
  });
  expect(await db.collection('rows').countDocuments({ tenantId: 'a' })).toBe(2);
});

it('instances of a class with methods are data', async () => {
  class Input {
    name = 'x';
  }
  // As TypeScript writes classes for old versions of JavaScript: the method can be seen in a loop.
  (Input.prototype as any).check = () => true;
  await as('a', async () => {
    await Item.collection.insertOne(new Input());
    await Item.updateOne({}, { $set: new Input() });
    expect(await Item.aggregate([{ $match: new Input() }])).toHaveLength(1);
  });
  const hidden = Object.create({ tenantId: 'b' });
  await refused(() => as('a', () => Item.collection.insertOne(hidden)), 'INVALID_INPUT');
});

it('a copy of a document from byTenant() stays with its tenant', async () => {
  const document = await Item.byTenant('a').create({ key: '1', name: 'x' });
  if (!document.$clone) return;
  const copy = document.$clone();
  copy.name = 'y';
  await copy.save();
  expect(await lab.db.collection('items').countDocuments({ name: 'y', tenantId: 'a' })).toBe(1);
});

it('an ordinary model does not wait for a protected one on another database', async () => {
  const { m, name } = await open({ connect: false });
  const own = createTenancy();
  const schema = new m.Schema({ name: String });
  schema.plugin(own.plugin);
  m.model('User', schema);
  const other = await m.createConnection(uri(`${name}_o`), QUIET).asPromise();
  const Plain = other.model('User', new m.Schema({ name: String }));
  // Nobody knows where the first one will go.
  await refused(() => Plain.find(), 'NO_TENANT');
  const nowhere = `mongodb://127.0.0.1:1/${name}?serverSelectionTimeoutMS=300`;
  const opening = m.connect(nowhere, QUIET).catch(() => {});
  expect(await Plain.find()).toEqual([]);
  await opening;
  expect(await Plain.find()).toEqual([]);
  // The option counts more than the address.
  const elsewhere = { ...QUIET, dbName: `${name}_o` };
  const byOption = m.connect(nowhere, elsewhere).catch(() => {});
  await refused(() => Plain.find(), 'NO_TENANT');
  await byOption;
  await expect(m.connect('mongodb://x/%zz', QUIET)).rejects.toThrow();
  // The same database as the open one.
  const again = m.connect(nowhere.replace(name, `${name}_o`), QUIET).catch(() => {});
  await refused(() => Plain.find(), 'NO_TENANT');
  await again;
  await refused(() => Plain.find(), 'NO_TENANT');
});
