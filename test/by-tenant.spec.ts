/** byTenant() used the way users of mongo-tenant write it: no runAsTenant() anywhere. */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import { type Lab, names, open, refused } from './support/mongo';

const tenancy = createTenancy();
let lab: Lab;
let Student: any;
let Star: any;
let A: any;
let B: any;
let students: any;

beforeAll(async () => {
  lab = await open();
  const { Schema } = lab.m;
  const teacher = new Schema({ name: String });
  teacher.plugin(tenancy.plugin);
  lab.m.model('Teacher', teacher);
  lab.m.model('City', new Schema({ name: String }));

  const schema = new Schema(
    { name: String, score: Number, teacher: { type: Schema.Types.ObjectId, ref: 'Teacher' } },
    { discriminatorKey: 'kind' },
  );
  schema.plugin(tenancy.plugin);
  schema.static('good', function (this: any) {
    return this.find({ score: { $gt: 5 } });
  });
  schema.static('whose', function (this: any) {
    return this.getTenantId();
  });
  schema.static('countGood', async function (this: any) {
    await null;
    return this.countDocuments({ score: { $gt: 5 } });
  });
  schema.static('each', async function* (this: any) {
    for (const document of await this.db.model('Student').find()) yield document;
  });
  schema.method('friends', function (this: any) {
    return this.constructor.find({ _id: { $ne: this._id } });
  });
  schema.method('countFriends', async function (this: any) {
    return (await this.constructor.find({ _id: { $ne: this._id } })).length;
  });
  schema.query.byName = function (this: any, name: string) {
    return this.where({ name });
  };
  schema.virtual('upper').get(function (this: any) {
    return this.name.toUpperCase();
  });
  Student = lab.m.model('Student', schema);
  const star = new Schema({ rank: Number });
  star.method('others', async function (this: any) {
    return names(await this.constructor.find({ _id: { $ne: this._id } }));
  });
  Star = Student.discriminator('Star', star);
  students = lab.db.collection('students');
  A = Student.byTenant('a');
  B = Student.byTenant('b');
});

beforeEach(async () => {
  await students.deleteMany({});
  await lab.db.collection('teachers').deleteMany({});
  const Teacher = lab.m.model('Teacher');
  const ofA = await Teacher.byTenant('a').create({ name: 'TA' });
  const ofB = await Teacher.byTenant('b').create({ name: 'TB' });
  await A.create([
    { name: 'A1', score: 9, teacher: ofA._id },
    { name: 'A2', score: 1, teacher: ofB._id },
  ]);
  await B.create({ name: 'B1', score: 9, teacher: ofB._id });
});

