/**
 * The one error class of the package, with a stable code.
 *
 * Used by every other module. Messages name models, collections and operations,
 * never a tenant id or another value: errors end up in logs, and logs are often
 * readable by more people than the data.
 */

/**
 * Why the guard stopped an operation.
 *
 * - `NO_TENANT`: a protected model was used outside `runAsTenant()`, `byTenant()` and
 *   `runForAllTenants()`, or a new document has no tenant.
 * - `INVALID_TENANT_ID`: the id is empty, or not of the type of the tenant field.
 * - `OTHER_TENANT`: a document, update or upsert names another tenant.
 * - `NOT_ALLOWED`: an operation or pipeline stage that cannot be limited to one tenant.
 * - `UNDECLARED_COLLECTION`: a join reads a collection that is neither protected nor shared.
 * - `INVALID_INPUT`: a filter, update or pipeline has a shape the guard cannot check.
 * - `CONFIGURATION`: something is set up wrongly; thrown at start, or by the first operation.
 *
 * @since 1.0.0
 */
export type TenantErrorCode =
  | 'NO_TENANT'
  | 'INVALID_TENANT_ID'
  | 'OTHER_TENANT'
  | 'NOT_ALLOWED'
  | 'UNDECLARED_COLLECTION'
  | 'INVALID_INPUT'
  | 'CONFIGURATION';

/** On every TenantError, also of another copy of this package. */
const IS_TENANT_ERROR = Symbol.for('mongoose-tenant-guard.error');

/**
 * Thrown when an operation could reach the data of another tenant.
 *
 * @example
 * ```ts
 * try {
 *   await Student.find({});
 * } catch (error) {
 *   if (error instanceof TenantError && error.code === 'NO_TENANT') console.log('No school is set');
 * }
 * ```
 * @since 1.0.0
 */
export class TenantError extends Error {
  /** The reason, stable across versions. Check this, not the message. */
  readonly code: TenantErrorCode;

  /**
   * @param code - The reason
   * @param message - What happened and what to do, without any value
   */
  constructor(code: TenantErrorCode, message: string) {
    super(message);
    this.name = 'TenantError';
    this.code = code;
    Object.defineProperty(this, IS_TENANT_ERROR, { value: true });
  }

  /**
   * Makes `instanceof` true for errors of another copy of this package. Next.js bundles one copy for pages and
   * one for routes, and both work on the same Mongoose.
   *
   * @param value - Anything
   * @returns Whether it is a TenantError
   */
  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== TenantError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return (value as any)?.[IS_TENANT_ERROR] === true;
  }
}

/** Throws a TenantError; usable as an expression. */
export function fail(code: TenantErrorCode, message: string): never {
  throw new TenantError(code, message);
}
