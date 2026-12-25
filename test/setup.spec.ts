/** Options, the tenant field, types of ids, check(), shared(), and several tenancies. */
import { describe, expect, it, vi } from 'vitest';
import { createTenancy, TenantError } from '../src';
import { PIPELINE_UPDATE, names, open, refused } from './support/mongo';

describe('createTenancy()', () => {
  it('refuses wrong options', async () => {
    const wrong: any[] = [
      { field: '' },
      { field: 'a.b' },
      { field: '$x' },
      { field: '_id' },
      { field: 5 },
      { idType: 'uuid' },
      { idType: 'toString' },
    ];
    for (const options of wrong) await refused(() => createTenancy(options), 'CONFIGURATION');
  });

  it('errors have a name, a code and no values', async () => {
    const tenancy = createTenancy();
    const error = await refused(() => tenancy.runAsTenant('' as any, () => 1));
    expect(error).toBeInstanceOf(TenantError);
    expect(error.name).toBe('TenantError');
    const { m } = await open({ connect: false });
    const schema = new m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    const Item = m.model('Item', schema);
    const other = await refused(() =>
      tenancy.runAsTenant('SECRET-1', () => Item.collection.insertOne({ tenantId: 'SECRET-2' })),
    );
    expect(other.message).not.toContain('SECRET');
  });
});

it('a second copy of the package works together with the first one, as in Next.js', async () => {
  vi.resetModules();
  const other = await import('../src');
  expect(other.TenantError).not.toBe(TenantError);
  const { m } = await open();
  const make = (tenancy: any, name: string) => {
    const schema = new m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    return m.model(name, schema, 'items');
  };
  const [first, second] = [createTenancy(), other.createTenancy()];
  const [One, Two] = [make(first, 'One'), make(second, 'Two')];
  await first.runAsTenant('a', () => One.create({ name: 'x' }));
  expect(names(await second.runAsTenant('a', () => One.find()))).toBe('x');
  expect(names(await first.runAsTenant('a', () => Two.find()))).toBe('x');
  expect(names(await Two.byTenant('a').find())).toBe('x');
  await refused(() => first.runAsTenant('b', () => Two.collection.watch()), 'NOT_ALLOWED');
  const error = await Two.find().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(TenantError);
  expect(error).toBeInstanceOf(other.TenantError);
  expect(new Error('x')).not.toBeInstanceOf(TenantError);
  class Own extends TenantError {}
  expect(error).not.toBeInstanceOf(Own);
  expect(new Own('NO_TENANT', 'x')).toBeInstanceOf(Own);
});

