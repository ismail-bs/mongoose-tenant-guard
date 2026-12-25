/**
 * The option `timeoutMS` on a driver with a known bug (GHSA-77w5-j825-v4qm): an operation can get the
 * answer of an earlier one, which may belong to another tenant. The guard refuses the option there.
 *
 * The drivers of Mongoose 6 and 7 do not have the option. The repaired ones ignore it, so nothing may be
 * refused with them.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import mongoose from 'mongoose';
import { type Lab, MAJOR, QUIET, open, refused, uri } from './support/mongo';

const LIMIT = { timeoutMS: 60_000 };
let lab: Lab;
/** Whether the driver under test has the bug: only then it keeps the option. */
let isAffected: boolean;

/** The drivers before 6.6 do not take the option for a connection: their own error. */
const canConnect = (() => {
  try {
    return Boolean(new (mongoose as any).mongo.MongoClient('mongodb://127.0.0.1:1', LIMIT));
  } catch {
    return false;
  }
})();

const schemaOf = (m: any, tenancy?: any) => {
  const schema = new m.Schema({ name: String, n: Number }, QUIET);
  if (tenancy) schema.plugin(tenancy.plugin);
  return schema;
};

/** A Mongoose instance with a protected and an ordinary model. */
function setup(m: any, connection: any = m.connection) {
  const tenancy = createTenancy();
  const Item = connection.model('Item', schemaOf(m, tenancy), 'items');
  const Plain = connection.model('Plain', schemaOf(m), 'plains');
  tenancy.shared(Plain);
  const low = <T>(work: () => T) => tenancy.runAsTenant('a', work);
  return { tenancy, Item, Plain, low };
}

/** Refused with a clear message if the driver has the bug, and working if not. */
async function judged(work: () => unknown): Promise<void> {
  if (!isAffected) {
    await work();
    return;
  }
  const error = await refused(work, 'CONFIGURATION');
  expect(error.message).toContain('timeoutMS');
  expect(error.message).toContain('9.12');
}

beforeAll(async () => {
  lab = await open();
  await lab.db.collection('items').insertOne({ name: 'x', tenantId: 'a' });
  await lab.db.collection('plains').insertOne({ name: 'y' });
  isAffected = lab.m.connection.client.db().collection('x', LIMIT).timeoutMS === LIMIT.timeoutMS;
});

it('the version of the driver agrees with the published advisory', () => {
  const { metadata } = lab.m.connection.client.options;
  const text = metadata?.driver?.version;
  if (!text) return; // The driver 7 gives a promise.
  const [major, minor] = text.split('|')[0].split('.').map(Number);
  expect(isAffected).toBe(major === 6 && minor >= 11 && minor < 22);
});

