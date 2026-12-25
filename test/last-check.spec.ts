/**
 * What the last outside review before the first release found: each of these
 * reached data of another tenant, or told something about it.
 */
import { runInNewContext } from 'node:vm';
import mongoose from 'mongoose';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTenancy } from '../src';
import { type Lab, QUIET, open, refused, uri } from './support/mongo';

const tenancy = createTenancy();
const as = (id: string, work: () => unknown): any => tenancy.runAsTenant(id, work);
let lab: Lab;
let Item: any;
let Plain: any;

beforeAll(async () => {
  lab = await open();
  const schema = new lab.m.Schema({ name: String, n: Number });
  schema.plugin(tenancy.plugin);
  Item = lab.m.model('Item', schema);
  lab.m.model('Other', schema.clone(), 'others');
  Plain = lab.m.model('Plain', new lab.m.Schema({ name: String }), 'plain');
  await lab.db.createCollection('items');
});

beforeEach(async () => {
  for (const name of ['items', 'others', 'plain']) await lab.db.collection(name).deleteMany({});
});

describe('an expression that fails never runs on a row of another tenant', () => {
  const isOne = (path: string) => ({
    $match: { $or: [{ $expr: { $eq: [{ $toInt: path }, 1] } }, { nothing: 1 }] },
  });
  const union = { $unionWith: 'others' };
  const join = [{ $lookup: { from: 'others', pipeline: [], as: 'x' } }, { $unwind: '$x' }];
  const more = { $addFields: { q: 1 } };
  const PIPELINES: Record<string, object[]> = {
    'after a union, twice': [more, isOne('$name'), union, isOne('$name')],
    'after two unions': [union, isOne('$name'), union, isOne('$name')],
    'after a join': [more, isOne('$name'), ...join, isOne('$x.name')],
    'after $facet': [{ $facet: { f: [more, isOne('$name')] } }, union, isOne('$name')],
  };

  it.each(Object.entries(PIPELINES))('%s', async (_name, pipeline) => {
    for (const name of ['items', 'plain']) {
      await lab.db.collection(name).insertOne({ tenantId: 'a', name: '1' });
    }
    await lab.db.collection('others').insertMany([
      { tenantId: 'a', name: '1' },
      { tenantId: 'b', name: 'Karim' },
    ]);
    for (const Model of [Item, Plain]) {
      expect((await as('a', () => Model.aggregate(pipeline))).length).toBeGreaterThan(0);
    }
  });
});

it('count() of a cursor takes no collation', async () => {
  await lab.db.collection('items').insertMany([{ tenantId: 'acme' }, { tenantId: 'ACME' }]);
  const loose = { collation: { locale: 'en', strength: 2 } };
  await as('acme', async () => {
    const cursor = () => Item.collection.find({});
    await refused(() => cursor().count(loose), 'NOT_ALLOWED');
    await refused(() => cursor().clone().count(loose), 'NOT_ALLOWED');
    expect(await Item.collection.find({}, loose).count()).toBe(1);
  });
  expect(await Plain.collection.find({}).count(loose)).toBe(0);
});

