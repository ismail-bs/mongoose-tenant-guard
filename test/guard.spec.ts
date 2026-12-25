/** Difficult operations: upserts, collations, joins, text and place search, other models on the same data. */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import {
  type Lab,
  MAJOR,
  PIPELINE_UPDATE,
  QUIET,
  names,
  open,
  refused,
  uri,
} from './support/mongo';

const tenancy = createTenancy();
const { runAsTenant } = tenancy;
let lab: Lab;
let Item: any;
let items: any;

const itemSchema = (fields = {}, options = {}) => {
  const schema = new lab.m.Schema({ name: String, n: Number, ...fields }, options);
  schema.plugin(tenancy.plugin);
  return schema;
};

beforeAll(async () => {
  lab = await open();
  Item = lab.m.model(
    'Item',
    itemSchema({
      loc: { type: { type: String }, coordinates: { type: [Number], default: undefined } },
    }),
    'items',
  );
  items = lab.db.collection('items');
});

beforeEach(async () => {
  await items.drop().catch(() => {});
  await items.insertMany([
    { name: 'A1', n: 1, tenantId: 'a' },
    { name: 'B1', n: 1, tenantId: 'b' },
  ]);
});

describe('upserts', () => {
  const upsert = { upsert: true };
  // MongoDB has nothing to copy from this filter into the new document, so not the tenant either.
  const never = { _id: { $in: [] } };

  const WAYS: Record<string, (filter: object) => unknown> = {
    updateOne: (filter) => Item.updateOne(filter, { name: 'new' }, upsert),
    updateMany: (filter) => Item.updateMany(filter, { name: 'new' }, upsert),
    findOneAndUpdate: (filter) => Item.findOneAndUpdate(filter, { name: 'new' }, upsert),
    replaceOne: (filter) => Item.replaceOne(filter, { name: 'new' }, upsert),
    findOneAndReplace: (filter) => Item.findOneAndReplace(filter, { name: 'new' }, upsert),
    pipeline: (filter) =>
      Item.updateOne(filter, [{ $set: { name: 'new' } }], { ...upsert, ...PIPELINE_UPDATE }),
    bulkWrite: (filter) =>
      Item.bulkWrite([{ updateOne: { filter, update: { $set: { name: 'new' } }, upsert: true } }]),
    'bulkWrite: replaceOne': (filter) =>
      Item.bulkWrite([{ replaceOne: { filter, replacement: { name: 'new' }, upsert: true } }]),
    'setOnInsert of the tenant': (filter) =>
      Item.updateOne(filter, { $set: { name: 'new' }, $setOnInsert: { tenantId: 'a' } }, upsert),
  };

  it.each(Object.entries(WAYS))('%s stores the tenant', async (_name, run) => {
    for (const filter of [never, { n: 77 }, { n: 77, tenantId: 'a' }]) {
      await items.deleteMany({});
      await runAsTenant('a', () => run(filter));
      expect(await items.find().toArray()).toMatchObject([{ name: 'new', tenantId: 'a' }]);
    }
  });

  it('with an empty update stores the tenant', async () => {
    await runAsTenant('a', () => Item.updateOne(never, {}, upsert));
    expect(await items.countDocuments({ tenantId: 'a' })).toBe(2);
  });

  it('through byTenant()', async () => {
    await Item.byTenant('a').updateOne(never, { name: 'new' }, upsert);
    expect(await items.findOne({ name: 'new' })).toMatchObject({ tenantId: 'a' });
  });

  it('with the tenant in the filter in other forms', async () => {
    const filters: object[] = [{ tenantId: { $eq: 'a' } }, { tenantId: { $in: ['a', 'b'] } }];
    // Mongoose 7 itself sends $and twice in an upsert, also without the guard.
    if (MAJOR !== 7) filters.push({ $and: [{ tenantId: 'a' }] });
    for (const filter of filters) {
      await items.deleteMany({});
      await runAsTenant('a', () => Item.updateOne({ ...filter, name: 'new' }, { n: 1 }, upsert));
      expect(await items.find().toArray()).toMatchObject([{ name: 'new', tenantId: 'a' }]);
    }
  });

  it('that name another tenant are refused', async () => {
    for (const tenantId of ['b', { $in: ['b'] }, { $eq: 'b' }]) {
      await refused(
        () => runAsTenant('a', () => Item.updateOne({ tenantId }, { n: 1 }, upsert)),
        'OTHER_TENANT',
      );
    }
  });
});

