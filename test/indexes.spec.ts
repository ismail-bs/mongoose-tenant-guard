/** Unique fields per tenant, and checkIndexes(). */
import { describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import { type Lab, open, refused } from './support/mongo';

const setup = async () => {
  const tenancy = createTenancy();
  const lab = await open();
  const schema = (fields: any, options: any = {}) => {
    const result = new lab.m.Schema(fields, options);
    result.plugin(tenancy.plugin);
    return result;
  };
  const inTenant = (id: string, work: () => unknown): any => tenancy.runAsTenant(id, work);
  return { ...lab, tenancy, schema, inTenant };
};

const uniqueIndexes = async ({ db }: Pick<Lab, 'db'>, name: string) =>
  (await db.collection(name).indexes())
    .filter((index: any) => index.unique)
    .map((index: any) => index.key);

const duplicate = { code: 11000 };

describe('unique', () => {
  it('is per tenant: the same email in two tenants, not twice in one', async () => {
    const lab = await setup();
    const User = lab.m.model('User', lab.schema({ email: { type: String, unique: true } }));
    await User.createIndexes();
    expect(await uniqueIndexes(lab, 'users')).toEqual([{ tenantId: 1, email: 1 }]);
    await lab.inTenant('a', () => User.create({ email: 'x@y.z' }));
    await lab.inTenant('b', () => User.create({ email: 'x@y.z' }));
    await expect(lab.inTenant('a', () => User.create({ email: 'x@y.z' }))).rejects.toMatchObject(
      duplicate,
    );
  });

  it('also when Mongoose makes the indexes by itself (autoIndex)', async () => {
    const lab = await setup();
    lab.m.connection.set('autoIndex', true);
    const schema = lab.schema({ email: { type: String, unique: true } }, { autoIndex: true });
    const User = lab.m.model('User', schema);
    await User.init();
    expect(await uniqueIndexes(lab, 'users')).toEqual([{ tenantId: 1, email: 1 }]);
  });

  it('schema.index() with several fields, order kept', async () => {
    const lab = await setup();
    const schema = lab.schema({ year: Number, roll: Number });
    schema.index({ year: -1, roll: 1 }, { unique: true, name: 'roll' });
    const [, index] = schema.indexes().filter(Boolean);
    expect(index).toBeDefined();
    const Student = lab.m.model('Student', schema);
    await Student.createIndexes();
    const [own] = (await lab.db.collection('students').indexes()).filter((i: any) => i.unique);
    expect(own.name).toBe('roll');
    expect(Object.entries(own.key)).toEqual([
      ['tenantId', 1],
      ['year', -1],
      ['roll', 1],
    ]);
  });

  it('an index that has the tenant already stays as it is', async () => {
    const lab = await setup();
    const schema = lab.schema({ email: String });
    schema.index({ email: 1, tenantId: 1 }, { unique: true });
    lab.m.model('User', schema);
    const unique = schema.indexes().filter(([, options]: any) => options.unique);
    expect(Object.keys(unique[0][0])).toEqual(['email', 'tenantId']);
  });

  it('tenantUnique: false keeps it unique over all tenants', async () => {
    const lab = await setup();
    const schema = lab.schema({
      login: { type: String, unique: true, tenantUnique: false },
      code: String,
    });
    schema.index({ code: 1, login: 1 }, { unique: true, tenantUnique: false });
    const User = lab.m.model('User', schema);
    await User.createIndexes();
    expect(await uniqueIndexes(lab, 'users')).toEqual([{ login: 1 }, { code: 1, login: 1 }]);
    await lab.inTenant('a', () => User.create({ login: 'x', code: '1' }));
    const again = lab.inTenant('b', () => User.create({ login: 'x', code: '2' }));
    await expect(again).rejects.toMatchObject(duplicate);
  });

  it('sparse text: many documents may leave it out, and searches use the index', async () => {
    const lab = await setup();
    const User = lab.m.model(
      'User',
      lab.schema({ phone: { type: String, unique: true, sparse: true }, n: Number }),
    );
    await User.createIndexes();
    await lab.inTenant('a', () => User.create([{ n: 1 }, { n: 2 }, { phone: '01', n: 3 }]));
    await lab.inTenant('b', () => User.create([{ n: 1 }, { phone: '01', n: 2 }]));
    await expect(lab.inTenant('a', () => User.create({ phone: '01' }))).rejects.toMatchObject(
      duplicate,
    );
    const plan = await lab.inTenant('a', () =>
      User.findOne({ phone: '01' }).explain('executionStats'),
    );
    const { executionStats } = Array.isArray(plan) ? plan[0] : plan;
    expect(executionStats.totalDocsExamined).toBe(1);
    expect(JSON.stringify(plan)).toContain('tenantId_1_phone_1');
  });

  it('sparse number: many documents may leave it out', async () => {
    const lab = await setup();
    const User = lab.m.model(
      'User',
      lab.schema({ roll: { type: Number, unique: true, sparse: true }, n: Number }),
    );
    await User.createIndexes();
    await lab.inTenant('a', () => User.create([{ n: 1 }, { n: 2 }, { roll: 0 }]));
    await expect(lab.inTenant('a', () => User.create({ roll: 0 }))).rejects.toMatchObject(
      duplicate,
    );
  });

  it('sparse with several fields is an error at start', async () => {
    const lab = await setup();
    const schema = lab.schema({ a: String, b: String });
    schema.index({ a: 1, b: 1 }, { unique: true, sparse: true });
    await refused(() => lab.m.model('User', schema), 'CONFIGURATION');
  });

  it('in a subdocument and in a child model', async () => {
    const lab = await setup();
    const inner = new lab.m.Schema({ code: { type: String, unique: true, sparse: true } });
    const Base = lab.m.model('Base', lab.schema({ card: inner, cards: [inner] }));
    const Child = Base.discriminator(
      'Child',
      new lab.m.Schema({ badge: { type: String, unique: true, sparse: true } }),
    );
    await Base.createIndexes();
    await Child.createIndexes();
    expect(await uniqueIndexes(lab, 'bases')).toEqual([
      { tenantId: 1, 'card.code': 1 },
      { tenantId: 1, 'cards.code': 1 },
      { tenantId: 1, badge: 1 },
    ]);
    for (const id of ['a', 'b']) {
      await lab.inTenant(id, () => Child.create([{ badge: '1', card: { code: '1' } }, {}, {}]));
    }
    await expect(lab.inTenant('a', () => Child.create({ badge: '1' }))).rejects.toMatchObject(
      duplicate,
    );
    expect(await lab.tenancy.checkIndexes()).toEqual([]);
  });

  it('syncIndexes() replaces the old index', async () => {
    const lab = await setup();
    await lab.db.collection('users').createIndex({ email: 1 }, { unique: true });
    const User = lab.m.model('User', lab.schema({ email: { type: String, unique: true } }));
    await User.syncIndexes();
    expect(await uniqueIndexes(lab, 'users')).toEqual([{ tenantId: 1, email: 1 }]);
    expect(await User.syncIndexes()).toEqual([]);
  });

  it('of a model without the plugin stays as it is', async () => {
    const lab = await setup();
    lab.schema({});
    const plain = new lab.m.Schema({ email: { type: String, unique: true } });
    lab.m.model('Plain', plain);
    expect(plain.indexes()).toMatchObject([[{ email: 1 }, { unique: true }]]);
  });
});

describe('checkIndexes()', () => {
  it('finds old indexes over all tenants, and missing new ones', async () => {
    const lab = await setup();
    await lab.db.collection('users').createIndex({ email: 1 }, { unique: true });
    await lab.db.collection('users').createIndex({ name: 1 });
    const User = lab.m.model(
      'User',
      lab.schema({ email: { type: String, unique: true }, name: String }),
    );
    lab.m.model('Empty', lab.schema({ code: { type: String, unique: true } }));
    lab.m.model('Plain', new lab.m.Schema({ x: { type: String, unique: true } }));
    const users = { model: 'User', collection: 'users' };
    expect(await lab.tenancy.checkIndexes()).toEqual([
      { ...users, fields: { email: 1 }, name: 'email_1', problem: 'global' },
      { ...users, fields: { tenantId: 1, email: 1 }, problem: 'missing' },
      {
        model: 'Empty',
        collection: 'empties',
        fields: { tenantId: 1, code: 1 },
        problem: 'missing',
      },
    ]);
    await User.syncIndexes();
    expect((await lab.tenancy.checkIndexes()).map(({ model }) => model)).toEqual(['Empty']);
  });

  it('finds a sparse index that has the tenant but not the filter, as mongo-tenant makes it', async () => {
    const lab = await setup();
    const options = { unique: true, sparse: true };
    await lab.db.collection('users').createIndex({ tenantId: 1, phone: 1 }, options);
    const User = lab.m.model('User', lab.schema({ phone: { type: String, ...options } }));
    expect(await lab.tenancy.checkIndexes()).toMatchObject([
      { name: 'tenantId_1_phone_1', problem: 'sparse' },
    ]);
    await User.syncIndexes();
    expect(await lab.tenancy.checkIndexes()).toEqual([]);
  });

  it('an index that another model of the collection wants is not an old one', async () => {
    const lab = await setup();
    const login = { type: String, unique: true, tenantUnique: false };
    const Person = lab.m.model('Person', lab.schema({ name: String }));
    const Teacher = Person.discriminator('Teacher', lab.schema({ login }));
    const Other = lab.m.model('Other', lab.schema({ code: login }), 'people');
    await Teacher.createIndexes();
    await Other.createIndexes();
    expect(await lab.tenancy.checkIndexes()).toEqual([]);
    await lab.db.collection('people').createIndex({ old: 1 }, { unique: true });
    expect(await lab.tenancy.checkIndexes()).toMatchObject([{ name: 'old_1', problem: 'global' }]);
  });

  it('a view does not hide the problems of other models', async () => {
    const lab = await setup();
    lab.m.model('User', lab.schema({ email: { type: String, unique: true } }));
    await lab.db.collection('users').insertMany([
      { tenantId: 'a', email: 'a' },
      { tenantId: 'b', email: 'b' },
    ]);
    const options = { autoIndex: false, autoCreate: false };
    const View = lab.m.model('View', lab.schema({ email: String }, options), 'user_view');
    await lab.db.createCollection('user_view', { viewOn: 'users', pipeline: [] });
    await View.init();
    expect((await lab.inTenant('a', () => View.find())).map((row: any) => row.email)).toEqual([
      'a',
    ]);
    expect((await lab.tenancy.checkIndexes()).map(({ model }) => model)).toEqual(['User']);
  });

  it('unique and expires on one field is an error', async () => {
    const lab = await setup();
    const code = { type: Date, unique: true, expires: 60 };
    await refused(() => lab.m.model('Code', lab.schema({ code })), 'CONFIGURATION');
  });
});