describe('the tenant field', () => {
  it('is added with an index, under the name of the option', async () => {
    const tenancy = createTenancy({ field: 'schoolId' });
    const { m, db } = await open();
    const schema = new m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    schema.plugin(tenancy.plugin); // Twice is the same as once.
    expect(schema.indexes()).toMatchObject([[{ schoolId: 1 }, {}]]);
    const Student = m.model('Student', schema);
    await tenancy.runAsTenant('a', () => Student.create({ name: 'A1' }));
    expect(await db.collection('students').findOne()).toMatchObject({ schoolId: 'a' });
    await refused(
      () => tenancy.runAsTenant('b', () => Student.create({ name: 'x', schoolId: 'a' })),
      'OTHER_TENANT',
    );
  });

  it('may be declared, with validators, but not with another type', async () => {
    const tenancy = createTenancy();
    const { m, db } = await open();
    const schema = new m.Schema({ name: String, tenantId: { type: String, required: true } });
    schema.plugin(tenancy.plugin);
    const Item = m.model('Item', schema);
    await tenancy.runAsTenant('a', () => Item.create({ name: 'A1' }));
    expect(await db.collection('items').countDocuments({ tenantId: 'a' })).toBe(1);
    const wrong = new m.Schema({ tenantId: Number });
    await refused(() => wrong.plugin(tenancy.plugin), 'CONFIGURATION');
  });

  it('cannot change its value', async () => {
    const { m } = await open({ connect: false });
    for (const extra of [{ lowercase: true }, { trim: true }, { get: () => 'x' }]) {
      const schema = new m.Schema({ tenantId: { type: String, ...extra } });
      await refused(() => schema.plugin(createTenancy().plugin), 'CONFIGURATION');
    }
  });

  it('can be immutable', async () => {
    const tenancy = createTenancy();
    const { m, db } = await open();
    const tenantId = { type: String, immutable: true, index: true };
    const schema = new m.Schema({ name: String, tenantId });
    schema.plugin(tenancy.plugin);
    const Item = m.model('Item', schema);
    await tenancy.runAsTenant('a', async () => {
      const item = await Item.create({ name: 'A1' });
      item.name = 'A2';
      await item.save();
      await Item.insertMany([{ name: 'A3' }]);
      await Item.updateOne({ name: 'A4' }, { $set: { name: 'A4' } }, { upsert: true });
      await Item.bulkWrite([{ insertOne: { document: { name: 'A5' } } }]);
      const other = await Item.findOne({ name: 'A3' });
      other.tenantId = 'b'; // Mongoose ignores it.
      await other.save();
      expect(names(await Item.find().sort({ name: 1 }))).toBe('A2,A3,A4,A5');
    });
    await Item.byTenant('b').create({ name: 'B1' });
    expect(await db.collection('items').countDocuments({ tenantId: 'a' })).toBe(4);
    expect(await db.collection('items').countDocuments({ tenantId: 'b' })).toBe(1);
    // Old documents: Mongoose leaves the field out of an update, so the docs name this way.
    await db.collection('items').insertMany([{ name: 'O1' }, { name: 'O2', tenantId: null }]);
    await tenancy.runForAllTenants('give old documents a tenant', () =>
      Item.collection.updateMany({ tenantId: null }, { $set: { tenantId: 'c' } }),
    );
    expect(names(await Item.byTenant('c').find().sort({ name: 1 }))).toBe('O1,O2');
    // Together with a setter of the application, it is still refused.
    const both = new m.Schema({ tenantId: { ...tenantId, lowercase: true } });
    await refused(() => both.plugin(createTenancy().plugin), 'CONFIGURATION');
  });

  it('needs a schema without another byTenant()', async () => {
    const tenancy = createTenancy();
    const { m } = await open({ connect: false });
    const schema = new m.Schema({ name: String });
    schema.static('byTenant', () => null);
    await refused(() => schema.plugin(tenancy.plugin), 'CONFIGURATION');
    await refused(() => tenancy.plugin({}), 'CONFIGURATION');
  });
});

describe('idType', () => {
  it('objectId: stored as ObjectId, also when given as text', async () => {
    const tenancy = createTenancy({ idType: 'objectId' });
    const early = new (await open({ connect: false })).m.Types.ObjectId();
    await refused(() => tenancy.runAsTenant(early, () => 1), 'CONFIGURATION');
    const { m, db } = await open();
    const { ObjectId } = m.Types;
    const schema = new m.Schema({ name: String, n: Number });
    schema.plugin(tenancy.plugin);
    const Item = m.model('Item', schema);
    const [one, two] = [new ObjectId(), new ObjectId()];
    const upsert = { upsert: true };
    await tenancy.runAsTenant(one, () => Item.create({ name: 'x' }));
    await tenancy.runAsTenant(String(one), () => Item.updateOne({ name: 'y' }, { n: 1 }, upsert));
    await tenancy.runAsTenant(two, () => Item.create({ name: 'z' }));
    expect(names(await tenancy.runAsTenant(String(one), () => Item.find()))).toBe('x,y');
    expect(names(await Item.byTenant(one).aggregate([{ $match: {} }]))).toBe('x,y');
    await tenancy.runAsTenant(one, async () => {
      const document = await Item.findOne({ name: 'x' });
      document.n = 4;
      await document.save();
      await Item.updateMany({}, [{ $set: { n: 7 } }], PIPELINE_UPDATE);
    });
    const rows = await db.collection('items').find().toArray();
    expect(rows.every((row: any) => row.tenantId?._bsontype?.startsWith('Object'))).toBe(true);
    expect(rows.filter((row: any) => row.n === 7)).toHaveLength(2);
    for (const id of ['nope', 5, '', { $ne: null }] as any[]) {
      await refused(() => tenancy.runAsTenant(id, () => 1), 'INVALID_TENANT_ID');
    }
  });

  it('number: stored as a number, and text is refused', async () => {
    const tenancy = createTenancy({ idType: 'number' });
    const { m, db } = await open();
    const schema = new m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    const Item = m.model('Item', schema);
    await tenancy.runAsTenant(1, () => Item.create({ name: 'one' }));
    await Item.byTenant(2).create({ name: 'two' });
    expect(names(await tenancy.runAsTenant(1, () => Item.find()))).toBe('one');
    expect(await db.collection('items').countDocuments({ tenantId: 2 })).toBe(1);
    await refused(() => tenancy.runAsTenant('1', () => 1), 'INVALID_TENANT_ID');
    await refused(() => tenancy.runAsTenant(Infinity, () => 1), 'INVALID_TENANT_ID');
    // JSON.parse() gives this one also for 9007199254740993.
    await refused(() => tenancy.runAsTenant(9007199254740992, () => 1), 'INVALID_TENANT_ID');
    await refused(() => createTenancy().runAsTenant(2 ** 53, () => 1), 'INVALID_TENANT_ID');
    expect(await tenancy.runAsTenant(Number.MAX_SAFE_INTEGER, () => 1)).toBe(1);
    // Nor can it be stored, where no tenant could read it.
    await refused(() =>
      tenancy.runForAllTenants('test', () => Item.collection.insertOne({ tenantId: 2 ** 53 })),
    );
  });
});