describe('updates', () => {
  it('cannot touch the tenant field', async () => {
    const updates = [
      { $unset: { tenantId: 1 } },
      { $set: { 'tenantId.x': 1 } },
      { $rename: { tenantId: 'x' } },
      { $set: { tenantId: 'b' }, $inc: { n: 1 } },
    ];
    for (const update of updates) {
      await refused(
        () => runAsTenant('a', () => Item.collection.updateOne({}, update)),
        'OTHER_TENANT',
      );
    }
    expect(await items.countDocuments({ tenantId: 'a', n: 1 })).toBe(1);
  });

  it('may set the own tenant', async () => {
    await runAsTenant('a', () => Item.updateOne({}, { $set: { tenantId: 'a', n: 5 } }));
    await runAsTenant('a', () => Item.collection.updateOne({}, { $set: { tenantId: 'a' } }));
    expect(await items.findOne({ tenantId: 'a' })).toMatchObject({ n: 5 });
  });

  it('with a pipeline keep the tenant, whatever the pipeline does', async () => {
    for (const stage of [
      { $unset: 'tenantId' },
      { $replaceWith: { name: 'A1', tenantId: 'b' } },
      { $set: { tenantId: 'b' } },
    ]) {
      await runAsTenant('a', () => Item.updateMany({}, [stage], PIPELINE_UPDATE));
      expect(await items.countDocuments({ tenantId: 'a' })).toBe(1);
      expect(await items.countDocuments({ tenantId: 'b' })).toBe(1);
    }
  });

  it('do not change the objects they are given', async () => {
    const filter = { $and: [{ n: 1 }] };
    const operations = [{ updateOne: { filter, update: { $set: { n: 2 } } } }];
    const pipeline = [{ $match: { n: 1 } }];
    const copy = JSON.stringify([filter, operations, pipeline]);
    await runAsTenant('a', async () => {
      await Item.collection.find(filter).toArray();
      await Item.collection.bulkWrite(operations);
      await Item.collection.aggregate(pipeline).toArray();
    });
    expect(JSON.stringify([filter, operations, pipeline])).toBe(copy);
  });
});

describe('collations', () => {
  const ignoreCase = { locale: 'en', strength: 2 };
  beforeEach(async () => {
    await items.deleteMany({});
    await items.insertMany([
      { name: 'low', n: 1, tenantId: 'acme' },
      { name: 'UP', n: 1, tenantId: 'ACME' },
      { name: 'n1', n: 1, tenantId: '1' },
      { name: 'n01', n: 1, tenantId: '01' },
    ]);
  });

  it('that ignore case do not mix tenants: find, aggregate, update, delete', async () => {
    const run = (work: () => unknown): any => runAsTenant('ACME', work);
    expect(names(await run(() => Item.find().collation(ignoreCase)))).toBe('UP');
    const joined = await run(() =>
      Item.aggregate([{ $lookup: { from: 'items', pipeline: [], as: 'all' } }]).collation(
        ignoreCase,
      ),
    );
    expect(joined).toHaveLength(1);
    expect(names(joined[0].all)).toBe('UP');
    await run(() => Item.updateMany({}, { n: 9 }).collation(ignoreCase));
    await run(() => Item.deleteMany({ n: 9 }).collation(ignoreCase));
    expect(names(await items.find().toArray())).toBe('low,n01,n1');
  });

  it('that compare numbers in text do not mix tenants', async () => {
    const query = () => Item.find().collation({ locale: 'en', numericOrdering: true });
    expect(names(await runAsTenant<any>('1', query))).toBe('n1');
  });

  it('that are the default of a collection do not mix tenants', async () => {
    const rows = await items.find().toArray();
    await items.drop();
    await lab.db.createCollection('items', { collation: ignoreCase });
    await items.insertMany(rows);
    expect(names(await runAsTenant<any>('ACME', () => Item.find()))).toBe('UP');
  });
});

