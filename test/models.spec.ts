/**
 * Every way to make a model gives a protected one. Mongoose makes models in three
 * functions: compile(), __subclass() and useConnection().
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import { MAJOR, QUIET, names, open, refused, uri } from './support/mongo';

const setup = async () => {
  const tenancy = createTenancy();
  const lab = await open();
  const { m } = lab;
  const base = new m.Schema({ name: String });
  base.plugin(tenancy.plugin);
  const User = m.model('User', base, 'users');
  const Child = User.discriminator('Child', new m.Schema({ extra: String }));
  /** Another connection, to the same database. */
  const connect = async () => {
    const own = await m.createConnection(uri(lab.name), QUIET).asPromise();
    return own;
  };
  return { ...lab, tenancy, base, User, Child, connect };
};
/** Connections of other Mongoose instances, which open() does not close. */
const seconds: any[] = [];
afterAll(() => Promise.all(seconds.map((own) => own.close())));

type Setup = Awaited<ReturnType<typeof setup>>;

/** A model of a schema that was made from a protected one, opened again on another collection. */
const copied = (copy: (lab: Setup) => any) => (lab: Setup) => {
  lab.m.model('Copy', copy(lab), 'copies');
  return lab.m.model('Copy', undefined, 'other');
};

const ways: Record<string, (lab: Setup) => any> = {
  'a model on another collection': ({ m }) => m.model('User', undefined, 'other'),
  'a child model on another collection': ({ m }) => m.model('Child', undefined, 'other'),
  'the child of a model on another collection': ({ m }) =>
    m.model('User', undefined, 'other').discriminators.Child,
  'a new child of a model on another collection': ({ m }) =>
    m.model('User', undefined, 'other').discriminator('New', new m.Schema({ x: Number })),
  'clone() of the schema': copied(({ base }) => base.clone()),
  'new Schema(schema)': copied(({ m, base }) => new m.Schema(base)),
  'schema.add(schema)': copied(({ m, base }) => new m.Schema({ x: Number }).add(base)),
  'omit() of the schema': copied(({ base }) => (base.omit ? base.omit(['x']) : base.clone())),
  'on another connection': async ({ base, connect }) =>
    (await connect()).model('User', base, 'other'),
  'a child model on another connection': async ({ Child, connect }) =>
    (await connect()).model('Child', Child.schema, 'other'),
  'all statics replaced after the plugin': ({ m, tenancy }) => {
    const schema = new m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    schema.statics = { byName: () => 1 };
    return m.model('Replaced', schema, 'other');
  },
  'statics replaced, then a copy on another collection': copied(({ m, tenancy }) => {
    const schema = new m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    schema.statics = {};
    return new m.Schema(schema);
  }),
  'a copied schema in another Mongoose instance': async ({ m, base, name }) => {
    const second = new m.Mongoose();
    second.set('strictQuery', false);
    const own = await second.createConnection(uri(name), QUIET).asPromise();
    seconds.push(own);
    return own.model('Second', new second.Schema(base), 'other');
  },
  'useDb()': ({ m, base, name }) => m.connection.useDb(name).model('Third', base, 'other'),
  'useConnection()': async ({ User, Child, connect }) => {
    if (!User.useConnection) return User; // Mongoose 8.10 and later
    return Child.useConnection(await connect());
  },
};

describe('a model is protected, also when it is made as', () => {
  it.each(Object.keys(ways))('%s', async (way) => {
    const lab = await setup();
    const { tenancy, db } = lab;
    const Model = await ways[way]!(lab);
    const type = Model.schema.discriminatorMapping?.value;
    const kind = type && type !== 'User' ? { __t: type } : {};
    const collection = db.collection(Model.collection.name);
    await collection.deleteMany({});
    await collection.insertMany([
      { name: 'A', tenantId: 'a', ...kind },
      { name: 'B', tenantId: 'b', ...kind },
    ]);
    const works: (() => PromiseLike<unknown>)[] = [
      () => Model.find(),
      () => Model.aggregate([{ $sort: { name: 1 } }]),
      () => Model.countDocuments(),
      () => Model.create({ name: 'x' }),
      () => Model.insertMany([{ name: 'x' }]),
      () => Model.updateMany({}, { name: 'x' }),
      () => Model.deleteMany({}),
      () => new Model({ name: 'x' }).save(),
      () => Model.collection.find({}).toArray(),
    ];
    for (const work of works) await refused(work, 'NO_TENANT');
    await tenancy.runAsTenant('a', async () => {
      const all = { tenantId: { $ne: null } };
      expect(names(await Model.find(all))).toBe('A');
      expect(names(await Model.aggregate([{ $sort: { name: 1 } }]))).toBe('A');
      expect((await Model.updateMany({ tenantId: 'b' }, { name: 'x' })).matchedCount).toBe(0);
      expect((await Model.deleteMany({ tenantId: 'b' })).deletedCount).toBe(0);
      await refused(() => Model.create({ name: 'x', tenantId: 'b' }), 'OTHER_TENANT');
      expect((await Model.create({ name: 'A2' })).tenantId).toBe('a');
    });
    expect(names(await Model.byTenant('b').aggregate([{ $match: {} }]))).toBe('B');
    expect(names(await collection.find().toArray())).toBe('A,A2,B');
  });
});