describe('queries', () => {
  it('find, chain, count, distinct, exists', async () => {
    expect(names(await A.find())).toBe('A1,A2');
    expect(names(await A.find().where('score').gt(5).sort('name').limit(5).lean())).toBe('A1');
    expect(names(await A.find().clone())).toBe('A1,A2');
    expect(await A.countDocuments()).toBe(2);
    expect((await A.distinct('name')).sort()).toEqual(['A1', 'A2']);
    expect(await A.exists({ name: 'B1' })).toBeNull();
    await expect(A.findOne({ name: 'B1' }).orFail()).rejects.toThrow('No document found');
    expect(await A.find().explain()).toBeTruthy();
  });

  it('transform()', async () => {
    const nameOf = (Model: any) =>
      Model.findOne({ name: 'A1' })
        .orFail()
        .transform((document: any) => document.name);
    // Mongoose 7.0 to 8.0 give undefined here, also without this package.
    const City = lab.m.model('City');
    await City.create({ name: 'A1' });
    expect(await nameOf(A)).toBe(await nameOf(City));
    expect(await A.find({ name: 'A1' }).transform((rows: any[]) => rows.length)).toBe(1);
  });

  it('cursors and aggregates, read wherever', async () => {
    const found = [];
    for await (const document of A.find()) found.push(document);
    const cursor = A.find().cursor();
    let document;
    while ((document = await cursor.next())) found.push(document);
    for await (const row of A.aggregate([{ $match: {} }])) found.push(row);
    expect(names(found)).toBe('A1,A1,A1,A2,A2,A2');
    const [total] = await A.aggregate()
      .match({})
      .group({ _id: null, n: { $sum: 1 } });
    expect(total.n).toBe(2);
  });

  it('populate finds own documents and not those of others', async () => {
    const [first, second] = await A.find().populate('teacher').sort('name');
    expect(first.teacher.name).toBe('TA');
    expect(second.teacher).toBeNull();
    const document = await A.findOne({ name: 'A2' });
    await document.populate('teacher');
    expect(document.teacher).toBeNull();
  });

  it('own statics, methods, query helpers and virtuals', async () => {
    expect(names(await A.good())).toBe('A1');
    expect(await A.countGood()).toBe(1);
    expect(names(await A.find().byName('B1'))).toBe('');
    const document = await A.findOne({ name: 'A1' });
    expect(names(await document.friends())).toBe('A2');
    expect(await document.countFriends()).toBe(1);
    expect(document.upper).toBe('A1');
    const found = [];
    for await (const own of A.each()) found.push(own);
    expect(names(found)).toBe('A1,A2');
  });

  it('toConstructor(), collection, model(), discriminators', async () => {
    const Query = A.find().toConstructor();
    expect(names(await new Query())).toBe('A1,A2');
    expect(names(await Query())).toBe('A1,A2');
    expect(names(await A.collection.find({}).toArray())).toBe('A1,A2');
    expect(names(await A.model('Teacher').find())).toBe('TA');
    expect(A.model('City').modelName).toBe('City');
    await A.discriminators.Star.create({ name: 'S1' });
    expect(names(await A.discriminators.Star.find())).toBe('S1');
    expect(lab.m.model('Teacher').byTenant('a').discriminators).toBeUndefined();
  });

  it('getTenantId(), hasTenantContext, byTenant(), instanceof', async () => {
    expect(A.getTenantId()).toBe('a');
    expect(A.hasTenantContext).toBe(true);
    expect(names(await A.byTenant('b').find())).toBe('B1');
    const document = await A.findOne();
    expect(document).toBeInstanceOf(A);
    expect(document).toBeInstanceOf(Student);
    expect(A.modelName).toBe('Student');
  });

  it('100 at the same time', async () => {
    const all = await Promise.all(
      Array.from({ length: 100 }, (_, i) => (i % 2 ? A : B).find().lean()),
    );
    all.forEach((found, i) => expect(names(found)).toBe(i % 2 ? 'A1,A2' : 'B1'));
  });
});