describe('special searches', () => {
  it('$text in find() and at the start of a pipeline', async () => {
    await items.createIndex({ name: 'text' });
    const search = { $text: { $search: 'A1 B1' } };
    expect(names(await runAsTenant<any>('a', () => Item.find(search)))).toBe('A1');
    expect(names(await runAsTenant<any>('a', () => Item.aggregate([{ $match: search }])))).toBe(
      'A1',
    );
  });

  it('$near in find() and $geoNear at the start of a pipeline', async () => {
    const loc = { type: 'Point', coordinates: [90.4, 23.8] };
    await items.updateMany({}, { $set: { loc } });
    await items.createIndex({ loc: '2dsphere' });
    const near = { loc: { $near: { $geometry: loc } } };
    expect(names(await runAsTenant<any>('a', () => Item.find(near)))).toBe('A1');
    for (const query of [undefined, { n: 1 }]) {
      const stage = { near: loc, distanceField: 'far', ...(query && { query }) };
      const found: any = await runAsTenant('a', () => Item.aggregate([{ $geoNear: stage }]));
      expect(names(found)).toBe('A1');
    }
  });

  it('$search and other unknown stages are refused', async () => {
    for (const stage of [
      '$search',
      '$vectorSearch',
      '$collStats',
      '$indexStats',
      '$somethingNew',
    ]) {
      await refused(
        () => runAsTenant('a', () => Item.collection.aggregate([{ [stage]: {} }]).toArray()),
        'NOT_ALLOWED',
      );
    }
  });

  it('watch() is refused', async () => {
    await refused(() => runAsTenant('a', () => Item.watch()), 'NOT_ALLOWED');
    await refused(() => runAsTenant('a', () => Item.collection.watch()), 'NOT_ALLOWED');
    await refused(() => Item.watch(), 'NO_TENANT');
  });
});

describe('stages that hide from the check', () => {
  const lookup = { from: 'items', pipeline: [], as: 'all' };
  class Inherited {}
  Object.assign(Inherited.prototype, { $lookup: lookup });
  const HIDDEN: Record<string, unknown> = {
    'a Map': new Map([['$lookup', lookup]]),
    'a key that BSON leaves out': { note() {}, $lookup: lookup },
    'an undefined key': { $match: undefined, $lookup: lookup },
    'toBSON()': { $limit: 1, toBSON: () => ({ $lookup: lookup }) },
    'toBSON() inside': { $lookup: { ...lookup, toBSON: () => lookup } },
    'an inherited key': new Inherited(),
    'a list': [{ $lookup: lookup }],
    'no key': {},
    text: '$lookup',
  };

  it.each(Object.entries(HIDDEN))('%s', async (_name, stage) => {
    for (const pipeline of [[stage], [{ $facet: { x: [stage] } }]]) {
      await refused(
        () => runAsTenant('a', () => Item.collection.aggregate(pipeline).toArray()),
        'INVALID_INPUT',
      );
    }
  });

  it('a getter that gives another value later', async () => {
    let reads = 0;
    const stage = {
      get $match() {
        return reads++ === 0 ? {} : { $where: 'true' };
      },
    };
    await runAsTenant('a', () => Item.collection.aggregate([stage]).toArray());
    expect(reads).toBe(1);
  });

  it('filters, updates and documents', async () => {
    const run = (work: (own: any) => unknown) =>
      refused(() => runAsTenant('a', () => work(Item.collection)));
    await run((own) => own.deleteMany(new Map([['name', 'x']])));
    await run((own) => own.find([]).toArray());
    // Dropping the inherited key would delete everything instead of nothing.
    await run((own) => own.deleteMany(Object.create({ name: 'x' })));
    await run((own) => own.deleteMany({ _bsontype: 'Long', name: 'x' }));
    await run((own) => own.find({ $and: {} }).toArray());
    await run((own) => own.updateOne({}, { $set: new Map([['tenantId', 'b']]) }));
    await run((own) => own.updateOne({}, { toBSON: () => ({ $set: { tenantId: 'b' } }) }));
    await run((own) => own.insertOne({ toBSON: () => ({ tenantId: 'b' }) }));
    await run((own) => own.insertMany({ tenantId: 'b' }));
    await run((own) => own.bulkWrite([{ deleteMany: { filter: {} }, note() {} }]));
    await run((own) => own.bulkWrite([{ dropEverything: {} }]));
    await run((own) => own.initializeOrderedBulkOp());
    expect(await items.countDocuments()).toBe(2);
  });

  it('methods of the cursor of the driver', async () => {
    const run = (work: (own: any) => unknown) =>
      refused(() => runAsTenant('a', async () => work(Item.collection)), 'NOT_ALLOWED');
    await run((own) => own.find({}).filter({}).toArray());
    await run((own) => own.find({}).clone().filter({}).toArray());
    await run((own) => own.aggregate([]).lookup(lookup).toArray());
    await run((own) => own.aggregate([]).out('stolen').toArray());
    const found = await runAsTenant('a', () =>
      Item.collection.find({}).clone().sort({ n: 1 }).toArray(),
    );
    expect(names(found)).toBe('A1');
  });
});

