/**
 * estimatedDocumentCount() of a tenant, which MongoDB can only estimate for all
 * of them together, and mongoose-paginate-v2, which calls it without a filter.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import paginate from 'mongoose-paginate-v2';
import { createTenancy } from '../src';
import { type Lab, MAJOR, open, refused } from './support/mongo';

const tenancy = createTenancy();
const as = (id: string, work: () => unknown): any => tenancy.runAsTenant(id, work);
let lab: Lab;
const models: any[] = [];

beforeAll(async () => {
  lab = await open();
  for (const [name, plugins] of [
    ['First', [tenancy.plugin, paginate]],
    ['Last', [paginate, tenancy.plugin]],
  ] as const) {
    const schema = new lab.m.Schema({ n: Number });
    for (const plugin of plugins) schema.plugin(plugin);
    const Model = lab.m.model(name, schema);
    const rows = (tenantId: string, count: number) =>
      Array.from({ length: count }, (_, n) => ({ tenantId, n }));
    await lab.db.collection(Model.collection.name).insertMany([...rows('a', 3), ...rows('b', 7)]);
    models.push(Model);
  }
});

describe('estimatedDocumentCount()', () => {
  it('counts the documents of the tenant, on every way', async () => {
    const [Model] = models;
    expect(await as('a', () => Model.estimatedDocumentCount())).toBe(3);
    expect(await as('b', () => Model.estimatedDocumentCount({ maxTimeMS: 5000 }))).toBe(7);
    expect(await as('a', () => Model.collection.estimatedDocumentCount())).toBe(3);
    expect(await as('nobody', () => Model.estimatedDocumentCount())).toBe(0);
    expect(await Model.byTenant('a').estimatedDocumentCount()).toBe(3);
    expect(await as('b', () => Model.byTenant('a').estimatedDocumentCount())).toBe(3);
    const all = () => Model.estimatedDocumentCount();
    expect(await tenancy.runForAllTenants('test', all)).toBe(10);
    await refused(() => Model.estimatedDocumentCount(), 'NO_TENANT');
  });

  it('does not look at the options that an estimate ignores', async () => {
    const [Model] = models;
    const works = [
      () => Model.find().limit(2).estimatedDocumentCount(),
      () => Model.find().skip(2).estimatedDocumentCount(),
      () => Model.collection.estimatedDocumentCount({ limit: 0, hint: 'none', explain: true }),
      () => Model.collection.estimatedDocumentCount(null),
    ];
    for (const work of works) expect(await as('b', work)).toBe(7);
  });

  it('takes no option that counts somewhere else', async () => {
    const [Model] = models;
    for (const options of [{ dbName: 'x' }, { out: 'x' }, { authdb: 'x' }]) {
      const count = () => Model.collection.estimatedDocumentCount(options);
      await refused(() => as('a', count), 'NOT_ALLOWED');
    }
  });

  it('before connecting, in a transaction, and with a model without the plugin', async () => {
    const late = await open({ connect: false });
    const schema = new late.m.Schema({ n: Number });
    schema.plugin(tenancy.plugin);
    const Late = late.m.model('Late', schema);
    await late.db.collection('lates').insertMany([{ tenantId: 'a' }, { tenantId: 'b' }]);
    const waiting = as('a', () => Late.estimatedDocumentCount());
    await late.connect();
    expect(await waiting).toBe(1);

    const [Model] = models;
    const session = await lab.m.startSession();
    await session.withTransaction(async () => {
      const count = () => Model.collection.estimatedDocumentCount({ session });
      await as('a', () => Model.create([{ n: 9 }], { session }));
      expect(await as('a', count)).toBe(4);
      await session.abortTransaction();
    });
    await session.endSession();
    expect(await as('a', () => Model.estimatedDocumentCount())).toBe(3);

    const Other = lab.m.model('Other', new lab.m.Schema({ n: Number }), Model.collection.name);
    expect(await as('a', () => Other.estimatedDocumentCount())).toBe(3);
    await refused(() => Other.estimatedDocumentCount(), 'NO_TENANT');
  });

  it.runIf(MAJOR === 6)('with a callback', async () => {
    const [Model] = models;
    const count = await new Promise((resolve) => {
      void as(
        'a',
        () => void Model.estimatedDocumentCount((_: unknown, found: number) => resolve(found)),
      );
    });
    expect(count).toBe(3);
  });
});

it('mongoose-paginate-v2 works, whichever plugin is first', async () => {
  for (const Model of models) {
    for (const filter of [{}, { n: { $gte: 0 } }]) {
      const page = await as('a', () => Model.paginate(filter, { limit: 2, sort: 'n' }));
      expect(page).toMatchObject({ totalDocs: 3, totalPages: 2, hasNextPage: true });
      expect(page.docs.map((row: any) => row.tenantId)).toEqual(['a', 'a']);
    }
    await refused(() => Model.paginate({}), 'NO_TENANT');
  }
});
