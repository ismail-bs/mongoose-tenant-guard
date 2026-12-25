/**
 * Expressions (`$expr`) in filters.
 *
 * MongoDB decides itself in which order it checks the parts of a filter. It can
 * calculate `{ $expr: { $toInt: '$name' } }` for a row of another tenant before it
 * looks at the tenant. That row is not returned, but the calculation can fail, and
 * the error shows the value: "Failed to parse number 'Karim'". Even without the
 * text, error or no error is an answer about the row.
 *
 * Depends on values.ts. Used by rewrite.ts.
 */
import { types } from 'node:util';
import { fail } from './errors';
import { flat, isBsonValue, list, type Plain } from './values';

/** Operators that never fail, whatever a row holds. */
const CALM = new Set([
  ...['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$cmp'],
  ...['$and', '$or', '$not', '$cond', '$ifNull'],
  ...['$type', '$isNumber', '$isArray'],
]);

/**
 * What a filter can have besides names of fields. An allow-list: MongoDB also
 * takes operators for its own use, and `$_internalSchemaXor` can hide an `$expr`.
 */
const OPERATORS = new Set([
  ...['$and', '$or', '$nor', '$expr', '$text', '$comment'],
  ...['$jsonSchema', '$sampleRate', '$alwaysTrue', '$alwaysFalse'],
]);

const isObject = (value: unknown): value is Plain => value !== null && typeof value === 'object';

const isMap = (value: unknown) => Object.prototype.toString.call(value) === '[object Map]';

/**
 * The values of an object, or nothing if one of them could change after this look
 * at it, or if BSON sends more than its own keys: the entries of a Map, and in
 * Mongoose 6 also inherited keys.
 */
function valuesOf(object: Plain): [string, unknown][] | undefined {
  if (isMap(object)) return undefined;
  for (const key in object) if (!Object.hasOwn(object, key)) return undefined;
  const entries: [string, unknown][] = [];
  for (const [key, own] of Object.entries(Object.getOwnPropertyDescriptors(object))) {
    if (!('value' in own)) return undefined;
    entries.push([key, own.value]);
  }
  return entries;
}

const isPairWithList = (value: unknown) =>
  Array.isArray(value) && value.length === 2 && Array.isArray(value[1]);

/**
 * Whether an expression can fail on no row. These are left as they are, because
 * MongoDB finds rows for them on an index, for example in a `$lookup` with `let`.
 */
function isCalm(expression: unknown): boolean {
  if (typeof expression === 'function') return false;
  if (!isObject(expression)) return true;
  if (expression instanceof Date || expression instanceof RegExp) return true;
  if (isBsonValue(expression)) return true;
  if (typeof expression.toBSON === 'function') return false;
  if (Array.isArray(expression)) return expression.every(isCalm);
  return (
    valuesOf(expression)?.every(
      ([key, value]) =>
        key === '$literal' ||
        // $in fails only if the second part is not a list.
        ((!key.startsWith('$') || CALM.has(key) || (key === '$in' && isPairWithList(value))) &&
          isCalm(value)),
    ) ?? false
  );
}

/** Whether a filter has no expression that can fail. In doubt: no. */
export function isCalmFilter(filter: unknown): boolean {
  if (typeof filter === 'function') return false;
  if (!isObject(filter) || filter instanceof Date || filter instanceof RegExp) return true;
  if (isBsonValue(filter)) return true;
  if (typeof filter.toBSON === 'function') return false;
  if (Array.isArray(filter)) return filter.every(isCalmFilter);
  return (
    valuesOf(filter)?.every(([key, value]) => {
      if (key === '$expr') return isCalm(value);
      return key !== '$where' && !key.startsWith('$_') && isCalmFilter(value);
    }) ?? false
  );
}

/** Lets the parts of an expression that can fail look at the tenant first; the others can still use an index. */
function tamedExpression(expression: any, isOwn: unknown): unknown {
  const parts = expression?.$and;
  const isList = Array.isArray(parts) && Object.keys(expression).length === 1;
  if (!isList) return { $cond: [isOwn, expression, false] };
  const calm: unknown[] = [];
  const others: unknown[] = [];
  for (const part of parts) (isCalm(part) ? calm : others).push(part);
  return { $and: [...calm, { $cond: [isOwn, { $and: others }, false] }] };
}

/**
 * Refuses the internal operators of MongoDB below a field, where the others are harmless.
 *
 * @returns The value, with what toBSON() gives in the place of documents and other objects that have it. It
 * is called once, and what is sent has none, because it can give something else the second time.
 */
function withoutInternal(given: any): unknown {
  if (typeof given === 'function' && typeof given.toBSON === 'function') {
    const sent = given.toBSON();
    return typeof sent === 'function' ? () => undefined : withoutInternal(sent);
  }
  if (!isObject(given) || isBsonValue(given) || given instanceof Date) return given;
  const isCalled = typeof given.toBSON === 'function';
  const value: unknown = isCalled ? given.toBSON() : given;
  if (value !== given) return withoutInternal(value);
  if (types.isUint8Array(value)) {
    // Also a Buffer, to which Mongoose gives a toBSON(). BSON sends other views as objects.
    return isCalled ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : value;
  }
  const entries: [any, unknown][] = isMap(given)
    ? [...(given as unknown as Map<any, unknown>)]
    : [];
  for (const key in given) entries.push([key, given[key]]); // Also inherited keys: see valuesOf().
  let isChanged = isCalled;
  const checked = entries.map(([key, inner]): [any, unknown] => {
    if (String(key).startsWith('$_')) fail('NOT_ALLOWED', `${key} is not allowed for a tenant`);
    const own = withoutInternal(inner);
    if (own !== inner) isChanged = true;
    return [key, own];
  });
  if (!isChanged) return given;
  if (isMap(given)) return new Map(checked);
  // BSON leaves functions out, so nothing is lost without them.
  const sent = checked.filter(([, own]) => typeof own !== 'function');
  return Array.isArray(given)
    ? Object.assign([...given], Object.fromEntries(sent))
    : Object.fromEntries(sent);
}

/**
 * A copy of a filter in which every expression that can fail looks at the tenant
 * first. `$cond` calculates only the branch it needs.
 *
 * @param isOwn - An expression that is true for rows of the tenant and never fails
 */
export function tamed(filter: Plain, isOwn: unknown): Plain {
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$where') {
      fail('NOT_ALLOWED', '$where can run on the rows of other tenants. Use $expr instead');
    }
    if (key.startsWith('$') && !OPERATORS.has(key)) {
      fail('NOT_ALLOWED', `${key} in a filter is not allowed for a tenant`);
    }
    if (key === '$expr' && !isCalm(value)) filter[key] = tamedExpression(value, isOwn);
    if (key === '$and' || key === '$or' || key === '$nor') {
      filter[key] = list(value, key).map((part) => tamed(flat(part, `A part of ${key}`), isOwn));
    } else if (key !== '$expr') filter[key] = withoutInternal(value);
  }
  return filter;
}
