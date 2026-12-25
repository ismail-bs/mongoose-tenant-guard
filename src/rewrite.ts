/**
 * Rewrites filters, documents, updates and pipelines so that they see one tenant.
 *
 * Pure functions: no Mongoose, no current tenant, and the input is never changed.
 * Depends on errors.ts, expressions.ts and values.ts. Used by collection.ts (every
 * operation) and tenancy.ts.
 *
 * Everything here is an allow-list. A stage or operation that is not known is
 * refused, so a new one in MongoDB or Mongoose cannot read past the guard.
 */
import { fail } from './errors';
import { isCalmFilter, tamed } from './expressions';
import { flat, isObjectId, isSameId, list, looksSame, type Plain } from './values';

/** What a pipeline may reach. */
export interface PipelineScope {
  /** The tenant; undefined if none is set, then no protected collection may be read. */
  readonly tenant: unknown;
  /** The outer collection is not protected: only protected collections matter. */
  readonly loose: boolean;
  /** What is known about a collection of the same database, or of the one that is named. */
  readonly kindOf: (collection: string, database?: string) => 'tenant' | 'shared' | 'unknown';
  /** Set when the pipeline reads or writes a protected collection. */
  touched: boolean;
  /** Text is compared exactly: no collation, so an equality is enough. */
  exact: boolean;
}

/** Stages with a pipeline or collection of their own. */
const JOINS = new Set(['$lookup', '$graphLookup', '$unionWith', '$facet']);

/** What MongoDB does without a collation. */
const SIMPLE = Object.freeze({ locale: 'simple' });

const hasCollation = (options: any): boolean =>
  options?.collation != null && options.collation.locale !== 'simple';

/**
 * MongoDB moves a later `$match` forward and joins it with the first one, also
 * through `$project`, `$sort` and `$unionWith`. Its expressions would then run on
 * rows of other tenants. It never moves anything over a `$limit`. The field may
 * have another name by then, so looking at the tenant in the expression, as in a
 * filter, is not possible. It comes directly before the first such `$match`, and before
 * the first one after each stage that reads another collection, so that
 * a `$sort` before it can still use an index.
 */
const BARRIER = { $limit: Number.MAX_SAFE_INTEGER };

/** The arguments of one collection method, limited to one tenant. */
type Rewrite = (args: any[], tenant: unknown, scope: PipelineScope) => any[];

/** Stages that only work on the documents they are given. */
const LOCAL_STAGES = new Set([
  '$addFields',
  '$bucket',
  '$bucketAuto',
  '$count',
  '$densify',
  '$documents',
  '$fill',
  '$geoNear',
  '$group',
  '$limit',
  '$match',
  '$project',
  '$redact',
  '$replaceRoot',
  '$replaceWith',
  '$sample',
  '$set',
  '$setWindowFields',
  '$skip',
  '$sort',
  '$sortByCount',
  '$unset',
  '$unwind',
]);

/** Everything that depends on the name of the tenant field. */
export interface Rewriter {
  /** Collection method to rewrite; a method that is not here is refused. */
  readonly operations: ReadonlyMap<string, Rewrite>;
  /** Checks a pipeline on an ordinary collection, and limits what it reads of protected ones. */
  ordinary(pipeline: unknown, scope: PipelineScope): Plain[];
  /** Checks one stage that is added to a pipeline later. */
  addition(stage: unknown, scope: PipelineScope): Plain;
  /** A copy of the options, without the ones that write or read somewhere else. */
  options(options: unknown, scope: PipelineScope): unknown;
  /** The options, with a comparison that is certainly exact if the scope is. */
  compareExactly(options: any, scope: PipelineScope): any;
  /** Fails if something is written to a protected collection. */
  target(what: string, target: unknown, scope: PipelineScope): void;
  /** Tenant ids that a filter asks for by equality. */
  equalities(filter: unknown): unknown[];
  /** Makes sure that an upsert stores the tenant it names. Undefined if it names none. */
  upsertWithTenant(
    filter: unknown,
    update: unknown,
    isId: (value: unknown) => boolean,
  ): Plain | Plain[] | undefined;
}

