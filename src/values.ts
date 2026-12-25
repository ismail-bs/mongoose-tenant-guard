/**
 * Checks of untrusted shapes, and the tenant id.
 *
 * Depends on errors.ts. Used by every module that reads a filter, document,
 * update or pipeline.
 */
import { fail } from './errors';

/**
 * An ObjectId, of any version of `bson`.
 *
 * @since 1.0.0
 */
export interface ObjectIdLike {
  /**
   * The id as text.
   *
   * @returns 24 hexadecimal characters
   */
  toHexString(): string;
}

/**
 * A tenant id as the application may give it.
 *
 * @since 1.0.0
 */
export type TenantId = string | number | ObjectIdLike;

/**
 * How the tenant id is stored: `string` (default), `number` or `objectId`.
 *
 * @since 1.0.0
 */
export type TenantIdType = 'string' | 'number' | 'objectId';

/** An object whose keys are all its own: safe to read, copy and send. */
export type Plain = Record<string, any>;

/** Made by `{}`, JSON.parse() or a query string, in any realm, and not by a class. */
export function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * Whether BSON sends a value as one of its own types, so that nothing in it is
 * an operator. The marker alone proves nothing: a visitor can write
 * `{ "_bsontype": null, "x": { "$toInt": "$salary" } }`, which BSON sends as an
 * ordinary object. JSON cannot make an object of a class. A DBRef can have any fields.
 */
export const isBsonValue = (value: any): boolean =>
  value !== null &&
  typeof value === 'object' &&
  typeof value._bsontype === 'string' &&
  value._bsontype !== 'DBRef' &&
  !isPlainObject(value);

/** The marker of ObjectId is `ObjectID` in bson 4 (Mongoose 6). */
export const isObjectId = (value: any): boolean =>
  isBsonValue(value) && (value._bsontype === 'ObjectId' || value._bsontype === 'ObjectID');

/** The same stored value: what MongoDB compares, not what `==` or toString() would. */
export const isSameId = (value: unknown, tenant: unknown): boolean =>
  value === tenant || (isObjectId(value) && isObjectId(tenant) && String(value) === String(tenant));

/** The same when read by a person: `'1'` and `1`. Only for early and clearer errors. */
export const looksSame = (a: unknown, b: unknown): boolean => String(a) === String(b);

/**
 * A copy of an object after checking that BSON will send what we see. BSON
 * leaves out functions and `undefined`, unpacks a Map, calls toBSON(), and in
 * older versions also sends inherited keys. Each of these could hide a
 * `$lookup` or a tenant from the checks. The copy also reads every getter once.
 */
export function flat(value: unknown, what: string): Plain {
  const unusual =
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.prototype.toString.call(value) === '[object Map]' ||
    typeof (value as Plain).toBSON === 'function';
  if (unusual) fail('INVALID_INPUT', `${what} must be a plain object`);
  for (const key in value as Plain) {
    if (Object.hasOwn(value as Plain, key)) continue;
    // Methods of a class are not data, and the copy leaves them out.
    if (typeof (value as Plain)[key] !== 'function') {
      fail('INVALID_INPUT', `${what} must be a plain object, without inherited keys`);
    }
  }
  const copy = { ...(value as Plain) };
  // Of the copy, because that is what will be sent: a getter can give something else the second time.
  if ('_bsontype' in copy || '_bsontype' in (value as Plain) || typeof copy.toBSON === 'function') {
    fail('INVALID_INPUT', `${what} must be a plain object`);
  }
  return copy;
}

/**
 * A frozen copy that shares no list and no plain object with the original, so
 * that nobody can change it after the checks. Other values, such as an ObjectId, are shared.
 * Only for the checks before a call, because input that is nested too deeply is an error here.
 */
export function ownCopy(value: any): any {
  if (value === null || typeof value !== 'object') return value;
  if (typeof value.toBSON === 'function') return value; // Also a list: populated documents become their ids.
  if (Array.isArray(value)) return Object.freeze(value.map(ownCopy));
  if (!isPlainObject(value)) return value;
  const entries = Object.entries(value).map(([key, inner]) => [key, ownCopy(inner)]);
  return Object.freeze(Object.fromEntries(entries));
}

/** A copy of a list; `undefined` counts as an empty one. */
export function list(value: unknown, what: string): any[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('INVALID_INPUT', `${what} must be a list`);
  return Array.from(value as any[]);
}

/** JSON.parse() gives the same number for 9007199254740992 and …993: two customers would be one. */
const isUsableNumber = (id: unknown): id is number =>
  typeof id === 'number' && Math.abs(id) <= Number.MAX_SAFE_INTEGER;

/** Whether a stored value is a tenant id of this type. */
export function isStoredId(value: unknown, type: TenantIdType): boolean {
  if (type === 'string') return typeof value === 'string' && value !== '';
  if (type === 'number') return isUsableNumber(value);
  return isObjectId(value);
}

const MAX_LENGTH = 1000;

/**
 * The guard compares with a regular expression, and MongoDB takes no NUL and no
 * very long text in one. Half of a surrogate pair is stored as U+FFFD, so two
 * such ids would be the same tenant.
 */
const isUsableText = (text: string): boolean =>
  text !== '' &&
  text.length <= MAX_LENGTH &&
  !text.includes('\0') &&
  (text as unknown as { isWellFormed(): boolean }).isWellFormed();

/**
 * The id as it is stored. An object such as `{ $ne: null }`, which a web
 * framework makes of `?tenant[$ne]=`, is refused: it would match every tenant.
 */
export function toTenantId(id: unknown, type: TenantIdType, ObjectId?: any): any {
  if (type === 'string') {
    const text = isUsableNumber(id) ? String(id) : id;
    const value = isObjectId(text) ? String(text) : text;
    if (typeof value === 'string' && isUsableText(value)) return value;
    return fail(
      'INVALID_TENANT_ID',
      `The tenant id must be a text of 1 to ${MAX_LENGTH} characters, a number or an ObjectId`,
    );
  }
  if (type === 'number') {
    if (isUsableNumber(id)) return id;
    return fail(
      'INVALID_TENANT_ID',
      'The tenant id must be a number up to Number.MAX_SAFE_INTEGER (idType is "number")',
    );
  }
  const hex = isObjectId(id) || typeof id === 'string' ? String(id) : '';
  if (!/^[0-9a-f]{24}$/i.test(hex)) {
    return fail('INVALID_TENANT_ID', 'The tenant id must be an ObjectId (idType is "objectId")');
  }
  if (!ObjectId) {
    return fail('CONFIGURATION', 'Add tenancy.plugin to a schema before you use a tenant id');
  }
  // Always the class of this Mongoose: the driver refuses an ObjectId of another bson version.
  return id instanceof ObjectId ? id : new ObjectId(hex);
}
