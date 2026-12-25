/**
 * Which collections have a collation of their own.
 *
 * With a collation, MongoDB can treat "acme" and "ACME" as equal, so the guard has
 * to compare text a second time, with a regular expression. That has a price: MongoDB
 * cannot answer from the index alone, and does not repeat an upsert that lost a
 * race. Most collections have no collation. So the guard asks the database, about
 * once a minute, and more often while a collection does not exist yet. It compares twice
 * until it knows better.
 *
 * Depends on nothing. Used by state.ts and mongoose.ts.
 */

/** A change from outside this process is noticed after this time. */
const FRESH_MS = 60_000;
/** A collection that did not exist may exist by now. */
const RETRY_MS = 500;

interface Known {
  /** The database object of the driver: a connection that is opened again has another one. */
  readonly db: any;
  /** Name of the collection, and whether it compares text exactly. Undefined: could not be read. */
  names?: Map<string, boolean>;
  at: number;
  isLoading: boolean;
}

/** What is known about the collations of each connection. */
export class Collations {
  private known = new WeakMap<object, Known>();

  /** Whether text in a collection is certainly compared exactly, if the operation has no collation. */
  isExact(connection: any, name: string): boolean {
    const { db } = connection;
    if (connection.readyState !== 1 || !db) return false;
    let own = this.known.get(connection);
    if (own?.db !== db) own = undefined;
    const isExact = own?.names?.get(name);
    const age = own ? Date.now() - own.at : Infinity;
    if (!own?.isLoading && age > (own?.names && isExact === undefined ? RETRY_MS : FRESH_MS)) {
      this.load(connection);
    }
    return isExact === true;
  }

  /** Forgets everything: a collection is created, dropped or renamed. */
  forget(): void {
    this.known = new WeakMap();
  }

  /** Asks the database, in the background. */
  load(connection: any): void {
    const { db } = connection;
    if (typeof db?.listCollections !== 'function') return;
    const { known } = this;
    const own: Known = {
      db,
      names: known.get(connection)?.db === db ? known.get(connection)?.names : undefined,
      at: Date.now(),
      isLoading: true,
    };
    known.set(connection, own);
    const read = async () => {
      try {
        const collections: any[] = await db.listCollections().toArray();
        own.names = new Map(collections.map(({ name, options }) => [name, !options?.collation]));
      } catch {
        // No permission, or the connection is closed: the guard goes on comparing twice.
        own.names = undefined;
      }
      own.isLoading = false;
    };
    void read();
  }
}