describe('joins', () => {
  const join = (from: string) => () =>
    Item.aggregate([{ $lookup: { from, pipeline: [], as: 'all' } }]);

  it('of an undeclared collection are refused until it is shared', async () => {
    const Shop = lab.m.model('Shop', new lab.m.Schema({ name: String }), 'shops');
    await Shop.create({ name: 'S1' });
    const from = { db: 'x', coll: 'shops' };
    for (const stage of [
      { $lookup: { from, localField: 'a', foreignField: 'b', as: 'x' } },
      { $graphLookup: { from, startWith: 1, connectFromField: 'a', connectToField: 'b', as: 'x' } },
      { $unionWith: { ...from } },
    ]) {
      await refused(() => runAsTenant('a', () => Item.aggregate([stage as any])), 'NOT_ALLOWED');
    }
    const error = await refused(() => runAsTenant('a', join('shops')), 'UNDECLARED_COLLECTION');
    expect(error.message).toContain('"shops"');
    await refused(
      () => runAsTenant('a', () => Item.aggregate([{ $unionWith: 'shops' }])),
      'UNDECLARED_COLLECTION',
    );
    tenancy.shared(Shop);
    const [first] = await runAsTenant<any>('a', join('shops'));
    expect(names(first.all)).toBe('S1');
    // Shared by name, without a model.
    await lab.db.collection('cities').insertOne({ name: 'Dhaka' });
    tenancy.shared('cities');
    const [second] = await runAsTenant<any>('a', join('cities'));
    expect(names(second.all)).toBe('Dhaka');
  });

  it('through a shared collection back into a protected one see one tenant', async () => {
    tenancy.shared('cities');
    await lab.db.collection('cities').deleteMany({});
    await lab.db.collection('cities').insertOne({ name: 'Dhaka' });
    const inner = [{ $lookup: { from: 'items', pipeline: [], as: 'all' } }];
    const result: any = await runAsTenant('a', () =>
      Item.aggregate([{ $lookup: { from: 'cities', pipeline: inner, as: 'c' } }]),
    );
    expect(names(result[0].c[0].all)).toBe('A1');
  });

  it('from a model without the plugin into a protected collection are limited too', async () => {
    const Free = lab.m.model('Free', new lab.m.Schema({ x: Number }), 'frees');
    await lab.db.collection('frees').deleteMany({});
    await Free.create({ x: 1 });
    await refused(join('items'), 'NO_TENANT');
    const pipeline = [{ $lookup: { from: 'items', pipeline: [], as: 'all' } }];
    await refused(() => Free.aggregate(pipeline), 'NO_TENANT');
    const [row]: any = await runAsTenant('a', () => Free.aggregate(pipeline));
    expect(names(row.all)).toBe('A1');
    for (const stage of [{ $merge: { into: 'items' } }, { $merge: 'items' }, { $out: 'items' }]) {
      await refused(() => runAsTenant('a', () => Free.aggregate([stage])), 'NOT_ALLOWED');
    }
    const elsewhere = { $lookup: { from: { db: lab.name, coll: 'items' }, pipeline: [], as: 'x' } };
    await refused(() => runAsTenant('a', () => Free.aggregate([elsewhere])), 'NOT_ALLOWED');
    // Everything else on that model works as if the package was not there.
    expect(await Free.aggregate([{ $match: { x: 1 } }])).toHaveLength(1);
    await Free.aggregate([{ $merge: { into: 'copies' } }]);
    expect(await lab.db.collection('copies').countDocuments()).toBe(1);
  });
});

