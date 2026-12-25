/**
 * What one tenancy knows: its options, the current tenant, and which collections
 * are protected or shared.
 *
 * Depends on collations.ts, rewrite.ts and values.ts. Used by every module that touches Mongoose.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Collations } from './collations';
import { fail } from './errors';
import { createRewriter, type Rewriter } from './rewrite';
import type { TenantIdType } from './values';

/** The tenant of the running code, or the permission to read all of them. */
export interface Context {
  /** The tenant id, as stored. */
  readonly tenant?: any;
  /** Inside runForAllTenants(). */
  readonly all?: true;
  /** From byTenant(): documents that are loaded here stay with this tenant. */
  readonly bound?: true;
}

/** Where a collection name is used. */
interface Places {
  /** Names of databases. Never forgotten, also after a model is deleted or a connection closed. */
  readonly databases: Set<string>;
  /** Weak, because an application may open and close many connections. */
  readonly connections: Set<WeakRef<any>>;
  readonly seen: WeakSet<object>;
}

/**
 * On a connection that openUri() was called for, until it is connected: the name of the database it goes to,
 * or true if that is not clear. A symbol of all copies of this package.
 */
const MOVING = Symbol.for('mongoose-tenant-guard.moving');

/**
 * The database in an address, or true if we may read it differently than the
 * driver, which trims spaces and takes `dbName` in any case, also from the query.
 */
function goalOf(uri: unknown, options: any): string | true {
  const names = Object.keys(options ?? {}).filter((key) => key.toLowerCase() === 'dbname');
  const parts = /^mongodb(?:\+srv)?:\/\/[^/?#\s]+(?:\/([\w-]*))?(?:\?([^#\s]*))?$/.exec(
    String(uri),
  );
  if (!parts || /dbname|%/i.test(parts[2] ?? '')) return true;
  const path = parts[1];
  if (names.length === 0) return path || 'test'; // what the driver takes without a name
  const { dbName } = options;
  return names.length === 1 && typeof dbName === 'string' && dbName !== '' ? dbName : true;
}

/** To be called before a connection is opened. */
export function markMoving(connection: any, uri: unknown, options: any): void {
  if (connection[MOVING] === undefined) {
    Object.defineProperty(connection, MOVING, { writable: true, value: false });
    connection.on('connected', () => (connection[MOVING] = false));
  }
  // Open, or opening: Mongoose goes on with the first address, whatever this one says.
  if (connection.readyState === 1 || connection.readyState === 2) return;
  connection[MOVING] = goalOf(uri, options);
}

/** Mongoose also takes `dbName: ''` as a name; the driver then uses the one in the address. */
const nameOf = (connection: any): string | undefined =>
  (connection.readyState === 1 && connection.db?.databaseName) || connection.name;

/**
 * The name of the database of a connection, if it is certain. Mongoose keeps the
 * old name until a connection that is opened again has connected, also if that
 * fails, and calls that are made before run on the new database. (`_closeCalled`:
 * after close(). A connection that was only interrupted comes back to the same database.)
 */
function databaseOf(connection: any): string | undefined {
  if (!connection) return undefined;
  const { readyState, _closeCalled, [MOVING]: isOpening } = connection;
  const name = nameOf(connection);
  const isMoving = readyState !== 1 && (readyState === 2 || _closeCalled || isOpening);
  return name && !isMoving ? name : undefined;
}

/** MongoDB keeps the documents of a time series in a second collection, which can be read as well. */
const mainName = (name: string) => name.replace(/^system\.buckets\./, '');

/**
 * A set of collections, by name and database. A second model or connection on
 * the same data must be found too, so the collection object alone is not enough.
 */
export class CollectionSet {
  private readonly places = new Map<string, Places>();
  private readonly objects = new WeakSet<object>();
  private readonly watched = new WeakSet<object>();

  /** @param onConnect - Called when a connection with one of these collections is open */
  constructor(private readonly onConnect?: (connection: any) => void) {}

  /** The number of different names. */
  get size(): number {
    return this.places.size;
  }

  add(collection: any): void {
    this.objects.add(collection);
    const { name, conn } = collection;
    const places: Places = this.places.get(name) ?? {
      databases: new Set(),
      connections: new Set(),
      seen: new WeakSet(),
    };
    this.places.set(name, places);
    if (!places.seen.has(conn)) places.connections.add(new WeakRef(conn));
    places.seen.add(conn);
    const current = nameOf(conn);
    if (current) places.databases.add(current);
    if (!this.watched.has(conn)) {
      this.watched.add(conn);
      // Each database that a protected connection was on, also if nobody asked while it was there.
      conn.on('connected', () => {
        const database = nameOf(conn);
        for (const own of this.places.values()) {
          if (own.seen.has(conn) && database) own.databases.add(database);
        }
        this.onConnect?.(conn);
      });
    }
  }