describe.runIf(canConnect)('for a whole connection', () => {
  const ways: Record<string, (m: any) => [string, object]> = {
    'as an option': () => [uri(lab.name), { ...QUIET, ...LIMIT }],
    'in the address': () => [`${uri(lab.name)}&TimeoutMS=60000`, QUIET],
  };
  describe.each(Object.entries(ways))('%s', (_, way) => {
    const connected = async () => {
      const m = new lab.m.constructor();
      const own = setup(m);
      await m.connect(...way(m));
      return { m, ...own };
    };

    it('every operation of a model', async () => {
      const { m, tenancy, Item, Plain, low } = await connected();
      const work: (() => unknown)[] = [
        () => low(() => Item.find()),
        () => low(() => Item.findOne().lean()),
        () => low(() => Item.create({ name: 'new' })),
        () => low(() => Item.updateMany({}, { n: 1 })),
        () => low(() => Item.aggregate([{ $match: {} }])),
        () => low(() => Item.find().cursor().next()),
        () => low(() => Item.countDocuments()),
        () => low(() => Item.bulkWrite([{ deleteOne: { filter: { name: 'none' } } }])),
        () => Item.byTenant('a').find(),
        () => tenancy.runForAllTenants('test', () => Item.find()),
        // On the same connections of the driver, so it can get or leave a wrong answer too.
        () => Plain.find(),
        () => m.connection.useDb(lab.name).model('Other', schemaOf(m), 'plains').find(),
      ];
      for (const one of work) await judged(one);
      await m.disconnect();
    });

    it('functions of the connection', async () => {
      const { m, tenancy, Plain } = await connected();
      const all = (work: () => unknown) => tenancy.runForAllTenants('test', work);
      const { connection } = m;
      // Both came during Mongoose 8. The first one needs MongoDB 8; the guard refuses before it asks MongoDB.
      const { version } = await lab.db.admin().serverInfo();
      if (connection.bulkWrite && (isAffected || parseInt(version) >= 8)) {
        const operations = [{ name: 'deleteOne', model: Plain, filter: { name: 'none' } }];
        await judged(() => all(() => connection.bulkWrite(operations)));
      }
      const stages = [{ $documents: [{ n: 1 }] }];
      if (connection.aggregate) {
        await judged(() => all(() => connection.aggregate(stages)));
        await judged(() => all(() => connection.aggregate(stages).cursor().next()));
        const own = () => new m.Aggregate(null, connection).append(...stages);
        await judged(() => all(() => own()));
        await judged(() => all(() => own().cursor().next()));
      }
      await m.disconnect();
    });

    it('check() says so at start', async () => {
      const { m, tenancy } = await connected();
      await judged(() => tenancy.check());
      await m.disconnect();
    });

    it('calls that were made before connecting', async () => {
      const m = new lab.m.constructor();
      const { Item, Plain, low } = setup(m);
      const early = [
        () => low(() => Item.find()),
        () => low(() => Item.updateOne({ name: 'x' }, { n: 2 })),
        () => low(() => Item.aggregate([{ $match: {} }])),
        () => low(() => Item.find().cursor().next()),
        () => Plain.findOne(),
      ].map((work) => Promise.resolve(work()));
      for (const promise of early) promise.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      await m.connect(...way(m));
      for (const promise of early) await judged(() => promise);
      await m.disconnect();
    });

    it('indexes and collections that are made in the background do not end the process', async () => {
      const m = new lab.m.constructor();
      const tenancy = createTenancy();
      const schema = new m.Schema({ name: { type: String, index: true } });
      schema.plugin(tenancy.plugin);
      const Item = m.model('Item', schema, 'made');
      await m.connect(way(m)[0], { ...way(m)[1], autoIndex: true, autoCreate: true });
      await Item.init().catch(() => {});
      await judged(() => tenancy.runAsTenant('a', () => Item.find()));
      await m.disconnect();
    });
  });

  it('also if the tenancy comes after the connection', async () => {
    const m = new lab.m.constructor();
    await m.connect(uri(lab.name), { ...QUIET, ...LIMIT });
    const { Item, low } = setup(m);
    await judged(() => low(() => Item.find()));
    await m.disconnect();
  });

  it('not for another connection that has no protected model', async () => {
    const m = new lab.m.constructor();
    const { Item, low } = setup(m);
    await m.connect(uri(lab.name), QUIET);
    const other = await m.createConnection(uri(lab.name), { ...QUIET, ...LIMIT }).asPromise();
    // Another database: with the same one, "plains" is simply another ordinary collection.
    expect(await other.model('Stat', schemaOf(m), 'plains').find()).toHaveLength(1);
    expect(await low(() => Item.find({ name: 'x' }))).toHaveLength(1);
    await other.close();
    await m.disconnect();
  });
});

