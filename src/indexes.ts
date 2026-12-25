/**
 * Unique fields per tenant.
 *
 * `email: { type: String, unique: true }` makes an index over all tenants: a
 * second school could not have a student with the same email, and the error
 * would tell it that somebody else has one. So unique indexes of a protected
 * schema start with the tenant field.
 *
 * Depends on state.ts. Used by models.ts and tenancy.ts.
 */
import { fail } from './errors';
import { MARK, type State } from './state';

type Index = [fields: Record<string, any>, options: Record<string, any>];

/** Finds the definition of a path, also inside subdocuments and lists of them. */
function findPath(schema: any, path: string): any {
  const direct = schema.path(path);
  if (direct) return direct;
  const parts = path.split('.');
  for (let size = parts.length - 1; size > 0; size--) {
    const parent = schema.path(parts.slice(0, size).join('.'));
    if (parent?.schema) return findPath(parent.schema, parts.slice(size).join('.'));
  }
  return undefined;
}

/**
 * `sparse` leaves out documents without the field, but only if they have none
 * of the fields of the index, and every document has a tenant. So it becomes a
 * filter that does the same.
 */
function withoutSparse(schema: any, fields: Record<string, any>, options: Record<string, any>) {
  const { sparse, ...rest } = options;
  if (!sparse) return rest;
  const names = Object.keys(fields);
  if (names.length > 1) {
    fail(
      'CONFIGURATION',
      `The unique index on ${names.map((name) => `"${name}"`).join(', ')} is sparse, which has no effect with a tenant. Use partialFilterExpression instead`,
    );
  }
  // For text, this form also allows many empty values and null, and searches still use the index. The more
  // obvious { $type: 'string' } does not: MongoDB then reads the whole collection.
  const isText = findPath(schema, names[0])?.instance === 'String';
  const filter = isText ? { $gt: '' } : { $exists: true };
  return { partialFilterExpression: { [names[0]]: filter }, ...rest };
}

/** One index of a schema, limited to a tenant if it is unique. */
function limitIndex(state: State, schema: any, [fields, options]: Index): Index {
  const { tenantUnique, ...rest } = options ?? {};
  const names = Object.keys(fields);
  if (!rest.unique || names.includes(state.field)) return [fields, rest];
  const isGlobal =
    tenantUnique === false ||
    (names.length === 1 && findPath(schema, names[0])?.options?.tenantUnique === false);
  if (isGlobal) return [fields, rest];
  if (rest.expireAfterSeconds !== undefined || rest.expires !== undefined) {
    // MongoDB lets only an index with one field expire, so neither rule would exist.
    fail(
      'CONFIGURATION',
      `"${names[0]}" is unique and expires, which needs two indexes. Remove one of them from the field, and add it with schema.index()`,
    );
  }
  return [{ [state.field]: 1, ...fields }, withoutSparse(schema, fields, rest)];
}

/** Changes what `schema.indexes()` says; Mongoose creates and compares indexes from that. */
export function limitUniqueIndexes(state: State, schema: any): void {
  const original = schema.indexes;
  if (original[MARK]) return;
  const indexes: any = function (this: any): Index[] {
    return original.call(this).map((index: Index) => limitIndex(state, this, index));
  };
  indexes[MARK] = true;
  Object.defineProperty(schema, 'indexes', {
    configurable: true,
    writable: true,
    enumerable: false,
    value: indexes,
  });
  schema.indexes(); // Problems with sparse and expires are errors now, not when an index is created.
}

/**
 * A difference between the unique indexes of the database and the schema.
 *
 * @since 1.0.0
 */
export interface IndexProblem {
  /** Name of the model. */
  model: string;
  /** Name of the collection. */
  collection: string;
  /** The fields of the index, for example `{ email: 1 }`. */
  fields: Record<string, unknown>;
  /** Name of the index in the database; undefined if it does not exist yet. */
  name?: string;
  /**
   * `global`: an old unique index still covers all tenants, so two tenants cannot have the same value.
   * Drop it. `missing`: the unique index per tenant does not exist, so nothing stops duplicates. `sparse`: the
   * index has the right fields, but not the filter that allows many documents of one tenant to leave a sparse
   * field out. Drop it and create it again.
   */
  problem: 'global' | 'missing' | 'sparse';
}

const keyOf = (fields: object) => JSON.stringify(Object.entries(fields));

const uniqueOf = (model: any): Index[] =>
  (model.schema.indexes() as Index[]).filter(([, options]) => options.unique);

/**
 * Compares the unique indexes of one model with the database.
 *
 * @param sharing - All models of this collection, such as a parent and its children. An index that
 *   one of them wants is not an old one for the others.
 */
export async function compareIndexes(
  state: State,
  model: any,
  sharing: any[],
): Promise<IndexProblem[]> {
  const common = { model: model.modelName as string, collection: model.collection.name as string };
  const wanted = uniqueOf(model);
  const wantedByAny = sharing.flatMap(uniqueOf).map(([fields]) => fields);
  let existing: any[];
  try {
    existing = await model.listIndexes();
  } catch (error: any) {
    if (error?.code === 166) return []; // CommandNotSupportedOnView: a view has no indexes of its own.
    if (error?.codeName !== 'NamespaceNotFound' && error?.code !== 26) throw error;
    existing = [];
  }
  const unique = existing.filter((index) => index.unique);
  const has = (list: object[], fields: object) => list.some((own) => keyOf(own) === keyOf(fields));
  const old = unique.filter(({ key }) => !(state.field in key) && !has(wantedByAny, key));
  const missing = wanted.filter(
    ([fields]) =>
      !has(
        unique.map(({ key }) => key),
        fields,
      ),
  );
  const sparse = unique.filter(({ key, partialFilterExpression }) =>
    wanted.some(
      ([fields, options]) =>
        keyOf(fields) === keyOf(key) && options.partialFilterExpression && !partialFilterExpression,
    ),
  );
  return [
    ...sparse.map(({ key, name }): IndexProblem => {
      return { ...common, fields: key, name, problem: 'sparse' };
    }),
    ...old.map(({ key, name }): IndexProblem => {
      return { ...common, fields: key, name, problem: 'global' };
    }),
    ...missing.map(([fields]): IndexProblem => ({ ...common, fields, problem: 'missing' })),
  ];
}