  /**
   * Whether a name means one of these collections on this connection, or in the
   * database that is named. The name of a database is known only after
   * connecting, and changes if a connection is opened again elsewhere, so it is
   * read anew. While it is not known, it counts as the same database: a needless
   * error is better than a leak.
   */
  has(given: string, connection: any, database?: string): boolean {
    const name = mainName(given);
    const places = this.places.get(name);
    if (!places) return false;
    if (database === undefined) {
      const own = connection?.collections?.[name];
      if (own && this.objects.has(own)) {
        const current = databaseOf(connection);
        if (current) places.databases.add(current);
        return true;
      }
    }
    const wanted = database ?? databaseOf(connection);
    let unknown = !wanted;
    for (const reference of places.connections) {
      const other = reference.deref();
      if (!other) {
        places.connections.delete(reference);
        continue;
      }
      // The old name of a closed connection stays right for the data it had.
      const old = nameOf(other);
      if (old) places.databases.add(old);
      if (other.readyState === 1 && old) continue;
      // Without a mark, it began to open before this package was there.
      const goal = other[MOVING] || (old && other.readyState !== 2 ? undefined : true);
      if (goal === true || (goal && goal === wanted)) unknown = true;
    }
    return unknown || places.databases.has(wanted!);
  }

  /** Whether a connection uses the same client of the driver as one of these collections. */
  sharesClient(connection: any): boolean {
    const { client } = connection;
    if (!client) return false;
    return [...this.places.values()].some(({ connections }) =>
      [...connections].some((reference) => reference.deref()?.client === client),
    );
  }

  /** Whether a database has any of these collections: the one of the connection, or the one that is named. */
  inDatabase(connection: any, database?: string): boolean {
    return [...this.places.keys()].some((name) => this.has(name, connection, database));
  }

  /**
   * Whether an aggregation on a connection can reach any of these collections.
   * Mongoose 8 and 9 run it in the first database of the client, which is not the
   * one of the connection after useDb() or with the option `dbName`; a cursor of it
   * runs in the one of the connection.
   */
  inAggregation(connection: any): boolean {
    if (this.size === 0) return false;
    // Until it is open, nobody knows what the client will be.
    if (connection.readyState !== 1 || !connection.client) return true;
    const { databaseName } = connection.client.db();
    return this.inDatabase(connection) || this.inDatabase(connection, databaseName);
  }
}

/** The state of one tenancy. */
export class State {
  readonly contexts = new AsyncLocalStorage<Context>();
  readonly protected = new CollectionSet((connection) => this.collations.load(connection));
  readonly sharedModels = new CollectionSet();
  readonly sharedNames = new Set<string>();
  readonly rewriter: Rewriter;
  readonly collations = new Collations();
  /** The Mongoose instances that this tenancy guards. */
  readonly instances = new Set<any>();

  constructor(
    readonly field: string,
    readonly idType: TenantIdType,
  ) {
    this.rewriter = createRewriter(field);
  }

  /** The current context, if any. */
  get context(): Context | undefined {
    return this.contexts.getStore();
  }

  /** The class for tenant ids of the type "objectId". */
  get ObjectId(): any {
    for (const mongoose of this.instances) return mongoose.Types.ObjectId;
    return undefined;
  }

  kindOf(name: string, connection: any, database?: string): 'tenant' | 'shared' | 'unknown' {
    if (this.protected.has(name, connection, database)) return 'tenant';
    return this.isShared(name, connection) ? 'shared' : 'unknown';
  }

  isShared(name: string, connection: any): boolean {
    return this.sharedNames.has(name) || this.sharedModels.has(name, connection);
  }

  /** Refuses what cannot be limited to one tenant, except inside runForAllTenants(). */
  requireAll(what: string): void {
    if (this.context?.all) return;
    fail(
      this.context ? 'NOT_ALLOWED' : 'NO_TENANT',
      `${what} reaches the data of every tenant. If that is what you want, call it inside runForAllTenants()`,
    );
  }
}

/** On a query that has run, and its clones: the tenant that the plugin has added to the filter, to show it. */
export const SHOWN = Symbol.for('mongoose-tenant-guard.shown');

/** Marks functions of this package, so that nothing is wrapped twice, also by a second copy of it. */
export const MARK = Symbol.for('mongoose-tenant-guard.mark');

/** Replaces a method once. */
export function wrapMethod(
  owner: any,
  name: string,
  make: (original: (...args: any[]) => any) => (...args: any[]) => any,
): void {
  const original = owner[name];
  if (typeof original !== 'function' || original[MARK]) return;
  const wrapper: any = make(original);
  wrapper[MARK] = true;
  // Not enumerable: Mongoose and other plugins loop over the properties of models and documents.
  Object.defineProperty(owner, name, {
    configurable: true,
    writable: true,
    enumerable: false,
    value: wrapper,
  });
}