describe('an upsert with the tenant in its filter', () => {
  const upsert = { upsert: true };
  const change = { $set: { n: 1 } };

  // Both ways to compare: before and after the guard knows that there is no collation.
  it.each([false, true])('uses the id of the guard (known collation: %s)', async (isKnown) => {
    const own = createTenancy();
    const other = isKnown ? lab : await open();
    const name = isKnown ? 'items' : 'rows';
    let Row = Item;
    let run = as;
    if (isKnown) {
      await vi.waitFor(async () => {
        const sent = await as('a', () => Item.collection.aggregate([]).pipeline);
        expect(sent[0].$match.$and).toHaveLength(1);
      });
    } else {
      await other.db.createCollection(name, { collation: { locale: 'en', strength: 2 } });
      const schema = new other.m.Schema({ name: String, n: Number });
      schema.plugin(own.plugin);
      Row = other.m.model('Row', schema);
      run = (id, work) => own.runAsTenant(id, work);
    }
    const rows = other.db.collection(name);
    const filters: (() => object)[] = [
      () => ({ tenantId: 'a' }),
      () => ({ tenantId: { $eq: 'a' } }),
      () => ({ tenantId: { $in: ['a'] } }),
      () => ({ tenantId: { $in: ['a', 'b'] } }),
      () => ({ tenantId: { $eq: 'a', $ne: 'b' } }),
      () => ({
        tenantId: 'a',
        $and: [{ tenantId: 'a' }, { $and: [{ tenantId: { $in: ['a'] } }] }],
      }),
    ];
    for (const filter of filters) {
      await rows.deleteMany({});
      await rows.insertOne({ tenantId: 'b', name: 'B' });
      for (let time = 0; time < 2; time++) {
        await run('a', () => Row.collection.updateOne(filter(), change, upsert));
      }
      const all = await rows.find().sort({ tenantId: 1 }).toArray();
      expect(all).toMatchObject([{ tenantId: 'a', n: 1 }, { tenantId: 'b' }]);
      expect(all[1]!.n).toBeUndefined();
    }
    // Conditions that are not equalities stay.
    await rows.insertOne({ tenantId: 'a', name: 'mine', n: 5 });
    await run('a', () => Row.collection.updateOne({ tenantId: /^b/ }, { $set: { n: 9 } }, upsert));
    const both = { $eq: 'a', $regex: '^b' };
    const result: any = await run('a', () =>
      Row.collection.updateOne({ tenantId: both }, { $set: { n: 9 } }, upsert),
    );
    expect(result.matchedCount).toBe(0);
    expect(await rows.countDocuments({ name: 'mine', n: 5 })).toBe(1);
    // An object that gives another tenant when it is sent.
    let reads = 0;
    const getter = () => ({
      get $eq() {
        return reads++ === 0 ? 'a' : 'b';
      },
    });
    await run('a', () => Row.collection.updateOne({ tenantId: getter() }, change, upsert)).catch(
      () => {},
    );
    const hidden = { $eq: 'a', toBSON: () => ({ $eq: 'b' }) };
    await refused(
      () => run('a', () => Row.collection.updateOne({ tenantId: hidden }, change, upsert)),
      'OTHER_TENANT',
    );
    expect((await rows.findOne({ name: 'B' }))!.n).toBeUndefined();
    for (const nested of [{ $in: ['b'] }, { $eq: 'b' }, { $eq: 'a', $in: ['b'] }]) {
      await refused(
        () =>
          run('a', () =>
            Row.collection.updateOne({ $and: [{ tenantId: nested }] }, change, upsert),
          ),
        'OTHER_TENANT',
      );
    }
  });
});

describe('an ordinary model waits if it is not certain where the protected one goes', () => {
  const nowhere = 'mongodb://127.0.0.1:1';
  const fast = { ...QUIET, serverSelectionTimeoutMS: 300 };

  it('while it opens, and after that failed', async () => {
    const { m, name } = await open({ connect: false });
    const own = createTenancy();
    const schema = new m.Schema({ name: String });
    schema.plugin(own.plugin);
    m.model('User', schema);
    const other = await m.createConnection(uri(name), QUIET).asPromise();
    const Ordinary = other.model('User', new m.Schema({ name: String }));
    const places: [string, object?][] = [
      [`${nowhere}/${name}\n`],
      [` ${nowhere}/${name} `],
      [`${nowhere}/x?dbName=${name}`],
      [`${nowhere}/x?DBNAME=${name}`],
      [`${nowhere}/${name}#x`],
      [`${nowhere}/x`, { dbname: name }],
      [`${nowhere}/x`, { dbName: name }],
      [`${nowhere}/${name}`, { dbName: '' }],
      [`${nowhere}/%78`],
    ];
    for (const [address, options] of places) {
      const opening = m.connect(address, { ...fast, ...options }).catch(() => {});
      await refused(() => Ordinary.find(), 'NO_TENANT');
      await opening;
      await refused(() => Ordinary.find(), 'NO_TENANT');
    }
    // A second connect() does not count: Mongoose goes on with the first one, or refuses.
    const first = m.connect(`${nowhere}/x`, { ...fast, dbName: name }).catch(() => {});
    const second = m.connect(`${nowhere}/x`, fast).catch(() => {});
    await refused(() => Ordinary.find(), 'NO_TENANT');
    await Promise.all([first, second]);
    // Certain, and another database.
    const elsewhere = m.connect(`${nowhere}/x`, fast).catch(() => {});
    expect(await Ordinary.find()).toEqual([]);
    await elsewhere;
  });

  it('with an empty name, which Mongoose keeps but the driver does not use', async () => {
    const { m, name } = await open({ connect: false });
    const own = createTenancy();
    const schema = new m.Schema({ name: String });
    schema.plugin(own.plugin);
    m.model('User', schema);
    await m.connect(uri(name), { ...QUIET, dbName: '' });
    const other = await m.createConnection(uri(name), QUIET).asPromise();
    const Ordinary = other.model('User', new m.Schema({ name: String }));
    await refused(() => Ordinary.find(), 'NO_TENANT');
    const third = await m.createConnection(uri(`${name}_o`), QUIET).asPromise();
    const Elsewhere = third.model('User', new m.Schema({ name: String }));
    expect(await Elsewhere.find()).toEqual([]);
  });
});