describe.runIf(MAJOR >= 8)('for one operation', () => {
  let own: ReturnType<typeof setup>;
  let connection: any;
  beforeAll(() => {
    own = setup(lab.m);
    ({ connection } = lab.m);
  });

  const OPERATIONS: Record<string, () => unknown> = {
    'find()': () => own.low(() => own.Item.find({}, null, LIMIT)),
    'setOptions()': () => own.low(() => own.Item.findOne().setOptions(LIMIT)),
    'find().cursor()': () => own.low(() => own.Item.find({}, null, LIMIT).cursor().next()),
    'updateOne()': () => own.low(() => own.Item.updateOne({ name: 'x' }, { n: 1 }, LIMIT)),
    'findOneAndUpdate()': () =>
      own.low(() => own.Item.findOneAndUpdate({ name: 'x' }, { n: 1 }, LIMIT)),
    'deleteOne()': () => own.low(() => own.Item.deleteOne({ name: 'none' }, LIMIT)),
    'insertMany()': () => own.low(() => own.Item.insertMany([{ name: 'many' }], LIMIT)),
    'bulkWrite()': () =>
      own.low(() => own.Item.bulkWrite([{ insertOne: { document: { name: 'bulk' } } }], LIMIT)),
    'countDocuments()': () => own.low(() => own.Item.countDocuments({}, LIMIT)),
    'estimatedDocumentCount()': () => own.low(() => own.Item.estimatedDocumentCount(LIMIT)),
    'distinct()': () => own.low(() => own.Item.collection.distinct('name', {}, LIMIT)),
    'aggregate()': () => own.low(() => own.Item.aggregate([{ $match: {} }]).option(LIMIT)),
    'collection.find()': () => own.low(() => own.Item.collection.find({}, LIMIT).toArray()),
    'an ordinary model': () => own.Plain.find({}, null, LIMIT),
    'an ordinary model, update': () => own.Plain.updateOne({ name: 'y' }, { n: 1 }, LIMIT),
    'in runForAllTenants()': () =>
      own.tenancy.runForAllTenants('test', () => own.Item.find({}, null, LIMIT)),
    'createIndex()': () => own.Item.collection.createIndex({ n: 1 }, LIMIT),
    'listIndexes()': () => own.Item.collection.listIndexes(LIMIT).toArray(),
    'connection.aggregate()': () =>
      own.tenancy.runForAllTenants('test', () =>
        connection.aggregate([{ $documents: [{ n: 1 }] }]).option(LIMIT),
      ),
    'connection.createCollection()': () => connection.createCollection('made_here', LIMIT),
    'connection.dropCollection()': () => connection.dropCollection('made_here', LIMIT),
  };
  it.each(Object.entries(OPERATIONS))('%s', async (name, work) => {
    if (name === 'connection.aggregate()' && !connection.aggregate) return; // Mongoose 8.0
    await judged(async () => {
      try {
        await work();
      } catch (error: any) {
        // The drivers before 6.11 send the option to MongoDB, which does not know it.
        if (isAffected || !/unknown field/.test(error.message)) throw error;
      }
    });
  });

  it('before connecting', async () => {
    const m = new lab.m.constructor();
    const { Item, low } = setup(m);
    const early = low(() => Item.find({}, null, LIMIT));
    early.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    await m.connect(uri(lab.name), QUIET);
    await judged(() => early);
    expect(await low(() => Item.find({ name: 'x' }))).toHaveLength(1);
    await m.disconnect();
  });

  it.each(['initializeOrderedBulkOp', 'initializeUnorderedBulkOp'])('%s()', async (name) => {
    const all = (work: () => unknown) => own.tenancy.runForAllTenants('test', work);
    for (const { collection } of [own.Item, own.Plain]) {
      const fill = (bulk: any) => {
        bulk.find({ name: 'none' }).deleteOne();
        return bulk;
      };
      await judged(() => all(() => fill(collection[name](LIMIT)).execute()));
      await judged(() => all(() => fill(collection[name]()).execute(LIMIT)));
      await all(() => fill(collection[name]()).execute());
    }
  });

  it('for a session that was asked for before connecting', async () => {
    const m = new lab.m.constructor();
    setup(m);
    const early = m.connection.startSession({ defaultTimeoutMS: 60_000 });
    const later = m.connection.startSession();
    early.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    await m.connect(uri(lab.name), QUIET);
    await judged(async () => (await early).endSession());
    const session = await later;
    await judged(() => session.endSession(LIMIT));
    await session.endSession();
    await m.disconnect();
  });

  it('for a session', async () => {
    await judged(async () => {
      const session = await connection.startSession({ defaultTimeoutMS: 60_000 });
      try {
        await own.low(() => own.Item.find({}, null, { session }));
      } finally {
        await session.endSession();
      }
    });
  });

  it('for a session of the driver, which the guard did not make', async () => {
    const { client } = connection;
    const find = (session: any) => own.low(() => own.Item.find({}, null, { session }));
    const session = client.startSession({ defaultTimeoutMS: 60_000 });
    await judged(() => find(session));
    await session.endSession();
    const other = client.startSession();
    await judged(() => other.withTransaction(() => find(other), LIMIT));
    await other.endSession();
  });

  it('for a transaction, its commit and its end', async () => {
    const find = (session: any) => own.low(() => own.Item.find({}, null, { session }));
    await judged(() => connection.transaction((session: any) => find(session), LIMIT));
    for (const name of ['commitTransaction', 'abortTransaction']) {
      const session = await connection.startSession();
      session.startTransaction();
      await find(session);
      await judged(() => session[name](LIMIT));
      if (session.inTransaction()) await session.abortTransaction();
      await session.endSession();
    }
    const session = await connection.startSession();
    await judged(() => session.endSession(LIMIT));
    await session.endSession();
  });

  it('a field or a filter with this name is data', async () => {
    const schema = new lab.m.Schema({ timeoutMS: Number }, QUIET);
    schema.plugin(own.tenancy.plugin);
    const Job = lab.m.model('Job', schema, 'jobs');
    await own.low(async () => {
      await Job.create({ timeoutMS: 5 });
      await Job.insertMany([{ timeoutMS: 6 }]);
      await Job.updateOne({ timeoutMS: 5 }, { timeoutMS: 7 });
      await Job.collection.createIndex({ timeoutMS: 1 });
      expect(await Job.find({ timeoutMS: 7 })).toHaveLength(1);
      expect(await Job.distinct('timeoutMS')).toEqual([6, 7]);
    });
  });
});

it('without the option nothing is refused', async () => {
  const m = new lab.m.constructor();
  const { tenancy, Item, low } = setup(m);
  await m.connect(uri(lab.name), { ...QUIET, socketTimeoutMS: 60_000 });
  tenancy.check();
  expect(await low(() => Item.find({ name: 'x' }).maxTimeMS(5000))).toHaveLength(1);
  await m.disconnect();
});