it('ids that MongoDB would mix up or could not compare are refused, unusual ones work', async () => {
  const { m, db } = await open();
  const tenancy = createTenancy();
  const schema = new m.Schema({ name: String });
  schema.plugin(tenancy.plugin);
  const Item = m.model('Item', schema);
  for (const id of ['', 'x\ud800', 'x\udbff', 'a\0b', 'x'.repeat(1001)]) {
    await refused(() => tenancy.runAsTenant(id, () => Item.find()), 'INVALID_TENANT_ID');
  }
  const ids = [
    'x\ufffd',
    'a\u2028b',
    'a\u2029b',
    'a\nb',
    'a/b',
    '.*',
    '$tenantId',
    '\\',
    '^😀$',
    'é',
  ];
  ids.push('e\u0301', 'x'.repeat(1000), 'a b', ' a', 'a ');
  for (const id of ids) await tenancy.runAsTenant(id, () => Item.create({ name: id }));
  expect(await db.collection('items').countDocuments()).toBe(ids.length);
  for (const id of ids) {
    const work = () => Item.find({ $or: [{ $expr: { $gt: [{ $strLenCP: '$name' }, 0] } }] });
    expect(names(await tenancy.runAsTenant(id, work))).toBe(id);
  }
});

describe('check() and shared()', () => {
  it('find a forgotten model', async () => {
    const tenancy = createTenancy();
    const { m } = await open({ connect: false });
    await refused(() => tenancy.check(), 'CONFIGURATION');
    const schema = new m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    m.model('Student', schema);
    tenancy.check();
    const Shop = m.model('Shop', new m.Schema({ name: String }));
    const City = m.createConnection().model('City', new m.Schema({ name: String }));
    const error = await refused(() => tenancy.check(), 'CONFIGURATION');
    expect(error.message).toContain('"Shop"');
    expect(error.message).toContain('"City"');
    tenancy.shared(Shop, City);
    tenancy.check();
  });

  it('a protected collection cannot be shared, in both orders', async () => {
    const tenancy = createTenancy();
    const { m } = await open({ connect: false });
    const schema = new m.Schema({ name: String });
    schema.plugin(tenancy.plugin);
    const Student = m.model('Student', schema);
    await refused(() => tenancy.shared('students'), 'CONFIGURATION');
    await refused(() => tenancy.shared(Student), 'CONFIGURATION');
    await refused(() => tenancy.shared(undefined as any), 'CONFIGURATION');
    tenancy.shared('teachers');
    await refused(() => m.model('Teacher', schema.clone()), 'CONFIGURATION');
  });
});

it('a model that was there before the tenancy is protected on the same collection', async () => {
  const { m, db } = await open();
  await db.collection('items').insertOne({ name: 'x', tenantId: 'b' });
  const Before = m.model('Before', new m.Schema({ name: String }), 'items');
  const others = [undefined, { useCache: true }].map((options) =>
    m.connection.useDb(m.connection.name, options).model('Other', Before.schema.clone(), 'items'),
  );
  const tenancy = createTenancy();
  const schema = new m.Schema({ name: String });
  schema.plugin(tenancy.plugin);
  m.model('Item', schema, 'items');
  await refused(() => Before.find(), 'NO_TENANT');
  for (const Other of others) await refused(() => Other.find(), 'NO_TENANT');
  expect(await tenancy.runAsTenant('a', () => Before.find())).toEqual([]);
});