it('a document with _id: null gets its new _id, as from the driver', async () => {
  const document: any = { _id: null, name: 'x' };
  await as('a', () => Item.collection.insertOne(document));
  expect(document._id === null).toBe(false);
});

// Mongoose has it since a later version of 8.
const hasAggregate = 'aggregate' in (mongoose as any).Connection.prototype;
describe.runIf(hasAggregate)('connection.aggregate() of a connection to another database', () => {
  // Mongoose runs it in the first database of the client.
  const pipeline = [
    { $documents: [{ q: 1 }] },
    { $lookup: { from: 'items', pipeline: [], as: 'x' } },
  ];
  const run = async (connection: any) => await connection.aggregate(pipeline);
  const read = async (connection: any) => {
    await connection.aggregate(pipeline).cursor().next();
  };
  const direct = (connection: any) => {
    const aggregate = new lab.m.Aggregate(null, connection);
    aggregate.append(...pipeline);
    return aggregate.exec();
  };

  it('is refused if the client begins in a protected one', async () => {
    await lab.db.collection('items').insertOne({ tenantId: 'b', name: 'B' });
    const sibling = lab.m.connection.useDb(`${lab.name}_logs`);
    const named = lab.m.createConnection(uri(lab.name), { ...QUIET, dbName: `${lab.name}_logs` });
    await expect(direct(named)).rejects.toMatchObject({ code: 'NO_TENANT' }); // not open yet
    await named.asPromise();
    for (const connection of [sibling, named, lab.m.connection]) {
      for (const work of [run, read, direct]) {
        await refused(() => work(connection), 'NO_TENANT');
        await refused(() => as('a', () => work(connection)), 'NOT_ALLOWED');
      }
      const all = tenancy.runForAllTenants('test', () => direct(connection));
      expect((await all)[0].x).toHaveLength(1);
    }
  });

  it('writes nothing into a protected collection', async () => {
    const free = lab.m.createConnection(uri(`${lab.name}_free`), QUIET);
    await free.asPromise();
    await lab.db.collection('items').insertOne({ _id: 1, tenantId: 'b', name: 'B' });
    const rows = { $documents: [{ _id: 1, name: 'EVIL' }] };
    const into = { db: lab.name, coll: 'items' };
    for (const last of [{ $merge: { into } }, { $out: into }]) {
      const works = [
        () => free.aggregate([rows, last]),
        () => free.aggregate([rows, last]).cursor().next(),
        () => new lab.m.Aggregate(null, free).append(rows, last).exec(),
        () => {
          const late = free.aggregate([rows]);
          return late.append(last);
        },
      ];
      for (const work of works) {
        await refused(async () => await work(), 'NOT_ALLOWED');
        await refused(() => as('a', work), 'NOT_ALLOWED');
      }
    }
    expect(await lab.db.collection('items').find().toArray()).toEqual([
      { _id: 1, tenantId: 'b', name: 'B' },
    ]);
    // Stages that come after the check.
    const merge = { $merge: { into } };
    const added = (change: (cursor: any) => void) => async () => {
      const cursor = free.aggregate([rows]).cursor();
      let error: unknown;
      cursor.on('cursor', (own: any) => {
        try {
          change(own);
        } catch (caught) {
          error = caught;
        }
      });
      await cursor.next();
      if (error) throw error;
    };
    await refused(
      added((cursor) => cursor.addStage(merge)),
      'NOT_ALLOWED',
    );
    await refused(
      added((cursor) => cursor.out(into)),
      'NOT_ALLOWED',
    );
    for (const start of ['exec', 'cursor']) {
      const aggregate = free.aggregate([rows]);
      const result = aggregate[start]();
      aggregate.pipeline().push(merge);
      await (start === 'exec' ? result : result.next());
    }
    expect((await lab.db.collection('items').findOne()).name).toBe('B');
    // Its own collections are free, and so is everything in runForAllTenants().
    await free.aggregate([rows, { $merge: { into: 'own' } }]);
    expect(await free.db.collection('own').countDocuments()).toBe(1);
    await tenancy.runForAllTenants('test', () => free.aggregate([rows, { $merge: { into } }]));
    expect((await lab.db.collection('items').findOne()).name).toBe('EVIL');
    await free.db.dropDatabase();
  });

  it('works where nothing is protected', async () => {
    const other = lab.m.createConnection(uri(`${lab.name}_free`), QUIET);
    await other.asPromise();
    expect(await other.aggregate([{ $documents: [{ q: 1 }] }])).toEqual([{ q: 1 }]);
  });
});