describe('other ways to the same collection', () => {
  const plain = () => new lab.m.Schema({ name: String });

  it('a model without the plugin', async () => {
    const Plain = lab.m.model('Plain', plain(), 'items');
    await refused(() => Plain.find(), 'NO_TENANT');
    expect(names(await runAsTenant<any>('a', () => Plain.find()))).toBe('A1');
  });

  it('a second connection to the same database, and useDb()', async () => {
    const second = await lab.m.createConnection(uri(lab.name), QUIET).asPromise();
    await refused(() => second.model('P', plain(), 'items').find(), 'NO_TENANT');
    const guarded = second.model('G', itemSchema(), 'items');
    expect(names(await runAsTenant<any>('b', () => guarded.find()))).toBe('B1');
    await second.close();
    const same = lab.m.connection.useDb(lab.name);
    await refused(() => same.model('P', plain(), 'items').find(), 'NO_TENANT');
  });

  it('the same name in another database stays free', async () => {
    const other = lab.m.connection.useDb(`${lab.name}_x`);
    const Free = other.model('Free', plain(), 'items');
    await Free.create({ name: 'free' });
    expect(names(await Free.find())).toBe('free');
    await other.db.dropDatabase();
  });

  it('a second connection, after the first one was opened again on another database', async () => {
    const other = `${lab.name}_y`;
    const first = await lab.m.createConnection(uri(lab.name), QUIET).asPromise();
    const Guarded = first.model('G', itemSchema(), 'moving');
    await runAsTenant('a', () => Guarded.create({ name: 'one' }));
    await first.close();
    await first.openUri(uri(other), QUIET);
    await runAsTenant('a', () => Guarded.create({ name: 'two' }));
    for (const name of [lab.name, other]) {
      const second = await lab.m.createConnection(uri(name), QUIET).asPromise();
      await refused(() => second.model('P', plain(), 'moving').find(), 'NO_TENANT');
      await second.close();
    }
    await tenancy.runForAllTenants('end of the test', () => first.dropDatabase());
    await first.close();
  });

  it('a copied schema, and a schema inside another one', async () => {
    const guarded = itemSchema();
    const added = new lab.m.Schema({ x: Number });
    added.add(guarded);
    const copies = [guarded.clone(), new lab.m.Schema(guarded), added];
    for (const [i, schema] of copies.entries()) {
      // A collection of its own: nothing else protects it.
      const Copy = lab.m.model(`Copy${i}`, schema, `copy${i}`);
      const rows = [
        { name: 'A1', tenantId: 'a' },
        { name: 'B1', tenantId: 'b' },
      ];
      await lab.db.collection(`copy${i}`).insertMany(rows);
      await refused(() => Copy.find(), 'NO_TENANT');
      const find = () => Copy.aggregate([{ $match: {} }]);
      expect(names(await runAsTenant<any>('a', find))).toBe('A1');
      expect(names(await Copy.byTenant('a').find())).toBe('A1');
    }
  });

  it('a deleted model leaves the collection protected', async () => {
    const connection = await lab.m.createConnection(uri(lab.name), QUIET).asPromise();
    connection.model('Gone', itemSchema(), 'gones');
    connection.deleteModel('Gone');
    await refused(() => connection.model('Again', plain(), 'gones').find(), 'NO_TENANT');
    await connection.close();
  });

  it('useConnection(), also to another database', async () => {
    const other = `${lab.name}_z`;
    for (const name of [lab.name, other]) {
      const connection = await lab.m.createConnection(uri(name), QUIET).asPromise();
      const Moved = lab.m.model(`Moved${name}`, itemSchema(), 'moved');
      if (typeof Moved.useConnection === 'function') {
        const result = Moved.useConnection(connection);
        const Now = typeof result === 'function' ? result : Moved;
        await refused(() => Now.find(), 'NO_TENANT');
        await refused(() => connection.model('P', plain(), 'moved').find(), 'NO_TENANT');
      }
      await connection.close();
    }
  });

  it('child models (discriminators), also made after the first query', async () => {
    const Animal = lab.m.model('Animal', itemSchema({}, { discriminatorKey: 'kind' }), 'animals');
    const Cat = Animal.discriminator('Cat', new lab.m.Schema({ lives: Number }));
    await runAsTenant('a', () => Cat.create({ name: 'CA', lives: 9 }));
    await runAsTenant('b', () => Cat.create({ name: 'CB', lives: 9 }));
    expect(names(await runAsTenant<any>('a', () => Cat.find()))).toBe('CA');
    expect(names(await runAsTenant<any>('b', () => Animal.find()))).toBe('CB');
    const Dog = Animal.discriminator('Dog', new lab.m.Schema({ size: Number }));
    await refused(() => Dog.find(), 'NO_TENANT');
    await refused(() => Cat.find(), 'NO_TENANT');
  });
});

