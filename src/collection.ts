/**
 * The guard: wraps the methods of a Mongoose collection object, the last place
 * that every operation passes before the MongoDB driver.
 *
 * Mongoose keeps one collection object per connection and name, and every
 * model, discriminator and plugin on it goes through that object. Each call
 * decides anew whether the collection is protected, so a model without the
 * plugin, a second connection or useDb() cannot go around the guard.
 *
 * Depends on cursor.ts, rewrite.ts, state.ts and timeout.ts. Used by mongoose.ts.
 *
 * Why not hooks: a hook is written for one operation, and one that is forgotten is
 * a silent hole. Hooks also do not see Model.collection.
 */
import { AsyncResource } from 'node:async_hooks';
import {
  bindLast,
  bindCallbacks,
  failedCursor,
  guardAggregate,
  guardCount,
  guardFind,
  replace,
} from './cursor';
import { TenantError, fail } from './errors';
import type { PipelineScope, Rewriter } from './rewrite';
import type { State } from './state';
import { refuseTimeoutIn, refuseTimeoutOf } from './timeout';
import { flat, isStoredId, ownCopy } from './values';

/** Mongoose's own functions. */
const PASS = new Set([
  ...['constructor', 'Promise', 'on', 'once', 'emit', 'removeListener'],
  ...['$format', '$print', '$printToStream', '$debug', 'getLogger'],
  ...['onOpen', 'onClose', 'addQueue', 'removeQueue', 'doQueue', '_getCollection'],
  ...['_shouldBufferCommands', '_getBufferTimeoutMS'],
]);

/** Housekeeping: no documents, so no tenant. */
const HOUSEKEEPING = new Set([
  ...['createIndex', 'createIndexes', 'ensureIndex', 'dropIndex', 'dropIndexes'],
  ...['indexes', 'listIndexes', 'getIndexes', 'indexExists', 'indexInformation'],
  // Atlas search indexes. Searching with one is refused ($search is not a known stage).
  ...['createSearchIndex', 'createSearchIndexes', 'updateSearchIndex', 'dropSearchIndex'],
  ...['listSearchIndexes', 'isCapped', 'options'],
]);

/** Housekeeping with something else than options as the first argument: data, or a name. */
const NAMED = /^(create|ensure|update|drop(Search)?Index$)/;

const BUILDERS = new Set(['initializeOrderedBulkOp', 'initializeUnorderedBulkOp']);

/** These return a cursor or a builder, so an error is thrown, not a rejected promise. For aggregate() see failedCursor(). */
const DIRECT = new Set(['find', 'watch', ...BUILDERS]);

/** Where the options of a method are, if not second. */
const OPTIONS_AT: Record<string, number> = {
  ...{ drop: 0, estimatedDocumentCount: 0, stats: 0 },
  ...{ initializeOrderedBulkOp: 0, initializeUnorderedBulkOp: 0 },
  ...{ updateOne: 2, updateMany: 2, update: 2, replaceOne: 2, distinct: 2, mapReduce: 2 },
  ...{ findOneAndUpdate: 2, findOneAndReplace: 2 },
};

/** These give a cursor. */
const CURSORS = new Set(['find', 'aggregate']);

const wrapped = new WeakSet<object>();

/**
 * Inside runForAllTenants() nothing is limited, but a new document needs its
 * tenant: without one, no tenant would ever see it again. Returns the arguments to send.
 */