const ONLY_ALL = ' is not allowed for a tenant, only in runForAllTenants()';

/** Builds the rewriter for one tenant field. */
export function createRewriter(field: string): Rewriter {
  const touchesField = (path: string) => path === field || path.startsWith(`${field}.`);

  /**
   * With a collation, MongoDB can treat "acme" and "ACME" as equal, and a
   * collection can have one by default. A regular expression ignores collations,
   * so it is added to the equality, unless the scope is exact. The equality
   * stays, because it finds the rows on the index.
   *
   * As text, not as RegExp: JavaScript writes some characters in a way that MongoDB does not read.
   */
  const patternOf = (tenant: string) =>
    `^${tenant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\s\\S])`;
  const exactText = (tenant: unknown): Plain[] =>
    typeof tenant === 'string' ? [{ [field]: { $regex: patternOf(tenant) } }] : [];
  /** The same as an expression. The equality comes first: $regexMatch fails on what is not text. */
  const isOwn = (tenant: unknown, exact: boolean): Plain => {
    const same = { $eq: [`$${field}`, { $literal: tenant }] };
    if (exact || typeof tenant !== 'string') return same;
    const regex = { $literal: patternOf(tenant) };
    return { $and: [same, { $regexMatch: { input: `$${field}`, regex } }] };
  };

  /** One list for all levels: a visitor can nest a long filter deeply, and copies would take too long. */
  const collect = (filter: any, found: unknown[]): unknown[] => {
    if (filter === null || typeof filter !== 'object') return found;
    const value = filter[field];
    if (value !== undefined) {
      const isOperator = value !== null && typeof value === 'object' && !isObjectId(value);
      if (!isOperator) found.push(value);
      else if ('$eq' in value) found.push(value.$eq);
    }
    if (Array.isArray(filter.$and)) for (const part of filter.$and) collect(part, found);
    return found;
  };
  const equalities = (filter: unknown): unknown[] => collect(filter, []);

  /**
   * Takes the equalities with the tenant out of the filter of an upsert, because
   * MongoDB takes two on one field as an error. Ours is added later. The one that
   * was given can be an object that gives something else when it is sent.
   *
   * @param filter - Already our copy, see tamed()
   */
  const dropEqualities = (filter: Plain, tenant: unknown): void => {
    const refuse = () => fail('OTHER_TENANT', `An upsert cannot name another tenant in "${field}"`);
    const value = filter[field];
    if (value !== undefined) {
      const isOperator = value !== null && typeof value === 'object' && !isObjectId(value);
      if (!isOperator) {
        if (!isSameId(value, tenant)) refuse();
        delete filter[field];
      } else if ('$eq' in value || '$in' in value || '$all' in value) {
        const others = flat(value, `"${field}"`);
        // MongoDB also reads a list with one value as an equality.
        const oneOf = '$in' in others ? list(others.$in, '$in') : [tenant];
        const isOwn = !('$eq' in others) || isSameId(others.$eq, tenant);
        if (!isOwn || !oneOf.some((id) => isSameId(id, tenant))) refuse();
        const all = list(others.$all, '$all');
        if (!all.every((id) => isSameId(id, tenant))) refuse();
        delete others.$eq;
        delete others.$in;
        if (all.length > 0) delete others.$all; // An empty one matches nothing, and stays.
        if (Object.keys(others).length > 0) filter[field] = others;
        else delete filter[field];
      }
    }
    if (Array.isArray(filter.$and)) filter.$and.forEach((part) => dropEqualities(part, tenant));
    // MongoDB also reads the equalities of an $or with one entry.
    if (Array.isArray(filter.$or) && filter.$or.length === 1) dropEqualities(filter.$or[0], tenant);
  };

  /** The filter AND the tenant. Never merged: `{ tenantId: 'b' }` must become "b and a", which finds nothing. */
  const limit = (filter: unknown, tenant: unknown, exact: boolean, upsert?: boolean): Plain => {
    const { $and, ...rest } =
      filter == null ? ({} as Plain) : tamed(flat(filter, 'The filter'), isOwn(tenant, exact));
    const parts = list($and, '$and');
    if (upsert) for (const part of [rest, ...parts]) dropEqualities(part, tenant);
    // With nothing but equalities, MongoDB repeats an upsert that lost a race against another one.
    const own = { [field]: tenant };
    return { ...rest, $and: [...parts, own, ...(exact ? [] : exactText(tenant))] };
  };

  /** A new document, with its tenant. */
  const owned = (document: any, tenant: unknown): Plain => {
    // Mongoose documents and lean copies of them; what toBSON() gives is checked, not what it is called on.
    const copy = flat(
      typeof document?.toBSON === 'function' ? document.toBSON() : document,
      'The document',
    );
    const current = copy[field];
    if (current !== undefined && current !== null && !looksSame(current, tenant)) {
      fail('OTHER_TENANT', `The document belongs to another tenant ("${field}")`);
    }
    copy[field] = tenant;
    return copy;
  };

  const changed = (update: unknown, tenant: unknown, upsert?: boolean): Plain | Plain[] => {
    if (Array.isArray(update)) {
      const stages = Array.from(update, (stage) => flat(stage, 'A stage of the update'));
      // Any stage can compute the tenant, or replace the whole document: the last word is ours.
      return [...stages, { $set: { [field]: { $literal: tenant } } }];
    }
    const result = flat(update ?? {}, 'The update');
    const given = Object.keys(result).length;
    for (const operator of Object.keys(result)) {
      const part = flat(result[operator], operator);
      const size = Object.keys(part).length;
      for (const [path, value] of Object.entries(part)) {
        // Anything else could be sent as another text than the one that is checked.
        if (operator === '$rename' && typeof value !== 'string') {
          fail('INVALID_INPUT', '$rename needs the new name of a field as text');
        }
        const renames = operator === '$rename' && touchesField(value);
        if (!renames && !touchesField(path)) continue;
        const sets = operator === '$set' || operator === '$setOnInsert';
        if (!sets || path !== field || !isSameId(value, tenant)) {
          fail('OTHER_TENANT', `An update cannot change "${field}"`);
        }
        delete part[path];
      }
      if (size > 0 && Object.keys(part).length === 0) delete result[operator];
      else result[operator] = part;
    }
    if (upsert) {
      // A filter that can never match, such as { _id: { $in: [] } }, gives MongoDB nothing to copy: without
      // this the document would be stored without a tenant, invisible to everybody.
      result.$setOnInsert = { ...result.$setOnInsert, [field]: tenant };
    } else if (given > 0 && Object.keys(result).length === 0) {
      result.$set = { [field]: tenant };
    }
    return result;
  };

  const inner = (name: string, scope: PipelineScope): boolean => {
    const kind = scope.kindOf(name);
    if (kind === 'tenant') {
      scope.touched = true;
      if (scope.tenant === undefined) {
        fail('NO_TENANT', `The pipeline reads the protected collection "${name}" without a tenant`);
      }
      return true;
    }
    if (kind === 'unknown' && !scope.loose) {
      fail(
        'UNDECLARED_COLLECTION',
        `The pipeline reads "${name}", which is neither protected nor shared. Add tenancy.plugin to its schema, or call tenancy.shared("${name}")`,
      );
    }
    return false;
  };

  const lookup = (value: Plain, scope: PipelineScope): Plain => {
    if (value.from === undefined) return { ...value, pipeline: nested(value.pipeline, scope) };
    if (typeof value.from !== 'string')
      fail('NOT_ALLOWED', `$lookup from another database${ONLY_ALL}`);
    if (inner(value.from, scope)) return { ...value, pipeline: limited(value.pipeline, scope) };
    return value.pipeline === undefined
      ? value
      : { ...value, pipeline: nested(value.pipeline, scope) };
  };

  const graphLookup = (value: Plain, scope: PipelineScope): Plain => {
    if (typeof value.from !== 'string')
      fail('NOT_ALLOWED', `$graphLookup from another database${ONLY_ALL}`);
    if (!inner(value.from, scope)) return value;
    return {
      ...value,
      restrictSearchWithMatch: limit(value.restrictSearchWithMatch, scope.tenant, scope.exact),
    };
  };

  const unionWith = (value: Plain, scope: PipelineScope): Plain => {
    if (value.coll === undefined) return { ...value, pipeline: nested(value.pipeline, scope) };
    if (typeof value.coll !== 'string' || 'db' in value) {
      fail('NOT_ALLOWED', `$unionWith another database${ONLY_ALL}`);
    }
    const own = inner(value.coll, scope);
    return { ...value, pipeline: (own ? limited : nested)(value.pipeline, scope) };
  };

  /** What is not protected may not write into a protected collection. */
  const target = (what: string, given: unknown, scope: PipelineScope) => {
    const into = typeof given === 'string' ? { coll: given } : flat(given, what);
    const { coll, db } = into;
    const isKnown = typeof coll === 'string' && (db === undefined || typeof db === 'string');
    if (!isKnown || scope.kindOf(coll, db) === 'tenant') {
      scope.touched = true;
      fail('NOT_ALLOWED', `${what} into a protected collection${ONLY_ALL}`);
    }
  };

  /** $out and $merge, checked. */
  const write = (operator: string, value: unknown, scope: PipelineScope): unknown => {
    if (typeof value === 'string') {
      target(operator, value, scope);
      return value;
    }
    const copy = flat(value, operator);
    if (operator === '$merge') {
      if (typeof copy.into !== 'string') copy.into = flat(copy.into, '$merge.into');
      target(operator, copy.into, scope);
    } else target(operator, copy, scope);
    return copy;
  };

  /**
   * The driver adds `{ $out: options.out }` to a pipeline, also for
   * countDocuments(), and some commands run in the database `options.dbName`.
   */
  const options = (given: unknown, scope: PipelineScope): unknown => {
    if (given === null || typeof given !== 'object') return given;
    const copy: Plain = { ...given };
    if (hasCollation(copy)) scope.exact = false;
    if (scope.loose) {
      if (typeof copy.out === 'string') target('The option "out"', copy.out, scope);
      return copy;
    }
    for (const name of ['out', 'dbName', 'authdb']) {
      if (copy[name] != null) {
        fail('NOT_ALLOWED', `The option "${name}"${ONLY_ALL}`);
      }
    }
    return copy;
  };

  /**
   * What is known about the collation of a collection can be out of date: another
   * process can make it again with one. So an exact scope also says it to MongoDB,
   * and a mistake can never mix tenants.
   */
  const compareExactly = (given: any, scope: PipelineScope): any =>
    scope.exact && typeof scope.tenant === 'string' ? { ...given, collation: SIMPLE } : given;

  /** @param isInner - The first stage gets documents of an outer pipeline, as in $facet */
  function nested(pipeline: unknown, scope: PipelineScope, isInner = false): Plain[] {
    let isSafe = false;
    return list(pipeline, 'A pipeline').flatMap((given, index) => {
      const checked = stageOf(given, scope);
      const isFirst = index === 0 && !isInner;
      // Ordinary collections need it only after a stage that reads a protected one.
      // MongoDB moves a $match into the pipeline of such a stage before it.
      if (JOINS.has(Object.keys(checked)[0]!)) isSafe = false;
      const isRisky =
        !isFirst && !isSafe && (scope.touched || !scope.loose) && !isCalmFilter(checked.$match);
      if (!isRisky) return [checked];
      isSafe = true;
      return [{ ...BARRIER }, checked];
    });
  }

  function stageOf(given: unknown, scope: PipelineScope): Plain {
    const stage = flat(given, 'A stage of the pipeline');
    const [operator, ...more] = Object.keys(stage);
    if (operator === undefined || more.length > 0) {
      fail('INVALID_INPUT', 'A stage of the pipeline must have exactly one key');
    }
    const value = stage[operator];
    if (LOCAL_STAGES.has(operator)) return stage;
    if (operator === '$lookup') return { $lookup: lookup(flat(value, operator), scope) };
    if (operator === '$graphLookup') {
      return { $graphLookup: graphLookup(flat(value, operator), scope) };
    }
    if (operator === '$unionWith') {
      const union = typeof value === 'string' ? { coll: value } : flat(value, operator);
      return { $unionWith: unionWith(union, scope) };
    }
    if (operator === '$facet') {
      const facets = Object.entries(flat(value, operator));
      return { $facet: Object.fromEntries(facets.map(([k, p]) => [k, nested(p, scope, true)])) };
    }
    if (scope.loose) {
      const writes = operator === '$out' || operator === '$merge';
      return writes ? { [operator]: write(operator, value, scope) } : stage;
    }
    return fail('NOT_ALLOWED', `${operator}${ONLY_ALL}`);
  }

  /** A pipeline on a protected collection. */
  function limited(pipeline: unknown, scope: PipelineScope): Plain[] {
    const [first, ...rest] = nested(pipeline, scope);
    const result: Plain[] = [];
    if (first && '$geoNear' in first) {
      // Must be the first stage, and has a filter of its own.
      const near = flat(first.$geoNear, '$geoNear');
      result.push(
        { $geoNear: { ...near, query: limit(near.query, scope.tenant, scope.exact) } },
        ...rest,
      );
    } else if (first && '$match' in first) {
      // One stage, not two: $text is only allowed in the first one.
      result.push({ $match: limit(first.$match, scope.tenant, scope.exact) }, ...rest);
    } else {
      result.push(
        { $match: limit({}, scope.tenant, scope.exact) },
        ...(first ? [first, ...rest] : []),
      );
    }
    return result;
  }

  const addition = (stage: unknown, outer: PipelineScope): Plain => {
    const scope = { ...outer, touched: false };
    const checked = stageOf(stage, scope);
    const isRisky = !isCalmFilter(checked.$match) && (outer.touched || !outer.loose);
    if (scope.touched || isRisky) {
      fail('NOT_ALLOWED', 'Put this stage into the pipeline, instead of adding it to the cursor');
    }
    return checked;
  };

  const upsertWithTenant: Rewriter['upsertWithTenant'] = (filter, update, isId) => {
    const named = equalities(filter).find(isId);
    if (Array.isArray(update)) {
      if (named === undefined) return undefined;
      // A stage can set anything. What is not an id of the right type would be a document without a tenant.
      const path = `$${field}`;
      const type = typeof named === 'object' ? 'objectId' : typeof named;
      const isRight =
        type === 'number'
          ? { $isNumber: path }
          : { $and: [{ $eq: [{ $type: path }, type] }, { $ne: [path, ''] }] };
      return [...update, { $set: { [field]: { $cond: [isRight, path, { $literal: named }] } } }];
    }
    const copy = flat(update ?? {}, 'The update');
    if (isId(copy.$set?.[field]) || isId(copy.$setOnInsert?.[field])) return copy;
    if (named === undefined) return undefined;
    // Not left to MongoDB: it takes nothing from a filter that can never match.
    return { ...copy, $setOnInsert: { ...copy.$setOnInsert, [field]: named } };
  };

  const bulk = (operations: unknown, tenant: unknown, exact: boolean): Plain[] =>
    list(operations, 'bulkWrite()').map((given) => {
      const entry = flat(given, 'An operation of bulkWrite()');
      const [name, ...more] = Object.keys(entry);
      if (name === undefined || more.length > 0) {
        fail('INVALID_INPUT', 'An entry of bulkWrite() must have exactly one operation');
      }
      if (name === 'insertOne') {
        // The driver also takes { insertOne: document }.
        const document = entry.insertOne?.document;
        return document
          ? { insertOne: { document: owned(document, tenant) } }
          : { insertOne: owned(entry.insertOne, tenant) };
      }
      const part = flat(entry[name], name);
      const isExact = exact && !hasCollation(part);
      const filter = limit(part.filter, tenant, isExact, part.upsert);
      if (isExact && typeof tenant === 'string') part.collation = SIMPLE;
      if (name === 'updateOne' || name === 'updateMany') {
        return { [name]: { ...part, filter, update: changed(part.update, tenant, part.upsert) } };
      }
      if (name === 'replaceOne') {
        return { [name]: { ...part, filter, replacement: owned(part.replacement, tenant) } };
      }
      if (name === 'deleteOne' || name === 'deleteMany') return { [name]: { ...part, filter } };
      return fail('NOT_ALLOWED', `bulkWrite() with ${name}${ONLY_ALL}`);
    });

  const byFilter: Rewrite = ([filter, ...rest], tenant, { exact }) => [
    limit(filter, tenant, exact),
    ...rest,
  ];
  const byUpdate: Rewrite = ([filter, update, ...rest], tenant, { exact }) => {
    const upsert = rest[0]?.upsert;
    return [limit(filter, tenant, exact, upsert), changed(update, tenant, upsert), ...rest];
  };
  const byReplacement: Rewrite = ([filter, document, ...rest], tenant, { exact }) => [
    limit(filter, tenant, exact, rest[0]?.upsert),
    owned(document, tenant),
    ...rest,
  ];

  /** These take a collation in each operation, or none. */
  const WITHOUT_COLLATION = new Set(['insertOne', 'insertMany', 'bulkWrite']);
  /** Where the options are, if not in second place. */
  const THIRD = new Set([
    ...['updateOne', 'updateMany', 'findOneAndUpdate', 'update'],
    ...['replaceOne', 'findOneAndReplace', 'distinct'],
  ]);
  const rewrites: [string, Rewrite][] = [
    ['find', byFilter],
    ['findOne', byFilter],
    ['count', byFilter],
    ['countDocuments', byFilter],
    ['deleteOne', byFilter],
    ['deleteMany', byFilter],
    ['findOneAndDelete', byFilter],
    ['updateOne', byUpdate],
    ['updateMany', byUpdate],
    ['findOneAndUpdate', byUpdate],
    ['replaceOne', byReplacement],
    ['findOneAndReplace', byReplacement],
    // Mongoose 6 only: Model.remove() and Model.update().
    ['remove', byFilter],
    ['update', byUpdate],
    [
      'distinct',
      ([key, filter, ...rest], tenant, { exact }) => [key, limit(filter, tenant, exact), ...rest],
    ],
    ['insertOne', ([document, ...rest], tenant) => [owned(document, tenant), ...rest]],
    [
      'insertMany',
      ([documents, ...rest], tenant) => [
        list(documents, 'insertMany()').map((document) => owned(document, tenant)),
        ...rest,
      ],
    ],
    ['bulkWrite', ([ops, ...rest], tenant, { exact }) => [bulk(ops, tenant, exact), ...rest]],
    ['aggregate', ([pipeline, ...rest], _tenant, scope) => [limited(pipeline, scope), ...rest]],
  ];
  const operations = new Map(
    rewrites.map(([name, rewrite]): [string, Rewrite] => [
      name,
      (args, tenant, scope) => {
        const own = Array.from(args);
        const place = THIRD.has(name) ? 2 : 1;
        // First, and as a copy: "upsert" must be the same in the check and in the call.
        if (own.length > place) own[place] = options(own[place], scope);
        if (!WITHOUT_COLLATION.has(name)) own[place] = compareExactly(own[place], scope);
        return rewrite(own, tenant, scope);
      },
    ]),
  );

  return {
    ...{ operations, ordinary: nested, addition, options, compareExactly },
    ...{ target, equalities, upsertWithTenant },
  };
}
