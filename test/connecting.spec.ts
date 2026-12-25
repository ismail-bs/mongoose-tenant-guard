/**
 * Work that starts before the connection is open. Mongoose keeps it in a list
 * and runs it later, from another place: it must run for the tenant that asked.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import { type Lab, MAJOR, MINOR, QUIET, names, open, refused, uri } from './support/mongo';

const tenancy = createTenancy();
const low = <T>(work: () => T) => tenancy.runAsTenant('acme', work);
let lab: Lab;

beforeAll(async () => {
  lab = await open({ connect: false });
  await lab.db.collection('items').insertMany([
    { name: 'low', tenantId: 'acme' },
    { name: 'UP', tenantId: 'ACME' },
  ]);
  await lab.db.collection('items').updateMany({}, [{ $set: { friend: '$_id' } }]);
});

/** Starts work on a closed connection, and opens the connection in the context of another tenant. */
async function early(work: (Item: any) => unknown): Promise<any> {
  const connection = lab.m.createConnection();
  connection.set('bufferTimeoutMS', 5000);
  const schema = new lab.m.Schema({
    name: String,
    n: Number,
    friend: { type: lab.m.Schema.Types.ObjectId, ref: 'Item' },
  });
  schema.plugin(tenancy.plugin);
  const promise = Promise.resolve(work(connection.model('Item', schema, 'items')));
  promise.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  await tenancy.runAsTenant('ACME', () => connection.openUri(uri(lab.name), QUIET));
  try {
    return await promise;
  } finally {
    await connection.close();
  }
}

const drain = async (cursor: any) => {
  const found = [];
  let document;
  while ((document = await cursor.next())) found.push(document);
  return found;
};

describe('before connecting', () => {
  const READS: Record<string, (Item: any) => unknown> = {
    'find()': (Item) => low(() => Item.find()),
    'aggregate()': (Item) => low(() => Item.aggregate([{ $match: {} }])),
    'find().cursor()': (Item) => low(() => drain(Item.find().cursor())),
    'aggregate().cursor()': (Item) => low(() => drain(Item.aggregate([{ $match: {} }]).cursor())),
    'byTenant().find()': (Item) => Item.byTenant('acme').find(),
    'byTenant().find().cursor()': (Item) => drain(Item.byTenant('acme').find().cursor()),
    'byTenant().aggregate().cursor()': (Item) =>
      drain(
        Item.byTenant('acme')
          .aggregate([{ $match: {} }])
          .cursor(),
      ),
  };
  it.each(Object.entries(READS))('%s', async (name, work) => {
    // Mongoose 7.0 fails here without this package too: "cursor.toArray is not a function".
    if (name === 'aggregate()' && MINOR === '7.0') return;
    expect(names(await early(work))).toBe('low');
  });

  it('find().populate()', async () => {
    const [document] = await early((Item) => low(() => Item.find().populate('friend')));
    expect(document.friend.name).toBe('low');
  });

  it('create() and updateMany()', async () => {
    const result = await early((Item) => low(() => Item.updateMany({}, { n: 1 })));
    expect(result.matchedCount).toBe(1);
    await early((Item) => low(() => Item.create({ name: 'new' })));
    expect(await lab.db.collection('items').findOne({ name: 'new' })).toMatchObject({
      tenantId: 'acme',
    });
    await lab.db.collection('items').deleteOne({ name: 'new' });
  });

  it('without a tenant is refused', async () => {
    await refused(() => early((Item) => Item.find()), 'NO_TENANT');
    await refused(() => early((Item) => Item.create({ name: 'x' })), 'NO_TENANT');
  });

  it.runIf(MAJOR === 6)('callbacks of Mongoose 6 keep their tenant', async () => {
    const found = await early(
      (Item) =>
        new Promise((resolve, reject) => {
          void low(() => {
            Item.findOne({}, (first: any) => {
              if (first) reject(first);
              else Item.find({}, (e: any, all: any) => (e ? reject(e) : resolve(all)));
            });
          });
        }),
    );
    expect(names(found)).toBe('low');
  });

  it('a call that waits too long gives the error of Mongoose', async () => {
    const connection = lab.m.createConnection();
    connection.set('bufferTimeoutMS', 30);
    const schema = new lab.m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    const Item = connection.model('Item', schema, 'items');
    await expect(low(() => Item.findOne())).rejects.toThrow('buffering timed out');
    expect(connection.collections.items.queue).toHaveLength(0);
    await connection.close();
  });
});

describe.runIf(MAJOR === 6)('callbacks (Mongoose 6)', () => {
  it('of a cursor run in the tenant that made it, also if they wait for a free connection', async () => {
    const one = await open({ connect: false });
    const schema = new one.m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    const Item = one.m.model('Item', schema, 'items');
    await one.m.connect(uri(one.name), { maxPoolSize: 1, autoIndex: false, autoCreate: false });
    await one.db.collection('items').insertMany([{ tenantId: 'a' }, { tenantId: 'b' }]);
    const read = (id: string, isClone: boolean) =>
      new Promise((resolve, reject) => {
        void tenancy.runAsTenant(id, () => {
          const cursor: any = Item.collection.find({});
          (isClone ? cursor.clone() : cursor).toArray((error: unknown) =>
            error ? reject(error) : resolve([id, tenancy.currentTenant()]),
          );
        });
      });
    const ids = Array.from({ length: 20 }, (_, n) => 'ab'[n % 2]!);
    const seen = await Promise.all(ids.map((id, n) => read(id, n % 3 === 0)));
    expect(seen).toEqual(ids.map((id) => [id, id]));
  });

  it('keep their tenant when they have to wait for a free connection', async () => {
    const connection = lab.m.createConnection(uri(lab.name), { ...QUIET, maxPoolSize: 1 });
    const schema = new lab.m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    const Item = connection.model('Item', schema, 'items');
    const chain = (id: string) =>
      new Promise<any>((resolve, reject) => {
        void tenancy.runAsTenant(id, () => {
          Item.findOne({}, (first: any) => {
            if (first) reject(first);
            else Item.find({}, (e: any, all: any) => (e ? reject(e) : resolve(all)));
          });
        });
      });
    const ids = Array.from({ length: 60 }, (_, i) => (i % 2 ? 'acme' : 'ACME'));
    const found = await Promise.all(ids.map(chain));
    found.forEach((all, i) => expect(names(all)).toBe(i % 2 ? 'low' : 'UP'));
    await connection.close();
  });

  it('get the error, and never a direct one', async () => {
    await lab.connect();
    const schema = new lab.m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    const Item = lab.m.model('Item', schema, 'items');
    const call = (work: (done: (error: any, value: any) => void) => void) =>
      new Promise((resolve, reject) =>
        work((error, value) => (error ? reject(error) : resolve(value))),
      );
    await refused(() => call((done) => Item.find({}, done)), 'NO_TENANT');
    await refused(() => call((done) => Item.insertMany([{ name: 'x' }], done)), 'NO_TENANT');
    await refused(() => call((done) => Item.collection.deleteMany({}, done)), 'NO_TENANT');
    await refused(
      () => call((done) => lab.m.connection.dropCollection('items', done)),
      'NO_TENANT',
    );
    const document = await low(() => Item.findOne());
    await refused(
      () => tenancy.runAsTenant('ACME', () => call((done) => document.save(done))),
      'OTHER_TENANT',
    );
    // With braces: a query with a callback has run already, and must not be awaited too.
    const find = (done: any) =>
      void low(() => {
        Item.find({}, done);
      });
    expect(names((await call(find)) as any)).toBe('low');
  });
});