describe('two tenancies in one program', () => {
  it('a copied schema brings its own one to a new instance', async () => {
    const first = await setup();
    const other = createTenancy({ field: 'shop', idType: 'number' });
    const third = new first.m.Mongoose();
    const schema = new third.Schema({ name: String });
    schema.plugin(other.plugin);
    const second = new first.m.Mongoose();
    second.set('strictQuery', false);
    const own = await second.createConnection(uri(first.name), QUIET).asPromise();
    seconds.push(own);
    const Shop = own.model('Shop', new second.Schema(schema), 'shops');
    await refused(() => Shop.find(), 'NO_TENANT');
    await refused(() => first.tenancy.runAsTenant('a', () => Shop.find()), 'NO_TENANT');
    await other.runAsTenant(7, () => Shop.create({ name: 'S' }));
    expect(names(await Shop.byTenant(7).find())).toBe('S');
    expect(names(await Shop.byTenant(8).find())).toBe('');
  });

  it('and is refused where another one is', async () => {
    const { m } = await setup();
    const other = createTenancy({ field: 'shop' });
    const { Schema } = new m.Mongoose();
    const schema = new Schema({ name: String });
    schema.plugin(other.plugin);
    await refused(async () => m.model('Shop', new m.Schema(schema), 'shops'), 'CONFIGURATION');
  });
});

describe('a wrong set-up is an error when the model is made', () => {
  it('another byTenant() after the plugin', async () => {
    const { m, tenancy } = await setup();
    const changes: ((schema: any) => void)[] = [
      (schema) => (schema.statics.byTenant = () => 1),
      (schema) => (schema.statics = { byTenant: () => 1 }),
      (schema) => schema.static('byTenant', () => 1),
    ];
    for (const [i, change] of changes.entries()) {
      const schema = new m.Schema({ name: String });
      schema.plugin(tenancy.plugin);
      change(schema);
      await refused(async () => m.model(`Own${i}`, schema, 'other'), 'CONFIGURATION');
    }
  });

  it('the plugin after the model', async () => {
    const { m, tenancy } = await setup();
    const schema = new m.Schema({ name: String });
    m.model('Late', schema, 'other');
    await refused(async () => schema.plugin(tenancy.plugin), 'CONFIGURATION');
  });

  it('pick() drops every plugin, and check() finds it', async () => {
    const { m, tenancy, base } = await setup();
    m.model('Picked', base.pick(['name']), 'other');
    expect(() => tenancy.check()).toThrow(/Picked/);
  });
});

describe('what is checked is what is sent', () => {
  it('the option dbName, wherever it is', async () => {
    const lab = await setup();
    const other = `${lab.name}_o`;
    const Ordinary = lab.m.connection.useDb(other).model('Same', new lab.m.Schema({}), 'users');
    const { collection } = Ordinary;
    const { name: dbName } = lab;
    for (const work of [
      () => collection.estimatedDocumentCount({ dbName }),
      () => collection.distinct('name', {}, { dbName }),
      () => collection.distinct('name', {}, { dbName }, undefined),
      () => collection.findOneAndUpdate({}, { $set: { name: 'x' } }, { dbName }, undefined),
      () => collection.countDocuments({}, { dbName }),
      () => collection.countDocuments({}, { dbName: new String(dbName) }),
    ]) {
      await refused(work, 'NOT_ALLOWED');
    }
    // A field of a document with this name is no option.
    await collection.insertOne({ dbName });
    await collection.replaceOne({ dbName }, { dbName });
    expect(await collection.countDocuments({ dbName })).toBe(1);
    await lab.m.connection.useDb(other).dropDatabase();
  });

  it('the new name in $rename', async () => {
    const { tenancy, User } = await setup();
    await tenancy.runAsTenant('a', async () => {
      await User.create({ name: 'b' });
      const name = { toBSON: () => 'tenantId' };
      await refused(() => User.collection.updateOne({}, { $rename: { name } }), 'INVALID_INPUT');
      await refused(() => User.collection.updateOne({}, { $rename: { name: 'tenantId' } }));
      await User.collection.updateOne({}, { $rename: { name: 'title' } });
      expect((await User.collection.findOne({})).title).toBe('b');
    });
  });
});

describe.runIf(MAJOR === 6)('a callback of Mongoose 6 keeps the tenant of its caller', () => {
  it('also for sessions, indexes and connections', async () => {
    const { tenancy, User, m, name } = await setup();
    await User.byTenant('a').create({ name: 'A' });
    await User.byTenant('b').create({ name: 'B' });
    // Tenant b opens the sockets, then only tenant a works.
    await tenancy.runAsTenant('b', () =>
      Promise.all(Array.from({ length: 20 }, () => User.find())),
    );
    const calls: ((done: () => void) => unknown)[] = [
      (done) => m.startSession(done),
      async (done) => {
        const session = await m.startSession();
        session.startTransaction();
        await User.findOne().session(session);
        session.commitTransaction(done);
      },
      async (done) => {
        const session = await m.startSession();
        session.startTransaction();
        await User.findOne().session(session);
        session.abortTransaction(() => session.endSession(done));
      },
      (done) => User.startSession((_: unknown, session: any) => session.endSession(done)),
      (done) => User.collection.indexes(done),
      (done) => User.collection.createIndex({ name: 1 }, done),
      (done) => User.listIndexes(done),
      (done) => User.collection.listIndexes().toArray(done),
      (done) => User.createIndexes(done),
      (done) => {
        const bulk = m.connection.collection('plain').initializeOrderedBulkOp();
        bulk.insert({ name: 'w' });
        bulk.execute(done);
      },
      (done) => m.connection.useDb(`${name}_none`).dropDatabase(done),
    ];
    for (const [n, call] of calls.entries()) {
      for (let i = 0; i < 5; i++) {
        const found = await tenancy.runAsTenant('a', () => {
          return new Promise<any[]>((resolve, reject) => {
            const done = () => User.find().then(resolve, reject);
            Promise.resolve(call(done)).catch(reject);
          });
        });
        expect(names(found), `call ${n}`).toBe('A');
      }
    }
  });
});