describe('documents', () => {
  it('load, change and save later', async () => {
    const document = await A.findOne({ name: 'A1' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    document.score = 10;
    await document.save();
    expect(await students.findOne({ name: 'A1' })).toMatchObject({ score: 10, tenantId: 'a' });
  });

  it('new, save, updateOne, deleteOne', async () => {
    const document = new A({ name: 'A3', score: 3 });
    expect(document.tenantId).toBe('a');
    await document.save();
    await document.updateOne({ score: 4 });
    expect(await students.findOne({ name: 'A3' })).toMatchObject({ score: 4, tenantId: 'a' });
    await document.deleteOne();
    expect(await students.countDocuments({ name: 'A3' })).toBe(0);
  });

  it('new with another tenant gets the own one, as in mongo-tenant', () => {
    expect(new A({ name: 'x', tenantId: 'b' }).tenantId).toBe('a');
  });

  it('insertMany and bulkSave', async () => {
    const [document] = await A.insertMany([{ name: 'A4', score: 4 }]);
    document.score = 5;
    await document.save();
    document.score = 6;
    if (Student.bulkSave) await A.bulkSave([document]);
    else await document.save();
    expect(await students.findOne({ name: 'A4' })).toMatchObject({ score: 6, tenantId: 'a' });
  });

  it('the tenant of a loaded document cannot be changed', async () => {
    const document = await A.findOne({ name: 'A1' });
    document.tenantId = 'b';
    await refused(() => document.save(), 'OTHER_TENANT');
  });

  it('for await: save each', async () => {
    let score = 100;
    for await (const document of A.find()) {
      document.score = score++;
      await document.save();
    }
    expect(await students.countDocuments({ score: { $gte: 100 }, tenantId: 'a' })).toBe(2);
  });
});

it('own statics can ask for the tenant, as with mongo-tenant', () => {
  expect(A.whose()).toBe('a');
  expect(B.whose()).toBe('b');
});

describe('together with runAsTenant()', () => {
  const inB = (work: () => unknown): any => tenancy.runAsTenant('b', work);

  it('byTenant(a) inside runAsTenant(b) is a', async () => {
    expect(names(await inB(() => A.find()))).toBe('A1,A2');
    expect(names(await inB(() => Student.find()))).toBe('B1');
    expect(names(await tenancy.runAsTenant('a', () => Student.byTenant('b').find()))).toBe('B1');
  });

  it('documents of a do not work inside b', async () => {
    const document = await A.findOne({ name: 'A1' });
    document.score = 1;
    for (const name of ['save', 'validate', 'updateOne', 'deleteOne', 'friends', 'countFriends']) {
      await refused(() => inB(() => document[name]()), 'OTHER_TENANT');
    }
    await refused(() => inB(() => document.populate('teacher')), 'OTHER_TENANT');
    // The same for one that was loaded in runAsTenant().
    const other = await tenancy.runAsTenant<any>('a', () => Student.findOne({ name: 'A1' }));
    other.score = 1;
    await refused(() => inB(() => other.save()), 'OTHER_TENANT');
    await refused(() => inB(() => other.deleteOne()), 'OTHER_TENANT');
    if (Student.bulkSave) await refused(() => inB(() => Student.bulkSave([other])), 'OTHER_TENANT');
    expect(await students.countDocuments({ score: 1, name: 'A1' })).toBe(0);
  });

  it('a document of a that was loaded without its tenant field does not work inside b either', async () => {
    const document = await A.findOne({ name: 'A1' }).select('name');
    expect(document.tenantId).toBeUndefined();
    document.name = 'changed';
    await refused(() => inB(() => document.save()), 'OTHER_TENANT');
    await refused(() => inB(() => document.friends()), 'OTHER_TENANT');
    await document.save();
    expect(await students.countDocuments({ name: 'changed', tenantId: 'a' })).toBe(1);
  });

  it('save() refuses with a rejected promise, not with a direct error', async () => {
    const document = await tenancy.runAsTenant<any>('a', () => Student.findOne({ name: 'A1' }));
    await inB(async () => {
      const promise = document.save();
      expect(typeof promise.then).toBe('function');
      await refused(() => promise, 'OTHER_TENANT');
    });
  });

  it('own methods of a child model are tied too', async () => {
    const StarA = Star.byTenant('a');
    await StarA.create([{ name: 'S1' }, { name: 'S2' }]);
    await Star.byTenant('b').create({ name: 'SB' });
    const document = await StarA.findOne({ name: 'S1' });
    expect(await document.others()).toBe('S2');
    await refused(() => inB(() => document.others()), 'OTHER_TENANT');
    expect(names(await inB(() => StarA.find()))).toBe('S1,S2');
  });

  it('a document of a works in runForAllTenants()', async () => {
    const document = await A.findOne({ name: 'A1' });
    const friends = await tenancy.runForAllTenants('test', () => document.friends());
    expect(names(friends)).toBe('A2');
  });
});

describe('tenancy.byTenant()', () => {
  it('is the same with types', async () => {
    expect(names(await tenancy.byTenant(Student, 'a').find())).toBe('A1,A2');
  });

  it('needs a protected model', async () => {
    await refused(() => tenancy.byTenant(lab.m.model('City'), 'a'), 'CONFIGURATION');
  });
});

it('the data of b was never touched', async () => {
  await A.updateMany({}, { score: 0 });
  await A.deleteMany({});
  expect(await students.find({ tenantId: 'b' }).toArray()).toMatchObject([{ score: 9 }]);
  await refused(() => Student.find(), 'NO_TENANT');
});
