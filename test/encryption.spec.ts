/**
 * Together with mongoose-encryption-decryption, a plugin that also wraps the
 * collection. In both orders: no plain text may be stored, search must work, and
 * a key per tenant must find its tenant. All keys are fake.
 */
import * as encryption from 'mongoose-encryption-decryption';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import { type Lab, open, refused } from './support/mongo';

const key = (n: number) => Buffer.alloc(32, n);
const load: Record<string, number> = { a: 11, b: 22 };
const KEYS: Record<string, () => any> = {
  'one key': () => ({ keys: [{ id: 'k1', key: key(7) }], searchKey: key(8) }),
  'a key per tenant': () => ({
    tenantKeys: {
      field: 'tenantId',
      provider: encryption.createTenantKeyProvider({
        load: async (id: string) => ({
          keys: [{ id: 'k1', key: key(load[id]!) }],
          searchKey: key(load[id]! + 1),
        }),
      }),
    },
  }),
};

const CASES = Object.keys(KEYS).flatMap((keys) => [
  [keys, 'guard first'] as const,
  [keys, 'encryption first'] as const,
]);

describe.each(CASES)('%s, %s', (keys, order) => {
  const tenancy = createTenancy();
  const inA = (work: () => unknown): any => tenancy.runAsTenant('a', work);
  let lab: Lab;
  let User: any;
  let rows: any;

  beforeAll(async () => {
    lab = await open();
    const schema = new lab.m.Schema({
      name: String,
      phone: String,
      note: String,
      tenantId: String,
    });
    const plugins = [
      () => schema.plugin(tenancy.plugin),
      () =>
        schema.plugin(encryption.mongooseEncryptionDecryption, {
          ...KEYS[keys]!(),
          fields: ['phone', 'note'],
          searchable: ['phone'],
        }),
    ];
    if (order === 'encryption first') plugins.reverse();
    for (const add of plugins) add();
    User = lab.m.model('User', schema);
    rows = lab.db.collection('users');
    await inA(() => User.create({ name: 'A', phone: '0171', note: 'secret-a' }));
    await tenancy.runAsTenant('b', () =>
      User.create({ name: 'B', phone: '0171', note: 'secret-b' }),
    );
  });

  afterEach(async () => {
    const stored = JSON.stringify(await rows.find().toArray());
    expect(stored).not.toMatch(/"01\d\d"|secret-/);
  });

  it('search finds only the own document', async () => {
    const found = await inA(() => User.find({ phone: '0171' }));
    expect(found).toMatchObject([{ name: 'A', note: 'secret-a' }]);
  });

  it('save, updateOne, findOneAndUpdate, upsert', async () => {
    const read = async (name: string) => (await inA(() => User.findOne({ name }))).phone;
    await inA(async () => {
      const document = await User.findOne({ name: 'A' });
      document.phone = '0172';
      await document.save();
    });
    expect(await read('A')).toBe('0172');
    await inA(() => User.updateOne({ name: 'A' }, { phone: '0173' }));
    expect(await read('A')).toBe('0173');
    const update = () =>
      User.findOneAndUpdate({ name: 'A' }, { phone: '0174' }, { returnDocument: 'after' });
    expect((await inA(update)).phone).toBe('0174');
    await inA(() => User.updateOne({ name: 'A4' }, { phone: '0178' }, { upsert: true }));
    expect(await read('A4')).toBe('0178');
  });

  it('insertMany and bulkWrite', async () => {
    await inA(() => User.insertMany([{ name: 'A2', phone: '0175' }]));
    await inA(() =>
      User.bulkWrite([
        { insertOne: { document: { name: 'A3', phone: '0176' } } },
        { updateOne: { filter: { name: 'A2' }, update: { $set: { phone: '0177' } } } },
      ]),
    );
    const found = await inA(() => User.find({ name: { $in: ['A2', 'A3'] } }).sort('name'));
    expect(found.map((user: any) => user.phone)).toEqual(['0177', '0176']);
  });

  it('byTenant()', async () => {
    const Own = User.byTenant('a');
    await Own.create({ name: 'A5', phone: '0179' });
    const document = await Own.findOne({ phone: '0179' });
    document.phone = '0180';
    await document.save();
    expect((await Own.findOne({ name: 'A5' })).phone).toBe('0180');
  });

  it('the other tenant is untouched, and no tenant is refused', async () => {
    const found = await tenancy.runAsTenant('b', () => User.find());
    expect(found).toMatchObject([{ phone: '0171', note: 'secret-b' }]);
    await refused(() => User.find(), 'NO_TENANT');
  });
});
