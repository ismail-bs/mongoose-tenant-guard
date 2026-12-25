/**
 * Multi-tenant Mongoose: every operation on a protected model reads and changes
 * the data of one tenant, or stops with an error.
 *
 * Public API only; the work is in tenancy.ts and the modules it uses.
 *
 * @packageDocumentation
 */
export { createTenancy } from './tenancy';
export type { ModelLike, Tenancy, TenancyOptions } from './tenancy';
export { TenantError } from './errors';
export type { TenantErrorCode } from './errors';
export type { IndexProblem } from './indexes';
export type { ObjectIdLike, TenantId, TenantIdType } from './values';
