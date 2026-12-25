/**
 * Refuses the option `timeoutMS` on a MongoDB driver with a known bug.
 *
 * The drivers 6.11 to 6.21 and 7.0 to 7.7 (Mongoose 8.9 and later 8.x, 9.0 to 9.11) give a connection back
 * while the answer of a call that was too late is still on its way. The next call on it gets that answer, which
 * can be the data of another tenant (GHSA-77w5-j825-v4qm). The guard cannot see which answer is wrong, so it
 * does not let the option through.
 *
 * It looks at what the driver does, not at its version: a repaired driver never keeps the option, and
 * the ones of Mongoose 6 and 7 do not know it. A list of versions would be wrong as soon as somebody changes the driver.
 *
 * Depends on errors.ts. Used by collection.ts, mongoose.ts and tenancy.ts.
 */
import { fail } from './errors';

/** Whether the driver keeps the option, by the class of its client. */
const affected = new WeakMap<object, boolean>();

/** Asks a collection object of the driver, which is made without a request to the database. */
export function isAffected(client: any): boolean {
  const known = affected.get(client.constructor);
  if (known !== undefined) return known;
  const result = client.db?.('test')?.collection?.('test', { timeoutMS: 1 })?.timeoutMS === 1;
  affected.set(client.constructor, result);
  return result;
}

/** Also of a session, and of the transaction that it is in. */
const hasLimit = (options: any): boolean =>
  options?.timeoutMS != null ||
  options?.defaultTimeoutMS != null ||
  options?.session?.timeoutMS != null ||
  options?.session?.timeoutContext != null;

const refuse = (what: string): never =>
  fail(
    'CONFIGURATION',
    `${what} has the option timeoutMS. With this version of the MongoDB driver, one tenant can then get the answer of another. Remove timeoutMS, or update to Mongoose 9.12 or later (GHSA-77w5-j825-v4qm)`,
  );

/** Refuses a connection that was opened with the option. Until connect() is called, nobody can know. */
export function refuseTimeoutOf(connection: any): void {
  // An affected driver has it here; a repaired one leaves it out, whatever was asked for.
  if (connection?.client?.timeoutMS != null) refuse('The connection');
}

/** Refuses the option in the options of one call. */
export function refuseTimeoutIn(connection: any, what: string, options: readonly unknown[]): void {
  if (!options.some(hasLimit)) return;
  if (connection?.client && isAffected(connection.client)) refuse(what);
}