describe('functions of a connection', () => {
  const lookup = { $lookup: { from: 'items', pipeline: [], as: 'all' } };

  it('that reach every tenant are refused', async () => {
    const { connection } = lab.m;
    const calls: Record<string, () => unknown> = {
      watch: () => connection.watch(),
      dropDatabase: () => connection.dropDatabase(),
      dropCollection: () => connection.dropCollection('items'),
    };
    if (typeof connection.aggregate === 'function') {
      calls.aggregate = () => connection.aggregate([{ $documents: [{}] }, lookup]);
    }
    if (typeof connection.bulkWrite === 'function') {
      calls.bulkWrite = () =>
        connection.bulkWrite([{ model: 'Item', name: 'deleteMany', filter: {} }]);
    }
    for (const call of Object.values(calls)) {
      await refused(call, 'NO_TENANT');
      await refused(() => runAsTenant('a', call), 'NOT_ALLOWED');
    }
    expect(await items.countDocuments()).toBe(2);
  });

  it('work for other collections, and inside runForAllTenants()', async () => {
    const { connection } = lab.m;
    await lab.db.createCollection('empties');
    await connection.dropCollection('empties');
    await tenancy.runForAllTenants('test', () => connection.dropCollection('items'));
    expect(await items.countDocuments()).toBe(0);
  });
});

describe('transactions', () => {
  it('see one tenant, commit and roll back', async () => {
    await runAsTenant('a', () =>
      lab.m.connection.transaction(async (session: any) => {
        await Item.updateMany({}, { $inc: { n: 5 } }, { session });
        const document = await Item.findOne({}).session(session);
        document.n += 1;
        await document.save();
      }),
    );
    const n = async (tenantId: string) => (await items.findOne({ tenantId })).n;
    expect([await n('a'), await n('b')]).toEqual([7, 1]);

    const failing = runAsTenant('a', () =>
      lab.m.connection.transaction(async (session: any) => {
        await Item.updateMany({}, { n: 50 }, { session });
        throw new Error('stop');
      }),
    );
    await expect(failing).rejects.toThrow('stop');
    expect([await n('a'), await n('b')]).toEqual([7, 1]);
  });

  it('can have work of two tenants, and byTenant()', async () => {
    const session = await lab.m.startSession();
    await session.withTransaction(async () => {
      await runAsTenant('a', () => Item.updateMany({}, { n: 2 }, { session }));
      await Item.byTenant('b').updateMany({}, { n: 3 }, { session });
      await Item.byTenant('b').create([{ name: 'B2' }], { session });
    });
    await session.endSession();
    const rows = await items.find().sort({ name: 1 }).toArray();
    expect(rows).toMatchObject([
      { name: 'A1', n: 2, tenantId: 'a' },
      { name: 'B1', n: 3, tenantId: 'b' },
      { name: 'B2', tenantId: 'b' },
    ]);
  });
});