function requireTenantOfNewDocuments(state: State, method: string, args: any[]): any[] {
  const refuse = () =>
    fail(
      'NO_TENANT',
      `A new document needs "${state.field}" inside runForAllTenants(). Set it, or use runAsTenant()`,
    );
  const isId = (value: unknown) => isStoredId(value, state.idType);
  const check = (given: any) => {
    const document = typeof given?.toBSON === 'function' ? given.toBSON() : given;
    if (!isId(flat(document, 'The document')[state.field])) refuse();
  };
  const upsert = (filter: unknown, update: unknown) =>
    state.rewriter.upsertWithTenant(filter, update, isId) ?? refuse();

  const [first, second, options] = args;
  switch (method) {
    case 'insertOne':
      check(first);
      break;
    case 'insertMany':
      if (Array.isArray(first)) first.forEach(check);
      break;
    case 'replaceOne':
    case 'findOneAndReplace':
      check(second);
      break;
    case 'updateOne':
    case 'updateMany':
    case 'findOneAndUpdate':
    case 'update':
      if (options?.upsert) return [first, upsert(first, second), ...args.slice(2)];
      break;
    case 'bulkWrite':
      if (!Array.isArray(first)) break;
      return [
        first.map((entry) => {
          if (entry?.insertOne) check(entry.insertOne.document ?? entry.insertOne);
          if (entry?.replaceOne) check(entry.replaceOne.replacement);
          for (const name of ['updateOne', 'updateMany']) {
            const part = entry?.[name];
            if (!part?.upsert) continue;
            return { [name]: { ...part, update: upsert(part.filter, part.update) } };
          }
          return entry;
        }),
        ...args.slice(1),
      ];
  }
  return args;
}

/** `out` of mapReduce(): a name, `{ inline: 1 }`, or for example `{ merge: name, db }`. */
function checkMapReduce(rewriter: Rewriter, out: any, scope: PipelineScope): void {
  if (out === null || typeof out !== 'object') {
    if (out !== undefined && out !== 'inline') rewriter.target('mapReduce()', out, scope);
    return;
  }
  for (const action of ['replace', 'merge', 'reduce']) {
    if (action in out) rewriter.target('mapReduce()', { coll: out[action], db: out.db }, scope);
  }
}

/** The names of all methods of an object, its own and inherited ones. */
function methodNames(object: object): Set<string> {
  const names = new Set<string>();
  for (let o = object; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const name of Object.getOwnPropertyNames(o)) {
      // Not o[name]: getters of a collection may need an open connection.
      if (typeof Object.getOwnPropertyDescriptor(o, name)?.value === 'function') names.add(name);
    }
  }
  return names;
}

