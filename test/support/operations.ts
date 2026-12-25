/**
 * Random filters, updates, pipelines and operations for test/random.spec.ts.
 * The same seed gives the same operations, so a failure can be repeated.
 */
import { PIPELINE_UPDATE } from './mongo';

export type Models = { Item: any; Tag: any; Pub: any };
/** Runs an operation on a set of models; `hand` below says what differs in the plain copy. */
export interface Operation {
  name: string;
  args: any;
  run: (models: Models, args: any) => Promise<any>;
  writes?: boolean;
}

const COLLECTIONS = ['items', 'tags', 'pubs'];
const WORDS = ['x', 'y', 'z', 'w'];
const FIRST = { sort: { uid: 1 } };
const SORT = { $sort: { uid: 1, tags: 1, n: 1, _id: 1 } };

/** Mulberry32: small, and good enough to vary tests. */
export function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function createOperations(
  seed: number,
  tenants: string[],
  collations: boolean,
  ObjectId: any,
) {
  const random = randomFrom(seed);
  const int = (n: number) => Math.floor(random() * n);
  const chance = (p: number) => random() < p;
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
  const one = <T>(...makers: (() => T)[]): T => pick(makers)();
  const many = <T>(low: number, high: number, make: (value: unknown, i: number) => T): T[] =>
    Array.from({ length: low + int(high - low + 1) }, make);

  let count = 0;
  /** Ids that both sides know; ids that MongoDB makes differ and are not compared. */
  const known = new Set<string>();
  const newId = () => {
    const id = new ObjectId(
      (0x10000000 + seed).toString(16) + (++count).toString(16).padStart(16, '0'),
    );
    known.add(String(id));
    return id;
  };

  const leaf = (): any =>
    one<any>(
      () => ({ n: int(5) }),
      () => ({ n: { [pick(['$gt', '$gte', '$lt', '$lte', '$ne', '$eq'])]: int(5) } }),
      () => ({ n: { [pick(['$in', '$nin'])]: many(0, 3, () => int(5)) } }),
      () => ({ s: pick(WORDS) }),
      () => ({ s: { $regex: pick(['x|y', '^z', 'w$']) } }),
      () => ({ s: { $not: { $in: many(1, 2, () => pick(WORDS)) } } }),
      () => ({ tags: pick(WORDS) }),
      () => ({ tags: { $size: int(3) } }),
      () => ({ tags: { $elemMatch: { $eq: pick(WORDS) } } }),
      () => ({ tags: { $all: many(1, 2, () => pick(WORDS)) } }),
      () => ({ 'o.x': { $exists: chance(0.5) } }),
      () => ({ 'o.y': pick(WORDS) }),
      () => ({ tenantId: pick(tenants) }),
      () => ({ tenantId: { $ne: pick(tenants) } }),
      () => ({ tenantId: { $in: many(0, 3, () => pick(tenants)) } }),
      () => ({ tenantId: { $exists: chance(0.7) } }),
      () => ({ own: { $nin: many(1, 2, () => pick(tenants)) } }),
      () => ({ $expr: { $gt: ['$n', int(4)] } }),
      () => ({ $expr: { $ne: ['$tenantId', pick(tenants)] } }),
      () => ({}),
    );

  const filter = (depth = 0): any => {
    if (depth > 2 || chance(0.45)) return leaf();
    const inner = () => filter(depth + 1);
    return one<any>(
      () => ({ ...leaf(), ...leaf() }),
      () => ({ $and: many(1, 3, inner) }),
      () => ({ $or: many(1, 3, inner) }),
      () => ({ $nor: many(1, 2, inner) }),
      () => ({ ...leaf(), $or: many(1, 2, inner) }),
      () => ({ ...leaf(), $and: many(1, 2, inner), $or: many(1, 2, inner) }),
    );
  };

  const values = (): any =>
    one<any>(
      () => ({ n: int(5) }),
      () => ({ s: pick(WORDS) }),
      () => ({ 'o.x': int(5) }),
      () => ({ o: { x: int(3), y: pick(WORDS) } }),
      () => ({ tags: many(0, 3, () => pick(WORDS)) }),
    );

  const update = (): any => {
    if (chance(0.06)) {
      return pick<any>([
        { tenantId: pick(tenants) },
        { $set: { tenantId: pick(tenants) } },
        { $unset: { tenantId: 1 } },
        { $rename: { s: 'tenantId' } },
        { $setOnInsert: { tenantId: pick(tenants) } },
        { $set: { 'tenantId.x': 1 } },
      ]);
    }
    if (chance(0.15)) {
      return many(1, 3, () =>
        one<any>(
          () => ({ $set: { n: { $add: [{ $ifNull: ['$n', 0] }, 1] } } }),
          () => ({ $set: { s: { $concat: [pick(WORDS), ''] } } }),
          () => ({ $unset: ['o'] }),
          () => ({ $set: { tenantId: pick(tenants) } }),
          () => ({ $unset: 'tenantId' }),
          () => ({ $replaceWith: { _id: '$_id', uid: '$uid', own: '$own', s: pick(WORDS) } }),
        ),
      );
    }
    return one<any>(
      values,
      () => ({ $set: values() }),
      () => ({ $inc: { n: 1 } }),
      () => ({ $push: { tags: pick(WORDS) } }),
      () => ({ $pull: { tags: pick(WORDS) } }),
      () => ({ $addToSet: { tags: { $each: many(1, 2, () => pick(WORDS)) } } }),
      () => ({ $unset: { o: 1 } }),
      () => ({ $rename: { 'o.x': 'o.z' } }),
      () => ({ $min: { n: int(3) }, $set: { s: pick(WORDS) } }),
      () => ({ $mul: { n: 2 } }),
    );
  };

  const field = () => pick(['n', 's', 'uid', 'tenantId']);
  const stage = (depth: number): any[] => {
    const deep = (make: () => any) => () => [depth > 2 ? SORT : make()];
    const from = pick(COLLECTIONS);
    const inner = () => pipeline(depth + 1);
    return one<any[]>(
      () => [{ $match: filter() }],
      () => [{ $match: filter() }],
      () => [{ $addFields: { m: { $add: [{ $ifNull: ['$n', 0] }, int(3)] } } }],
      () => [{ $unwind: { path: '$tags', preserveNullAndEmptyArrays: chance(0.5) } }],
      () => [
        {
          $group: {
            _id: pick(['$n', '$s', '$tenantId', null]),
            c: { $sum: 1 },
            u: { $addToSet: '$own' },
          },
        },
      ],
      () => [{ $sortByCount: pick(['$n', '$s', '$own']) }],
      () => [{ $count: 'c' }],
      () => [{ $project: { uid: 1, own: 1, n: 1, s: 1, t: '$tenantId' } }],
      () => [{ $unset: pick(['tenantId', 'o']) }],
      deep(() => ({
        $lookup: { from, localField: field(), foreignField: field(), as: pick(['x', 'y']) },
      })),
      deep(() => ({ $lookup: { from, pipeline: inner(), as: 'x' } })),
      deep(() => ({
        $lookup: { from, localField: 'n', foreignField: 'n', pipeline: inner(), as: 'x' },
      })),
      deep(() => ({
        $lookup: {
          from,
          let: { v: '$n' },
          pipeline: [{ $match: { $expr: { $gte: ['$n', '$$v'] } } }, ...inner()],
          as: 'x',
        },
      })),
      deep(() => ({
        $lookup: { pipeline: [{ $documents: [{ q: 1, n: int(4) }] }, ...inner()], as: 'x' },
      })),
      () => [{ $unionWith: from }],
      deep(() => ({ $unionWith: { coll: from, pipeline: inner() } })),
      () => [{ $unionWith: { pipeline: [{ $documents: [{ q: 2, own: 'pub' }] }] } }],
      () => [
        {
          $graphLookup: {
            from,
            startWith: '$n',
            connectFromField: 'n',
            connectToField: pick(['uid', 'n']),
            as: 'g',
            ...(chance(0.5) && { maxDepth: int(3) }),
            ...(chance(0.5) && {
              restrictSearchWithMatch: pick<any>([
                { n: { $gt: int(3) } },
                { tenantId: pick(tenants) },
                { $or: [{ tenantId: pick(tenants) }, { s: 'x' }] },
              ]),
            }),
          },
        },
      ],
      () => [
        depth > 0
          ? SORT
          : { $facet: Object.fromEntries(many(1, 3, () => [`f${int(5)}`, inner()])) },
      ],
      () => [{ $replaceRoot: { newRoot: { $mergeObjects: ['$$ROOT', { z: 1 }] } } }],
      () => [{ $setWindowFields: { partitionBy: '$n', output: { tot: { $sum: 1 } } } }],
      () => [SORT, { $limit: 1 + int(4) }],
    );
  };
  function pipeline(depth = 0): any[] {
    return many(depth ? 0 : 1, depth ? 3 : 5, () => stage(depth)).flat();
  }

  const populate = () =>
    one<any>(
      () => pick(['ref', 'self', 'pub', 'kids']),
      () => ({ path: 'kids', match: filter() }),
      () => ({ path: 'self', populate: { path: 'ref', match: filter() } }),
      () => ({ path: 'ref', populate: 'item' }),
      () => ({ path: 'kids', options: { sort: { uid: 1 }, limit: 2 } }),
    );
  const populated = (document: any) => {
    const plain = document.toObject();
    if (document.kids !== undefined) plain.kids = document.kids.map((kid: any) => kid.toObject());
    return plain;
  };

  const newDocument = (tenant: string) => ({
    _id: newId(),
    uid: 1000 + count,
    own: tenant,
    n: int(5),
    s: pick(WORDS),
    tags: many(0, 2, () => pick(WORDS)),
    ...(chance(0.15) && { tenantId: pick(tenants) }),
  });

  const operation = (tenant: string): Operation => {
    const kind = pick(['Item', 'Item', 'Tag'] as const);
    const f = filter();
    const c =
      collations && chance(0.2) ? { collation: { locale: 'en', strength: pick([1, 2, 3]) } } : {};
    const read = (name: string, args: any, run: (M: any, a: any, all: Models) => any) => ({
      name: `${kind}.${name}`,
      args,
      run: async (models: Models, a: any) => run(models[kind], a, models),
    });
    const write = (...given: Parameters<typeof read>) => ({ ...read(...given), writes: true });
    const updates = (name: string, upsert: boolean) =>
      write(name + (upsert ? ' upsert' : ''), { f, u: update(), up: upsert, c }, async (M, a) => {
        const options = { upsert: a.up, ...PIPELINE_UPDATE, ...a.c };
        const result = await M[name](a.f, a.u, options);
        // The guard adds a stage to a pipeline, so MongoDB may count more documents as changed.
        const changed = Array.isArray(a.u) ? 0 : result.modifiedCount;
        return [result.matchedCount, changed, result.upsertedCount];
      });
    const aggregate = () =>
      read('aggregate', { p: pipeline(), c }, (M, a) => M.aggregate(a.p).option(a.c));

    return one<Operation>(
      () => read('find', { f, c }, (M, a) => M.find(a.f, null, a.c)),
      () =>
        read('find sort skip limit lean', { f, c, k: int(3) }, (M, a) =>
          M.find(a.f, null, a.c).sort({ uid: -1 }).skip(a.k).limit(3).lean(),
        ),
      () => read('findOne', { f, c }, (M, a) => M.findOne(a.f, null, { ...FIRST, ...a.c })),
      () => read('findById', { id: pick([...known]) }, (M, a) => M.findById(a.id)),
      () =>
        read('chain', { f, g: filter() }, (M, a) =>
          M.find(a.f)
            .and([a.g])
            .or([{ n: { $gt: 1 } }, { s: 'x' }])
            .where('n')
            .lt(4),
        ),
      () => read('countDocuments', { f, c }, (M, a) => M.countDocuments(a.f, a.c)),
      () => read('estimatedDocumentCount', {}, (M) => M.estimatedDocumentCount()),
      () =>
        read('distinct', { f, k: pick(['own', 'n', 's', 'tenantId']) }, (M, a) =>
          M.distinct(a.k, a.f),
        ),
      () => read('exists', { f }, async (M, a) => !!(await M.exists(a.f))),
      () =>
        read('cursor', { f, p: populate() }, async (_M, a, { Item }) => {
          const found = [];
          for await (const document of Item.find(a.f).populate(a.p).cursor({ batchSize: 2 })) {
            found.push(populated(document));
          }
          return found;
        }),
      () =>
        read('populate', { f, p: many(1, 2, populate) }, async (_M, a, { Item }) =>
          (await Item.find(a.f).populate(a.p)).map(populated),
        ),
      ...Array.from({ length: 8 }, () => aggregate),
      () =>
        read('aggregate cursor', { p: pipeline() }, async (M, a) => {
          const found = [];
          for await (const row of M.aggregate(a.p).cursor()) found.push(row);
          return found;
        }),
      () => updates('updateMany', false),
      () => updates('updateOne', false),
      () => updates('updateMany', true),
      () => updates('updateOne', true),
      () =>
        write('findOneAndUpdate', { f, u: update(), up: chance(0.3), c }, (M, a) =>
          M.findOneAndUpdate(a.f, a.u, { ...FIRST, upsert: a.up, ...PIPELINE_UPDATE, ...a.c }),
        ),
      () =>
        write('findOneAndReplace', { f, d: values() }, (M, a) =>
          M.findOneAndReplace(a.f, a.d, FIRST),
        ),
      () =>
        write('findOneAndDelete', { f, c }, (M, a) =>
          M.findOneAndDelete(a.f, { ...FIRST, ...a.c }),
        ),
      () =>
        write(
          'replaceOne',
          { f, d: { uid: 5000 + ++count, s: pick(WORDS) }, up: chance(0.4) },
          async (M, a) => (await M.replaceOne(a.f, a.d, { upsert: a.up })).matchedCount,
        ),
      () => write('deleteOne', { f }, async (M, a) => (await M.deleteOne(a.f)).deletedCount),
      () =>
        write('deleteMany', { f, c }, async (M, a) => (await M.deleteMany(a.f, a.c)).deletedCount),
      () => write('create', { d: [newDocument(tenant)] }, (M, a) => M.create(a.d)),
      () =>
        write('insertMany', { d: many(1, 3, () => newDocument(tenant)) }, (M, a) =>
          M.insertMany(a.d),
        ),
      () =>
        write('save', { f, v: values() }, async (M, a) => {
          const document = await M.findOne(a.f, null, FIRST);
          return document && document.set(a.v).save();
        }),
      () =>
        write('bulkSave', { f }, async (M, a) => {
          const documents = await M.find(a.f);
          for (const document of documents) document.n = (document.n || 0) + 1;
          if (documents.length) await M.bulkSave(documents);
          return documents.length;
        }),
      () =>
        write('document.deleteOne', { f }, async (M, a) => {
          const document = await M.findOne(a.f, null, FIRST);
          if (document) await document.deleteOne();
          return !!document;
        }),
      () => {
        const operations = many(1, 4, () =>
          one<any>(
            () => ({
              updateOne: {
                filter: filter(),
                update: one<any>(values, () => ({ $inc: { n: 1 } })),
                upsert: chance(0.2),
              },
            }),
            () => ({ updateMany: { filter: filter(), update: { $set: values() } } }),
            () => ({ deleteOne: { filter: filter() } }),
            () => ({ deleteMany: { filter: { $and: [filter(), { n: int(5) }] } } }),
            () => ({
              replaceOne: { filter: filter(), replacement: { uid: 7000 + ++count, s: 'x' } },
            }),
            () => ({ insertOne: { document: newDocument(tenant) } }),
          ),
        );
        return write('bulkWrite', { o: operations }, async (M, a) => {
          const result = await M.bulkWrite(a.o);
          return ['matched', 'modified', 'deleted', 'inserted', 'upserted'].map(
            (name) => result[`${name}Count`],
          );
        });
      },
    );
  };

  /** New rows for all collections: some of every tenant, linked across tenants. */
  const rows = (): Record<string, any[]> => {
    known.clear();
    const row = (own: string) => ({ _id: newId(), uid: ++count, own, n: int(5), s: pick(WORDS) });
    const each = (times: number, make: (tenant: string) => any): any[] =>
      Array.from({ length: times }, () => tenants.map(make)).flat();
    const pubs = Array.from({ length: 4 }, () => row('pub'));
    const tags = each(9, (tenantId) => ({ ...row(tenantId), tenantId }));
    const items = each(8, (tenantId) => ({
      ...row(tenantId),
      tenantId,
      tags: many(0, 3, () => pick(WORDS)),
      ...(chance(0.7) && { o: { x: int(4), y: pick(WORDS) } }),
    }));
    for (const item of items) {
      Object.assign(item, { ref: pick(tags)._id, self: pick(items)._id, pub: pick(pubs)._id });
    }
    for (const tag of tags) tag.item = pick(items)._id;
    return { items, tags, pubs };
  };

  return { operation, rows, known, pick, COLLECTIONS };
}

