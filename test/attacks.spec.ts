/**
 * Tenant "a" tries to read or change the data of tenant "b" in every way that
 * Mongoose offers: inside runAsTenant(), and through byTenant().
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import { type Lab, PIPELINE_UPDATE, open, refused } from './support/mongo';

type Attack = (Student: any, ids: Record<string, any>) => unknown;

const ATTACKS: Record<string, Attack> = {
  find: (M) => M.find({}).lean(),
  'find by the id of the other tenant': (M) => M.find({ tenantId: 'b' }).lean(),
  'find with $or': (M) => M.find({ $or: [{ name: 'Karim' }, { score: 1 }] }).lean(),
  'find with $or on the tenant': (M) =>
    M.find({ $or: [{ tenantId: 'b' }, { tenantId: { $exists: true } }] }).lean(),
  findOne: (M) => M.findOne({ name: 'Karim' }).lean(),
  findById: (M, { b1 }) => M.findById(b1).lean(),
  exists: (M) => M.exists({ name: 'Karim' }),
  countDocuments: async (M) => ({ count: await M.countDocuments({}) }),
  estimatedDocumentCount: async (M) => ({ count: await M.estimatedDocumentCount() }),
  distinct: (M) => M.distinct('name'),
  cursor: async (M) => {
    const found = [];
    for await (const document of M.find({}).lean().cursor()) found.push(document);
    return found;
  },
  updateOne: (M) => M.updateOne({ name: 'Karim' }, { name: 'X' }),
  updateMany: (M) => M.updateMany({}, { score: 9 }),
  findOneAndUpdate: (M) => M.findOneAndUpdate({ name: 'Karim' }, { name: 'X' }).lean(),
  findByIdAndUpdate: (M, { b1 }) => M.findByIdAndUpdate(b1, { name: 'X' }).lean(),
  replaceOne: (M) => M.replaceOne({ name: 'Karim' }, { name: 'X' }),
  findOneAndReplace: (M) => M.findOneAndReplace({ name: 'Karim' }, { name: 'X' }).lean(),
  deleteOne: (M) => M.deleteOne({ name: 'Karim' }),
  deleteMany: (M) => M.deleteMany({}),
  findOneAndDelete: (M) => M.findOneAndDelete({ name: 'Karim' }).lean(),
  findByIdAndDelete: (M, { b1 }) => M.findByIdAndDelete(b1).lean(),
  'bulkWrite: update': (M) =>
    M.bulkWrite([{ updateOne: { filter: { name: 'Karim' }, update: { $set: { name: 'X' } } } }]),
  'bulkWrite: replace': (M) =>
    M.bulkWrite([{ replaceOne: { filter: { name: 'Karim' }, replacement: { name: 'X' } } }]),
  'bulkWrite: delete': (M) => M.bulkWrite([{ deleteMany: { filter: {} } }]),
  'bulkWrite: insert for b': (M) =>
    M.bulkWrite([{ insertOne: { document: { name: 'SPY', tenantId: 'b' } } }]),
  'create for b': (M) => M.create({ name: 'SPY', tenantId: 'b' }),
  'insertMany for b': (M) => M.insertMany([{ name: 'SPY', tenantId: 'b' }]),
  'move an own row to b': (M) => M.updateOne({ name: 'Rahim' }, { $set: { tenantId: 'b' } }),
  'move an own row with $rename': (M) =>
    M.updateOne({ name: 'Rahim' }, { $rename: { note: 'tenantId' } }, { strict: false }),
  'move an own row with a pipeline': (M) =>
    M.updateOne({ name: 'Rahim' }, [{ $set: { tenantId: 'b' } }], PIPELINE_UPDATE),
  'save a row of b': (M, { b1 }) => {
    const document = M.hydrate({ _id: b1, name: 'Karim' });
    return document.set({ name: 'X' }).save();
  },
  'deleteOne() of a document of b': (M, { b1 }) => M.hydrate({ _id: b1, name: 'K' }).deleteOne(),
  'updateOne() of a document of b': (M, { b1 }) =>
    M.hydrate({ _id: b1, name: 'K' }).updateOne({ name: 'X' }),
  populate: (M) => M.find({ name: 'Rahim' }).populate('friend').lean(),
  aggregate: (M) => M.aggregate([{ $match: {} }]),
  'aggregate that starts with $sort': (M) => M.aggregate([{ $sort: { name: 1 } }]),
  $facet: (M) => M.aggregate([{ $facet: { all: [{ $match: {} }] } }]),
  $lookup: (M) => M.aggregate([{ $lookup: { from: 'grades', pipeline: [], as: 'g' } }]),
  '$lookup by field': (M) =>
    M.aggregate([
      { $lookup: { from: 'grades', localField: 'friend', foreignField: 'student', as: 'g' } },
    ]),
  '$lookup in $facet': (M) =>
    M.aggregate([{ $facet: { x: [{ $lookup: { from: 'grades', pipeline: [], as: 'g' } }] } }]),
  '$lookup in $lookup': (M) =>
    M.aggregate([
      {
        $lookup: {
          from: 'students',
          pipeline: [{ $lookup: { from: 'grades', pipeline: [], as: 'g' } }],
          as: 's',
        },
      },
    ]),
  $unionWith: (M) => M.aggregate([{ $unionWith: 'grades' }]),
  '$unionWith a pipeline': (M) =>
    M.aggregate([{ $unionWith: { coll: 'grades', pipeline: [{ $match: {} }] } }]),
  $graphLookup: (M) =>
    M.aggregate([
      {
        $graphLookup: {
          from: 'students',
          startWith: '$friend',
          connectFromField: 'friend',
          connectToField: '_id',
          as: 'g',
        },
      },
    ]),
  '$merge over b': (M, { b1 }) =>
    M.aggregate([
      { $set: { _id: b1, name: 'X' } },
      { $merge: { into: 'students', whenMatched: 'merge' } },
    ]),
  $out: (M) => M.aggregate([{ $out: 'grades' }]),
  '$lookup from another database': (M) =>
    M.aggregate([{ $lookup: { from: { db: 'x', coll: 'grades' }, pipeline: [], as: 'g' } }]),
  '$unionWith another database': (M) =>
    M.aggregate([{ $unionWith: { db: 'x', coll: 'grades', pipeline: [] } }]),
  'Model.collection.find()': (M) => M.collection.find({}).toArray(),
  'Model.collection.updateMany()': (M) => M.collection.updateMany({}, { $set: { name: 'X' } }),
  'Model.collection.drop()': (M) => M.collection.drop(),
  'Model.collection.rename()': (M) => M.collection.rename('stolen'),
};

let lab: Lab;
let Student: any;
const tenancy = createTenancy();
const ids: Record<string, any> = {};

beforeAll(async () => {
  lab = await open();
  const { Schema, Types } = lab.m;
  for (const name of ['a1', 'b1', 'ga', 'gb']) ids[name] = new Types.ObjectId();
  const student = new Schema({
    name: String,
    note: String,
    score: Number,
    friend: { type: Schema.Types.ObjectId, ref: 'Student' },
  });
  student.plugin(tenancy.plugin);
  Student = lab.m.model('Student', student);
  const grade = new Schema({ student: Schema.Types.ObjectId, note: String });
  grade.plugin(tenancy.plugin);
  lab.m.model('Grade', grade);
});

const ofB = async () =>
  JSON.stringify([
    await lab.db.collection('students').find({ tenantId: 'b' }).toArray(),
    await lab.db.collection('grades').find({ tenantId: 'b' }).toArray(),
  ]);

beforeEach(async () => {
  const { a1, b1, ga, gb } = ids;
  await lab.db.collection('students').deleteMany({});
  await lab.db.collection('grades').deleteMany({});
  await lab.db.collection('students').insertMany([
    { _id: a1, name: 'Rahim', note: 'b', score: 1, tenantId: 'a', friend: b1 },
    { _id: b1, name: 'Karim', note: 'a', score: 1, tenantId: 'b', friend: a1 },
  ]);
  await lab.db.collection('grades').insertMany([
    { _id: ga, student: a1, note: 'NOTE-A', tenantId: 'a' },
    { _id: gb, student: b1, note: 'NOTE-B', tenantId: 'b' },
  ]);
});

const WAYS: [string, (attack: Attack) => unknown][] = [
  ['runAsTenant()', (attack) => tenancy.runAsTenant('a', () => attack(Student, ids))],
  ['byTenant()', (attack) => attack(Student.byTenant('a'), ids)],
];

describe.each(WAYS)('%s', (_way, run) => {
  it.each(Object.entries(ATTACKS))('%s', async (name, attack) => {
    const before = await ofB();
    let result: any;
    try {
      result = await run(attack);
    } catch (error: any) {
      // An error is a good answer too, but it must be a clear one, not a crash in the guard.
      expect(['TenantError', 'DocumentNotFoundError'], error.stack).toContain(error.name);
    }
    expect(await ofB()).toBe(before);
    expect(JSON.stringify(result) ?? '').not.toMatch(/Karim|NOTE-B/);
    if (result?.count !== undefined) expect(result.count).toBe(1);
    if (name === 'exists') expect(result).toBeNull();
  });

  it('own data works: create, find, change, save, delete', async () => {
    await run((M) => M.create({ name: 'Mine' }));
    await run(async (M) => {
      const document = await M.findOne({ name: 'Mine' });
      document.score = 7;
      await document.save();
    });
    const rows = await lab.db.collection('students').find({ name: 'Mine' }).toArray();
    expect(rows).toMatchObject([{ score: 7, tenantId: 'a' }]);
    expect(await run((M) => M.countDocuments({}))).toBe(2);
    await run(async (M) => (await M.findOne({ name: 'Mine' })).deleteOne());
    expect(await run((M) => M.countDocuments({}))).toBe(1);
  });
});

describe('without a tenant', () => {
  it.each(Object.entries(ATTACKS))('%s is refused', async (_name, attack) => {
    const before = await ofB();
    await refused(() => attack(Student, ids));
    expect(await ofB()).toBe(before);
    expect(await lab.db.collection('students').countDocuments()).toBe(2);
  });
});