it('a schema is protected on another Mongoose instance than its own', async () => {
  const [own, other] = [await open({ connect: false }), await open()];
  const tenancy = createTenancy();
  const schema = new own.m.Schema({ name: String });
  schema.plugin(tenancy.plugin);
  const Item = other.m.model('Item', schema);
  await other.db.collection('items').insertOne({ name: 'x', tenantId: 'b' });
  await refused(() => Item.find(), 'NO_TENANT');
  expect(await tenancy.runAsTenant('a', () => Item.find())).toEqual([]);
  expect(names(await tenancy.byTenant(Item, 'b').find())).toBe('x');
});

it('an embedded schema with the plugin does not store the tenant again', async () => {
  const { m, db } = await open();
  const tenancy = createTenancy();
  m.plugin(tenancy.plugin); // For every schema, also embedded ones.
  const line = new m.Schema({ name: String }, { _id: false });
  const Order = m.model('Order', new m.Schema({ lines: [line], first: line }));
  await tenancy.runAsTenant('a', () =>
    Order.create({ lines: [{ name: 'x' }], first: { name: 'y' } }),
  );
  expect(await db.collection('orders').findOne({}, { projection: { _id: 0, __v: 0 } })).toEqual({
    tenantId: 'a',
    lines: [{ name: 'x' }],
    first: { name: 'y' },
  });
});

describe('several tenancies', () => {
  it('with the same options on one Mongoose are the same one, as after a reload in development', async () => {
    const { m } = await open();
    const make = (name: string) => {
      const tenancy = createTenancy();
      const schema = new m.Schema({ name: String });
      schema.plugin(tenancy.plugin);
      return { tenancy, Model: m.model(name, schema) };
    };
    const [first, second] = [make('One'), make('Two')];
    // What a later copy has shared before it saw a schema counts too.
    const later = createTenancy();
    later.shared('cities');
    later.plugin(new m.Schema({}));
    const join = [{ $lookup: { from: 'cities', pipeline: [], as: 'all' } }];
    await first.tenancy.runAsTenant('a', () => first.Model.aggregate(join));
    await first.tenancy.runAsTenant('a', () => second.Model.create({ name: 'x' }));
    expect(names(await second.tenancy.runAsTenant('a', () => second.Model.find()))).toBe('x');
    await refused(() => first.Model.find(), 'NO_TENANT');
  });

  it('with other options on one Mongoose are refused', async () => {
    const { m } = await open({ connect: false });
    new m.Schema({}).plugin(createTenancy().plugin);
    const other = createTenancy({ field: 'other' });
    await refused(() => new m.Schema({}).plugin(other.plugin), 'CONFIGURATION');
  });

  it('on two Mongoose instances are independent', async () => {
    const [one, two] = [await open(), await open()];
    const [first, second] = [createTenancy(), createTenancy({ field: 'schoolId' })];
    const make = ({ m }: any, { plugin }: any) => {
      const schema = new m.Schema({ name: String });
      schema.plugin(plugin);
      return m.model('Item', schema);
    };
    const [One, Two] = [make(one, first), make(two, second)];
    await first.runAsTenant('a', () => One.create({ name: 'x' }));
    await second.runAsTenant('a', () => Two.create({ name: 'y' }));
    await refused(() => first.runAsTenant('a', () => Two.find()), 'NO_TENANT');
    expect(await two.db.collection('items').findOne()).toMatchObject({ schoolId: 'a' });
  });
});

it('hooks and validators of the user see the tenant', async () => {
  const tenancy = createTenancy();
  const { m } = await open();
  const seen: unknown[] = [];
  const child = new m.Schema({ x: Number });
  const schema = new m.Schema({ name: String, children: [child], one: child });
  schema.plugin(tenancy.plugin);
  schema.pre('save', function (this: any) {
    seen.push(this.tenantId);
  });
  schema.pre('find', function (this: any) {
    seen.push(this.getFilter().tenantId);
  });
  const Item = m.model('Item', schema);
  await tenancy.runAsTenant('a', () => Item.create({ name: 'x', children: [{ x: 1 }], one: {} }));
  await tenancy.runAsTenant('a', () => Item.find({}));
  expect(seen).toEqual(['a', 'a']);
});
