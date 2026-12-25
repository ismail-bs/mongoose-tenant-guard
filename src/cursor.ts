/**
 * Cursors of the MongoDB driver: they can be changed after the guard has checked
 * the operation, until the first document is read. And in Mongoose 6 they call back.
 *
 * Depends on errors.ts, rewrite.ts and values.ts. Used by collection.ts and mongoose.ts.
 */
import { AsyncResource } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { fail } from './errors';
import type { PipelineScope, Rewriter } from './rewrite';
import { ownCopy } from './values';

/** Methods that add a stage to an aggregation. addStage() is new in the driver of Mongoose 8. */
const BUILDERS = [
  ...['group', 'limit', 'match', 'out', 'project', 'lookup', 'redact'],
  ...['skip', 'sort', 'unwind', 'geoNear', 'addStage'],
];

/** Replaces a property. Other plugins may wrap it again, so it stays writable. */
export const replace = (object: object, name: string, value: unknown) =>
  Object.defineProperty(object, name, {
    configurable: true,
    writable: true,
    enumerable: false,
    value,
  });

/**
 * Arguments for the driver of Mongoose 6, which calls back from a socket, in the
 * context of the request that opened it: another tenant.
 */
export const bindLast = (args: any[]): any[] =>
  args.map((arg, i) =>
    typeof arg === 'function' && i === args.length - 1 ? AsyncResource.bind(arg) : arg,
  );

/** Other methods of a cursor that give the cursor back. */
const SETTINGS = [
  ...['addCursorFlag', 'batchSize', 'maxTimeMS', 'map'],
  ...['withReadPreference', 'withReadConcern'],
];

/**
 * What aggregate() gives when it was refused: a cursor that fails when it is
 * read. An error that is thrown would end the process, because the cursors of
 * Mongoose 6 to 8 call aggregate() in a callback where nobody can catch it. The
 * driver also tells most errors only when a cursor is read.
 *
 * Like a cursor of the driver, it is closed after the error, says so with the
 * event "close", and is then at its end. A loop that goes on until the end, or
 * until the cursor is closed, would never stop otherwise.
 */
export function failedCursor(error: unknown): any {
  const cursor: any = new EventEmitter();
  Object.assign(cursor, { closed: false, killed: false, pipeline: [] });
  const close = () => {
    if (cursor.closed) return;
    cursor.closed = true;
    process.nextTick(() => cursor.emit('close'));
  };
  /** To a callback (Mongoose 6), or as a promise. */
  const answer = (callback: unknown, work: Promise<unknown>) => {
    if (typeof callback !== 'function') return work;
    const call = callback as (...args: unknown[]) => void;
    work.then(
      (result) => process.nextTick(call, undefined, result),
      (failure) => process.nextTick(call, failure),
    );
    return undefined;
  };
  const read = async (end: unknown) => {
    if (cursor.closed) return end;
    // Reads that start together all fail. The next one, after the error, finds the end.
    await undefined;
    close();
    throw error;
  };
  const last = (args: unknown[]) => args[args.length - 1];
  for (const name of [...BUILDERS, ...SETTINGS]) cursor[name] = () => cursor;
  return Object.assign(cursor, {
    next: (callback: unknown) => answer(callback, read(null)),
    tryNext: (callback: unknown) => answer(callback, read(null)),
    hasNext: (callback: unknown) => answer(callback, read(false)),
    toArray: (callback: unknown) => answer(callback, read([])),
    // The first function that forEach() gets is not a callback.
    forEach: (_each: unknown, callback: unknown) => answer(callback, read(undefined)),
    explain: (...args: unknown[]) => answer(last(args), Promise.reject(error)),
    close: (...args: unknown[]) => {
      close();
      return answer(last(args), Promise.resolve());
    },
    clone: () => failedCursor(error),
    rewind: () => {
      cursor.closed = false;
    },
    stream: () =>
      new Readable({
        objectMode: true,
        read() {
          if (cursor.closed) this.push(null);
          else this.destroy(error as Error);
          close();
        },
      }),
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        await read(undefined);
        return { done: true, value: undefined };
      },
      return: async () => {
        close();
        return { done: true, value: undefined };
      },
    }),
  });
}

const isCursor = (value: any): boolean =>
  value !== null && typeof value === 'object' && typeof value.toArray === 'function';

/** Cursors that are done: a version of Mongoose can give the same one twice, as a result and to a callback. */
const guarded = new WeakSet<object>();
const bound = new WeakSet<object>();

/**
 * The driver of Mongoose 6 calls back from a socket, in the context of the
 * request that opened it: another tenant. What Mongoose does then, such as
 * loading for populate(), would run for that tenant. So a callback keeps the
 * context of its caller, on every collection, because an ordinary document can
 * have a reference to a protected one.
 */