/** What a careful developer writes by hand: the tenant in every new document and upsert. */
export function hand(args: any, tenant: string): any {
  const owned = (document: any) =>
    document.tenantId == null ? { ...document, tenantId: tenant } : document;
  const upsertFilter = (filter: any) => {
    if (filter.tenantId === tenant) return filter;
    if (filter.tenantId === undefined) return { ...filter, tenantId: tenant };
    return { ...filter, $and: [...(filter.$and ?? []), { tenantId: tenant }] };
  };
  const result = copy(args);
  if (Array.isArray(result.d)) result.d = result.d.map(owned);
  else if (result.d) result.d = owned(result.d);
  if (Array.isArray(result.u)) result.u.push({ $set: { tenantId: { $literal: tenant } } });
  if (result.up) result.f = upsertFilter(result.f);
  result.o = result.o?.map((operation: any) => {
    const [[name, part]] = Object.entries<any>(operation) as [[string, any]];
    if (part.document) return { [name]: { document: owned(part.document) } };
    if (part.replacement) return { [name]: { ...part, replacement: owned(part.replacement) } };
    if (part.upsert) return { [name]: { ...part, filter: upsertFilter(part.filter) } };
    return operation;
  });
  return result;
}

/** A deep copy that keeps ObjectIds as they are. */
export function copy(value: any): any {
  if (Array.isArray(value)) return value.map(copy);
  if (value && typeof value === 'object' && value.constructor === Object) {
    return Object.fromEntries(Object.entries(value).map(([key, own]) => [key, copy(own)]));
  }
  return value;
}