/** Methods that change one document, or insert it with the option "upsert". */
const SINGLE_UPSERTS = new Set([
  ...['updateOne', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace'],
]);
const REPEATS = 5;

/** A checked call. */
interface Ready {
  /** The method to call, if not the one that was called. */
  readonly method?: string;
  readonly args: any[];
  readonly guard: (result: any) => any;
  /** To be called when it is done, or has failed. */
  after?: () => void;
  /** An upsert that MongoDB does not repeat itself. */
  repeats?: boolean;
}

/** The driver writes a new `_id` into the document it gets, which is our copy. People rely on it. */
function returnIds(given: any, sent: any): void {
  const documents = Array.isArray(given) ? given : [given];
  const copies = Array.isArray(sent) ? sent : [sent];
  documents.forEach((document, i) => {
    if (
      document &&
      document._id == null &&
      copies[i]?._id != null &&
      Object.isExtensible(document)
    ) {
      document._id = copies[i]._id;
    }
  });
}

/** The documents that a bulkWrite() inserts; nothing for its other operations. */
const insertedBy = (operations: any): any[] =>
  Array.isArray(operations)
    ? operations.map((entry) => entry?.insertOne?.document ?? entry?.insertOne)
    : [];

/** A filter of a visitor can be nested so deeply that checking it needs more stack than there is. */
const isTooDeep = (error: unknown): boolean =>
  error instanceof RangeError && /call stack/i.test(error.message);

/**
 * Two upserts of the same new key at the same time: both find nothing, both
 * insert, and the second one gets a duplicate error. MongoDB then repeats it, but
 * only if the filter has nothing but equalities. With a collation it also has a
 * regular expression, so we do the same here. In a transaction the error has ended
 * the transaction.
 */
async function repeatUpsert(call: () => any, options: any): Promise<any> {
  for (let left = REPEATS; ; left--) {
    try {
      return await call();
    } catch (error: any) {
      if (error?.code !== 11000 || left === 0 || options?.session?.inTransaction?.()) throw error;
    }
  }
}

/** Wraps a collection object once. Returns it. */
export function guardCollection(state: State, collection: any): any {
  if (!collection || wrapped.has(collection)) return collection;
  wrapped.add(collection);

  const originals: Record<string, (...args: any[]) => any> = {};
  // Calls that passed the check, with the arguments Mongoose keeps until it is connected.
  const checked = new WeakSet<object>();
  let passing = false;

  const define = (name: string, value: unknown) => replace(collection, name, value);
  const unchanged = (result: any) => result;

  /**
   * Refuses the option timeoutMS where it is dangerous. An ordinary collection matters too, if it shares the
   * connections of the driver with a protected one: it can leave an answer for it, or get one.
   */
  const refuseTimeout = (
    method: string,
    args: any[],
    isProtected = state.protected.has(collection.name, collection.conn),
  ) => {
    const { name, conn } = collection;
    if (!isProtected && !state.protected.sharesClient(conn)) return;
    refuseTimeoutOf(conn);
    refuseTimeoutIn(conn, `${method}() on "${name}"`, args.slice(OPTIONS_AT[method] ?? 1));
  };

  /** The arguments to send, and what to do with the result; or an error. */
  const prepare = (method: string, args: any[]): Ready => {
    const { context } = state;
    const { name, conn } = collection;
    const isProtected = state.protected.has(name, conn);
    refuseTimeout(method, args, isProtected);
    if (context?.all) {
      const own = isProtected ? requireTenantOfNewDocuments(state, method, args) : args;
      return { args: own, guard: unchanged };
    }
    const scope: PipelineScope = {
      tenant: context?.tenant,
      loose: !isProtected,
      kindOf: (other, database) => state.kindOf(other, conn, database),
      touched: false,
      exact: state.idType !== 'string' || state.collations.isExact(conn, name),
    };
    const { rewriter } = state;
    const guardStages = (cursor: any) => guardAggregate(rewriter, scope, cursor);
    if (!isProtected) {
      // An ordinary collection. What matters is where it can read or write a protected one.
      if (state.protected.size === 0) return { args, guard: unchanged };
      const [first, second, ...rest] = args;
      // The driver runs some commands, such as distinct and findAndModify, in the database of this option.
      // Not in what comes before the options: a document can have a field with this name.
      const options = args.slice(OPTIONS_AT[method] ?? 1);
      for (const database of options.flatMap((own) => [own?.dbName, own?.authdb])) {
        // Also new String('other'), which the driver takes.
        if (database != null && state.protected.has(name, conn, String(database))) {
          fail(
            'NOT_ALLOWED',
            `${method}() reaches a protected collection with the option "dbName"`,
          );
        }
      }
      switch (method) {
        case 'find':
          return { args, guard: (cursor) => guardCount(cursor) };
        case 'aggregate': {
          const given = rewriter.options(second, scope); // First: it can have a collation.
          const pipeline = rewriter.ordinary(first, scope);
          const options = scope.touched ? rewriter.compareExactly(given, scope) : given;
          return { args: [[...ownCopy(pipeline)], options, ...rest], guard: guardStages };
        }
        case 'countDocuments': // An aggregation, with the same options.
          return { args: [first, rewriter.options(second, scope), ...rest], guard: unchanged };
        case 'rename':
          rewriter.target('rename()', first, scope);
          break;
        case 'mapReduce': // Mongoose 6
          checkMapReduce(rewriter, args[2]?.out, scope);
          break;
      }
      return { args, guard: unchanged };
    }
    if (!context) {
      fail(
        'NO_TENANT',
        `${method}() on "${name}" without a tenant. Call it inside runAsTenant(id, …)`,
      );
    }
    if (method === 'estimatedDocumentCount') {
      // MongoDB estimates only for all tenants together. So this one counts, and what
      // calls it goes on working, such as mongoose-paginate-v2 without a filter.
      const [options, ...more] = args;
      const own = { ...options };
      // An estimate does not look at these, and Mongoose passes them on from a query.
      for (const name of ['limit', 'skip', 'hint', 'explain']) delete own[name];
      return { ...prepare('countDocuments', [{}, own, ...more]), method: 'countDocuments' };
    }
    const rewrite = rewriter.operations.get(method);
    if (!rewrite) {
      fail(
        'NOT_ALLOWED',
        `${method}() on "${name}" cannot be limited to one tenant. If you want the data of every tenant, use runForAllTenants()`,
      );
    }
    const guard = method === 'aggregate' ? guardStages : method === 'find' ? guardFind : unchanged;
    const own = rewrite(args, context.tenant, scope);
    // A cursor shows these to everybody. Copied here, where an error is still one of the caller.
    if (method === 'find') own[0] = ownCopy(own[0]);
    if (method === 'aggregate') own[0] = [...ownCopy(own[0])];
    const ready: Ready = { args: own, guard };
    if (method === 'insertOne' || method === 'insertMany') {
      // A copy of the list: the caller may fill it again before the answer is there.
      const given = Array.isArray(args[0]) ? [...args[0]] : args[0];
      ready.after = () => returnIds(given, ready.args[0]);
    } else if (method === 'bulkWrite') {
      const given = insertedBy(args[0]);
      ready.after = () => returnIds(given, insertedBy(ready.args[0]));
    }
    // updateMany() is not here: it can have changed some documents before the error.
    ready.repeats = !scope.exact && SINGLE_UPSERTS.has(method) && args[2]?.upsert;
    return ready;
  };

  for (const method of methodNames(collection)) {
    if (PASS.has(method)) continue;
    const original = (originals[method] = collection[method]);
    if (HOUSEKEEPING.has(method)) {
      // Only for the callbacks of Mongoose 6, see bindCallbacks().
      define(method, (...args: any[]) => {
        try {
          // Not refuseTimeoutOf(): Mongoose makes indexes in the background, where nobody gets the error.
          const { conn, name } = collection;
          const options = NAMED.test(method) ? args.slice(1) : args;
          if (state.protected.sharesClient(conn)) {
            refuseTimeoutIn(conn, `${method}() on "${name}"`, options);
          }
        } catch (error) {
          if (method.startsWith('list')) throw error; // These give a cursor.
          return Promise.reject(error);
        }
        return bindCallbacks(original.apply(collection, bindLast(args)));
      });
      continue;
    }
    define(method, function (...args: any[]) {
      // Mongoose 6 passes a callback. It must run in the tenant of the caller, not of whoever opens the connection.
      const last = args[args.length - 1];
      const callback = typeof last === 'function' ? AsyncResource.bind(args.pop()) : undefined;
      let isReady = false;
      try {
        const ready = prepare(method, args);
        const send = ready.method ? originals[ready.method]! : original;
        isReady = true;
        if (method === 'drop' || method === 'rename') {
          ready.after = () => state.collations.forget();
          ready.after();
        }
        const before = passing;
        passing = true;
        try {
          const finish = (result: any) => {
            if (CURSORS.has(method)) return bindCallbacks(ready.guard(result));
            // The builder of initializeOrderedBulkOp(). Later versions give a promise.
            const execute = BUILDERS.has(method) ? result?.execute : undefined;
            if (typeof execute === 'function') {
              const run = (...own: any[]) => {
                try {
                  refuseTimeout('execute', [undefined, ...own]);
                } catch (error) {
                  return Promise.reject(error);
                }
                return execute.apply(result, bindLast(own));
              };
              replace(result, 'execute', run);
            }
            return result;
          };
          if (ready.repeats) {
            const result = repeatUpsert(
              () => send.apply(collection, [...ready.args]),
              ready.args[2],
            );
            if (!callback) return result;
            result.then(
              (value) => process.nextTick(callback, null, value),
              (error) => process.nextTick(callback, error),
            );
            return undefined;
          }
          // Mongoose 6 also takes the cursor of find() from a callback.
          const done =
            callback &&
            ((error: any, result: any) => {
              ready.after?.();
              callback(error, finish(result));
            });
          const all = done ? [...ready.args, done] : ready.args;
          const result = send.apply(collection, all);
          if (ready.after && typeof result?.finally === 'function') {
            return result.finally(ready.after);
          }
          // Before connecting, Mongoose 6 and 7.0 give a promise of the cursor.
          const isLater = CURSORS.has(method) && typeof result?.then === 'function';
          return isLater ? result.then(finish) : finish(result);
        } finally {
          passing = before;
        }
      } catch (caught: any) {
        // What the driver throws itself stays as it is.
        if (isReady && !(caught instanceof TenantError)) throw caught;
        const error = isTooDeep(caught)
          ? new TenantError('INVALID_INPUT', `The input of ${method}() is nested too deeply`)
          : caught;
        // insertMany() of Mongoose 6 and 7.0 reads error.writeErrors.length of any error.
        if (method === 'insertMany') Object.assign(error, { writeErrors: [] });
        if (callback) {
          process.nextTick(callback, error);
          return undefined;
        }
        if (method === 'aggregate') return failedCursor(error);
        if (DIRECT.has(method)) throw error;
        return Promise.reject(error);
      }
    });
  }

  /**
   * Until the connection is open, Mongoose keeps calls in a list and runs them
   * later: by name in Mongoose 6 to 8, which would check them again without a
   * tenant, and as functions in others. Both must run as they were checked, in
   * the tenant of their caller.
   */
  const given = new WeakMap<object, unknown>();
  const bind = ([call, args]: [any, any]): [any, any] => {
    const isChecked = typeof call === 'string' && args && checked.has(args) && originals[call];
    let target = isChecked ? originals[call] : call;
    if (typeof target !== 'function') return [call, args];
    if (isChecked) {
      // Now there is a client, and it can have timeoutMS. Mongoose 9.11 comes through the guard again instead.
      target = function (this: any, ...own: any[]) {
        const done = own[own.length - 1];
        try {
          refuseTimeout(call, typeof done === 'function' ? own.slice(0, -1) : own);
        } catch (error) {
          if (typeof done !== 'function') throw error;
          return done(error);
        }
        return originals[call]!.apply(this, own);
      };
    }
    const bound = AsyncResource.bind(target as (...args: any[]) => any);
    given.set(bound, call);
    return [bound, args];
  };
  // Cursors of Mongoose 7 to 9 push into the list themselves, and Mongoose replaces the list after using it.
  const guardQueue = (queue: any) => {
    if (Array.isArray(queue)) {
      const push = (...calls: any[]) => Array.prototype.push.apply(queue, calls.map(bind));
      replace(queue, 'push', push);
    }
    return queue;
  };
  let queue = guardQueue(collection.queue);
  Object.defineProperty(collection, 'queue', {
    configurable: true,
    enumerable: true,
    get: () => queue,
    set: (value) => {
      queue = guardQueue(value);
    },
  });
  define('addQueue', function (call: any, args: any) {
    if (passing && args) checked.add(args);
    queue.push([call, args]);
    return collection;
  });
  // For the timeout of a waiting call, which looks for the call as it gave it.
  define('removeQueue', function (call: any, args: any) {
    const index = queue.findIndex(
      ([own, ownArgs]: [any, any]) =>
        ownArgs === args &&
        (own === call || (typeof own === 'function' && given.get(own) === call)),
    );
    if (index === -1) return false;
    queue.splice(index, 1);
    return true;
  });
  if (collection.emitter) {
    // Aggregation cursors of Mongoose 6 and 7 wait for the event "queue".
    const once = collection.emitter.once;
    collection.emitter.once = function (event: string, listener: (...args: any[]) => void) {
      return once.call(this, event, AsyncResource.bind(listener));
    };
  }
  return collection;
}