export function bindCallbacks(cursor: any): any {
  if (!isCursor(cursor) || bound.has(cursor)) return cursor;
  bound.add(cursor);
  if (cursor.toArray.length === 0) return cursor; // Mongoose 7 and later: promises only.
  for (const name of ['next', 'hasNext', 'tryNext', 'toArray', 'forEach', 'close', 'count']) {
    const original = cursor[name];
    if (typeof original !== 'function') continue;
    replace(cursor, name, (...args: any[]) =>
      original.apply(
        cursor,
        args.map((arg) => (typeof arg === 'function' ? AsyncResource.bind(arg) : arg)),
      ),
    );
  }
  return cursor;
}

/** count() of a find cursor takes options of its own, and `dbName` sends it to another database. */
export function guardCount(cursor: any, isProtected = false): any {
  const count = cursor?.count;
  if (typeof count !== 'function' || !isCursor(cursor)) return cursor;
  replace(cursor, 'count', (options: any, ...more: any[]) => {
    if (options?.dbName != null || options?.authdb != null) {
      fail('NOT_ALLOWED', 'count() on a cursor does not take the option "dbName"');
    }
    if (isProtected && options?.collation != null) {
      fail('NOT_ALLOWED', 'count() on a cursor does not take a collation. Give it to find()');
    }
    const own = options !== null && typeof options === 'object' ? { ...options } : options;
    return count.call(cursor, own, ...more);
  });
  return guardClone(cursor, (copy) => guardCount(copy));
}

function guardClone(cursor: any, guard: (cursor: any) => any): any {
  const { clone } = cursor;
  if (typeof clone === 'function')
    replace(cursor, 'clone', () => bindCallbacks(guard(clone.call(cursor))));
  return cursor;
}

/**
 * The cursor of find() on a protected collection. Nothing may replace the filter, and a collation must be known
 * when the filter is made.
 */
export function guardFind(cursor: any): any {
  if (!isCursor(cursor) || guarded.has(cursor)) return cursor;
  guarded.add(cursor);
  // addQueryModifier('$query', …) is another way to write filter().
  for (const name of ['filter', 'addQueryModifier', 'collation']) {
    if (typeof cursor[name] !== 'function') continue;
    replace(cursor, name, () =>
      fail('NOT_ALLOWED', `${name}() on a cursor is not allowed for a tenant. Give it to find()`),
    );
  }
  // The driver of Mongoose 8 and 9 keeps the filter in an ordinary property.
  if (Object.hasOwn(cursor, 'cursorFilter')) {
    Object.defineProperty(cursor, 'cursorFilter', { writable: false, configurable: false });
  }
  return guardClone(guardCount(cursor, true), guardFind);
}

/**
 * The cursor of aggregate(), on any collection: each stage that is added is checked like the first ones.
 * The first ones are frozen copies already. Nothing here may fail: in Mongoose 6 to 8 that ends the process.
 */
export function guardAggregate(rewriter: Rewriter, scope: PipelineScope, cursor: any): any {
  if (!isCursor(cursor) || guarded.has(cursor)) return cursor;
  guarded.add(cursor);
  // The driver of Mongoose 8 and 9 reads its options again when it starts, and "out" is one.
  if (Object.hasOwn(cursor, 'aggregateOptions')) {
    const options = Object.freeze({ ...cursor.aggregateOptions });
    Object.defineProperty(cursor, 'aggregateOptions', { writable: false, value: options });
  }
  let building = false;
  for (const name of BUILDERS) {
    const original = cursor[name];
    if (typeof original !== 'function') continue;
    replace(cursor, name, (value: unknown) => {
      const operator = `$${name}`;
      const given = name === 'addStage' ? value : { [operator]: value };
      const stage = ownCopy(rewriter.addition(given, scope));
      const before = building;
      building = true;
      try {
        original.call(cursor, name === 'addStage' ? stage : stage[operator]);
        // The driver has put it into an object of its own, which the cursor would show.
        const all = current();
        all[all.length - 1] = stage;
      } finally {
        building = before;
      }
      return cursor;
    });
  }
  // A public property. From outside it is a copy; the driver needs the real list only to add a stage. The real
  // stages are copies too, because the cursor of Mongoose shows the ones it has sent (cursor.agg).
  const isSymbol = !Object.hasOwn(cursor, 'pipeline'); // Mongoose 6 and 7: the list is behind a getter.
  const stages: object[] = [...cursor.pipeline];
  if (!isSymbol) cursor.pipeline = stages;
  const current = (): object[] =>
    isSymbol ? Reflect.get(Object.getPrototypeOf(cursor), 'pipeline', cursor) : stages;
  Object.defineProperty(cursor, 'pipeline', {
    configurable: false,
    enumerable: true,
    get: () => (building ? current() : Object.freeze([...current()])),
  });
  return guardClone(cursor, (copy) => guardAggregate(rewriter, scope, copy));
}