it('an expression in a form that only BSON unpacks counts as one that can fail', async () => {
  await lab.db.collection('items').insertMany([
    { tenantId: 'a', name: '1' },
    { tenantId: 'b', name: 'Karim' },
  ]);
  const inherited = Object.create({ $toInt: '$name' });
  for (const part of [new Map([['$toInt', '$name']]), inherited]) {
    const filter = { $or: [{ $expr: { $eq: [part, 1] } }, { nothing: 1 }] };
    const work = [
      () => Item.collection.find(filter).toArray(),
      () => Item.aggregate([{ $addFields: { q: 1 } }, { $match: filter }]),
    ];
    for (const run of work) {
      const found = await as('a', run).catch((error: Error) => error);
      // Without inherited keys the expression is empty, and equal to nothing.
      if (found instanceof Error) expect(found.message).not.toContain('Karim');
      else expect(found.length).toBeLessThan(2);
    }
  }
  const hidden = { name: new Map([['$_internalExprEq', 1]]) };
  await refused(() => as('a', () => Item.collection.find(hidden).toArray()), 'NOT_ALLOWED');
});

describe('ordinary code', () => {
  it('overwrite() keeps the tenant', async () => {
    await as('a', async () => {
      const item = await Item.create({ name: 'old', n: 1 });
      item.overwrite({ name: 'new' });
      await item.save();
      item.overwrite({ tenantId: 'b' });
      await refused(() => item.save(), 'OTHER_TENANT');
    });
    await tenancy.runForAllTenants('test', async () => {
      const item = await Item.findOne();
      item.overwrite({ name: 'newer' });
      await item.save();
    });
    const [stored] = await lab.db.collection('items').find({}).toArray();
    expect(stored).toMatchObject({ tenantId: 'a', name: 'newer' });
    expect(stored).not.toHaveProperty('n');
  });

  it('a query that has run, and is cloned, does not work for another tenant', async () => {
    await lab.db.collection('items').insertMany([
      { tenantId: 'a', name: 'A', n: 1 },
      { tenantId: 'b', name: 'B', n: 1 },
    ]);
    const nameOf = (rows: any) => rows.map((row: any) => row.name).join();
    const all = (work: () => unknown): any => tenancy.runForAllTenants('test', work);
    const query = Item.find({ n: 1 });
    expect(nameOf(await as('b', () => query.clone()))).toBe('B'); // has not run
    expect(nameOf(await as('a', () => query))).toBe('A');
    expect(nameOf(await as('a', () => query.clone().clone()))).toBe('A');
    if (lab.m.version === '6.6.0') {
      // It runs no hooks of a clone, so there is no error. Both conditions stay, which is safe.
      expect(await as('b', () => query.clone())).toEqual([]);
      expect(nameOf(await all(() => query.clone()))).toBe('A');
      await all(() => query.clone().deleteMany());
      expect(nameOf(await lab.db.collection('items').find().toArray())).toBe('B');
      return;
    }
    for (const make of [() => query.clone(), () => query.clone().clone()]) {
      // An error, because its filter still has tenant a: it would find nothing, or too little.
      await refused(() => as('b', make), 'OTHER_TENANT');
      await refused(() => all(make), 'OTHER_TENANT');
      await refused(async () => await make(), 'NO_TENANT');
      const outside = make();
      await refused(() => as('b', () => outside), 'OTHER_TENANT');
      const cursor = () => make().cursor().next();
      await refused(() => as('b', cursor), 'OTHER_TENANT');
    }
    // The older names, too.
    for (const old of ['count', 'findOneAndRemove', 'remove', 'update']) {
      if (typeof query[old] !== 'function') continue;
      const work = () => query.clone()[old](...(old === 'update' ? [{ n: 2 }] : []));
      await refused(() => as('b', work), 'OTHER_TENANT');
      await refused(() => all(work), 'OTHER_TENANT');
    }
    // The condition that the code writes itself is never taken away.
    query.where({ tenantId: 'a' });
    await refused(() => all(() => query.clone().deleteMany()), 'OTHER_TENANT');
    const outside = query.clone().deleteMany();
    await refused(() => all(() => outside), 'OTHER_TENANT');
    expect(await lab.db.collection('items').countDocuments()).toBe(2);
    // With another filter it is another query.
    const changed = query.clone();
    changed.setQuery({ n: 1 });
    expect(nameOf(await as('b', () => changed))).toBe('B');
    const named = Item.find({ tenantId: 'a' });
    await as('a', () => named);
    expect(await as('b', () => named.clone())).toHaveLength(0);
    const own = Item.byTenant('a').find();
    await own;
    expect(nameOf(await as('b', () => own.clone()))).toBe('A');
  });

  it('a cursor shows nothing that changes what was checked', async () => {
    const items = lab.db.collection('items');
    await items.insertMany([
      { tenantId: 'a', name: 'A' },
      { tenantId: 'b', name: 'B' },
    ]);
    /** Empties every list and every plain object that can be reached from here. */
    const empty = (value: any, seen = new Set()): void => {
      if (value === null || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      const isPlain = [Object.prototype, null].includes(Object.getPrototypeOf(value));
      if (!Array.isArray(value) && !isPlain) return;
      for (const key of Object.keys(value)) {
        empty(value[key], seen);
        Reflect.deleteProperty(value, key);
      }
    };
    const shown = ['pipeline', 'cursorFilter', 'filter', 'aggregateOptions', 'findOptions'];
    const open = (cursor: any) => {
      for (const name of shown) if (typeof cursor[name] !== 'function') empty(cursor[name]);
      return cursor;
    };
    const names = async (cursor: any) => (await cursor.toArray()).map((row: any) => row.name);
    const { collection } = Item;
    const other = [{ $lookup: { from: 'items', pipeline: [{ $match: {} }], as: 'all' } }];
    await as('a', async () => {
      expect(await names(open(collection.find({})))).toEqual(['A']);
      expect(await names(open(collection.find({ name: { $ne: 'x' } })))).toEqual(['A']);
      expect(await names(open(collection.aggregate([])))).toEqual(['A']);
      expect(await names(open(open(collection.aggregate([])).match({})))).toEqual(['A']);
      const [row] = await open(collection.aggregate(other)).toArray();
      expect(row.all).toHaveLength(1);
      // What the cursor of Mongoose shows.
      const cursor = Item.aggregate([{ $match: {} }]).cursor();
      const found = new Promise((resolve) => cursor.once('cursor', resolve));
      open(await found);
      empty(cursor.agg?._pipeline);
      expect((await cursor.next()).name).toBe('A');
      expect(await cursor.next()).toBeNull();
    });
    // From an ordinary collection, and from a connection to another database.
    const into = (stage: any) => Object.assign(stage.$merge.into, { db: lab.name, coll: 'items' });
    const pipeline = () => [
      { $match: {} },
      { $project: { _id: { $literal: 1 }, name: 'EVIL' } },
      { $merge: { into: { db: lab.name, coll: 'copies' } } },
    ];
    const tryInto = (own: any) =>
      own.pipeline.forEach((stage: any) => {
        try {
          into(stage);
        } catch {
          // Not that stage, or frozen.
        }
      });
    await lab.db.collection('plain').insertOne({ name: 'P' });
    const ordinary = Plain.collection.aggregate(pipeline());
    tryInto(ordinary);
    await ordinary.toArray();
    if (hasAggregate) {
      const free = lab.m.createConnection(uri(`${lab.name}_shown`), QUIET);
      await free.asPromise();
      await free.db.collection('one').insertOne({});
      const [, ...rest] = pipeline();
      const cursor = free.aggregate([{ $documents: [{}] }, ...rest]).cursor();
      const found = new Promise((resolve) => cursor.once('cursor', resolve));
      tryInto(await found);
      tryInto({ pipeline: cursor.agg?._pipeline ?? [] });
      await cursor.next();
      await free.db.dropDatabase();
      await free.close();
    }
    expect(await items.countDocuments({ name: 'EVIL' })).toBe(0);
    expect(await lab.db.collection('copies').countDocuments()).toBe(1);
  });

  it('populated documents and subdocuments in a filter become what BSON makes of them', async () => {
    const { ObjectId } = lab.m.Schema.Types;
    const make = (name: string, isProtected: boolean) => {
      const refs = [{ type: ObjectId, ref: 'Item' }];
      const schema = new lab.m.Schema({
        refs,
        sub: [{ x: Number }],
        any: lab.m.Schema.Types.Mixed,
      });
      if (isProtected) schema.plugin(tenancy.plugin);
      return lab.m.model(name, schema, name.toLowerCase());
    };
    await as('a', async () => {
      const item = await Item.create({ name: 'A' });
      for (const Model of [make('Populated', true), make('PopulatedPlain', false)]) {
        await Model.create([{ refs: [item._id], sub: [{ x: 1 }] }, { refs: [item._id] }]);
        const row = await Model.findOne({ 'sub.x': 1 }).populate('refs');
        const filters = [{ refs: { $in: row.refs } }, { refs: row.refs }];
        for (const filter of filters) {
          expect(await Model.aggregate([{ $match: filter }])).toHaveLength(2);
          expect(await Model.aggregate([{ $sort: { _id: 1 } }, { $match: filter }])).toHaveLength(
            2,
          );
          expect(await Model.find(filter)).toHaveLength(2);
        }
        expect(await Model.find({ sub: row.sub[0] })).toHaveLength(1);
        expect(await Model.find({ $or: [{ sub: row.sub[0] }] })).toHaveLength(1);
      }
    });
  });

  it('what toBSON() gives is checked, and called once', async () => {
    let calls = 0;
    const hidden = { toBSON: () => (++calls === 1 ? { $eq: 1 } : { $_internalSchemaType: 1 }) };
    const inner = { $_internalSchemaType: 1 };
    await as('a', async () => {
      await Item.collection.insertOne({ n: 1 });
      expect(await Item.collection.countDocuments({ n: hidden })).toBe(1);
      const forms = [
        { toBSON: () => inner },
        { $not: { toBSON: () => inner } },
        { $in: [{ toBSON: () => inner }] },
        new Map([['$not', { toBSON: () => inner }]]),
      ];
      for (const n of forms) {
        await refused(() => Item.collection.countDocuments({ n }), 'NOT_ALLOWED');
      }
      // One that gives itself, which is checked too, and sent without it.
      const self = (more: object) => ({
        ...more,
        toBSON() {
          return this;
        },
      });
      class Own {
        $_internalSchemaType = 1;
        toBSON() {
          return this;
        }
      }
      const list = Object.assign([inner], { toBSON: () => list });
      const others = [
        Object.assign(new Float64Array(0), inner),
        Object.assign(() => 1, { toBSON: () => inner }),
      ];
      for (const n of [self(inner), { $not: self(inner) }, new Own(), { $in: list }, ...others]) {
        await refused(() => Item.collection.countDocuments({ n }), 'NOT_ALLOWED');
      }
      let sends = 0;
      const second = { $eq: 1, toBSON: (): object => (++sends === 1 ? second : inner) };
      expect(await Item.collection.countDocuments({ n: second })).toBe(1);
      const bytes = Object.assign(Buffer.from('x'), { toBSON: () => bytes });
      await Item.collection.insertOne({ bytes: Buffer.from('x') });
      // As in Jest, where a Buffer can come from another realm.
      const far = runInNewContext(
        'Object.assign(new Uint8Array([120]), { toBSON() { return this } })',
      );
      expect(await Item.collection.countDocuments({ bytes: far })).toBe(1);
      expect(await Item.collection.countDocuments({ bytes })).toBe(1);
      const map = new Map([['$in', { toBSON: () => [1] }]]);
      expect(await Item.collection.countDocuments({ n: map })).toBe(1);
    });
  });

  it('upserts that name the own tenant in $all or in an $or with one entry', async () => {
    const upsert = { upsert: true };
    const filters = [{ tenantId: { $all: ['a'] } }, { $or: [{ tenantId: 'a' }] }];
    for (const [n, filter] of filters.entries()) {
      const work = () => Item.collection.updateOne({ ...filter, n }, { $set: { n } }, upsert);
      expect((await as('a', work)).upsertedCount).toBe(1);
      await refused(() => as('b', work), 'OTHER_TENANT');
    }
    expect(await lab.db.collection('items').countDocuments({ tenantId: 'a' })).toBe(2);
    expect(await lab.db.collection('items').countDocuments({})).toBe(2);
  });

  it('bulkWrite() gives new documents their _id, as the driver does', async () => {
    const [first, second]: any[] = [{ name: 'x' }, { name: 'y' }];
    await as('a', () =>
      Item.collection.bulkWrite([
        { insertOne: { document: first } },
        { deleteOne: { filter: { name: 'none' } } },
        { insertOne: { document: second } },
      ]),
    );
    const ids = await lab.db.collection('items').distinct('_id');
    expect(ids.map(String).sort()).toEqual([first, second].map(({ _id }) => String(_id)).sort());
    expect(first).not.toHaveProperty('tenantId');
  });

  it('a list that is filled again before the answer keeps its own ids', async () => {
    const wrap: Record<string, (row: object) => object> = {
      insertMany: (row) => row,
      bulkWrite: (document) => ({ insertOne: { document } }),
    };
    for (const [method, form] of Object.entries(wrap)) {
      const batch = [form({ name: '1' }), form({ name: '2' })];
      const waiting = { name: '3' };
      await as('a', async () => {
        const first = Item.collection[method](batch);
        batch.length = 0;
        batch.push(form(waiting));
        await first;
      });
      expect(waiting).toEqual({ name: '3' });
    }
  });

  it('bulkSave() gives its own error, not one that a hook has caught before', async () => {
    const schema = new lab.m.Schema({ name: String });
    let fails: Error | undefined;
    schema.pre('save', async () => {
      const foreign = [{ insertOne: { document: { tenantId: 'b' } } }];
      await Item.bulkWrite(foreign).catch(() => undefined);
      if (fails) throw fails;
    });
    schema.plugin(tenancy.plugin);
    const Row = lab.m.model('Hooked', schema);
    const row = await as('a', () => Row.create({ name: 'x' }));
    const again = () => Row.bulkSave([new Row({ _id: row._id })]);
    await expect(as('a', again)).rejects.toMatchObject({ code: 11000 });
    const own = [new Error('own'), new TypeError('own'), new TypeError('x.find is not a function')];
    for (const error of own) {
      fails = error;
      await expect(as('a', () => Row.bulkSave([new Row({})]))).rejects.toBe(error);
    }
    // A refusal of the same model, and a TypeError like the one that Mongoose gives itself.
    const mine = new lab.m.Schema({ name: String });
    let failure = new TypeError('own');
    let target: any;
    mine.pre('save', async () => {
      const foreign = [{ insertOne: { document: { tenantId: 'b' } } }];
      await target.bulkWrite(foreign).catch(() => undefined);
      throw failure;
    });
    mine.plugin(tenancy.plugin);
    const Mine = lab.m.model('HookedMine', mine);
    const save = () => Mine.bulkSave([new Mine({})]);
    target = Mine;
    await expect(as('a', save)).rejects.toBe(failure);
    target = Item;
    failure = new TypeError("Cannot read properties of undefined (reading 'find')");
    await expect(as('a', save)).rejects.toBe(failure);
    fails = undefined;
    await as('a', () => Row.bulkSave([new Row({ name: 'y' })]));
    expect(await as('a', () => Row.countDocuments())).toBe(2);
  });

  it('bulkSave() says why it was refused', async () => {
    await refused(() => Item.bulkSave([new Item({ name: 'x' })]), 'NO_TENANT');
    const foreign = () => Item.bulkSave([new Item({ name: 'x', tenantId: 'b' })]);
    await refused(() => as('a', foreign), 'OTHER_TENANT');
    // With a static of the same name, on the view of byTenant().
    const schema = new lab.m.Schema({ name: String });
    schema.statics.bulkSave = function (rows: any[]) {
      return lab.m.Model.bulkSave.call(this as any, rows);
    };
    schema.plugin(tenancy.plugin);
    const Own = lab.m.model('OwnBulkSave', schema);
    const other = () => Own.byTenant('a').bulkSave([new Own({ tenantId: 'b' })]);
    await refused(other, 'OTHER_TENANT');
    expect(await lab.db.collection('items').countDocuments()).toBe(0);
    await as('a', () => Item.bulkSave([new Item({ name: 'x' }), new Item({ name: 'y' })]));
    expect(await lab.db.collection('items').countDocuments({ tenantId: 'a' })).toBe(2);
  });
});
