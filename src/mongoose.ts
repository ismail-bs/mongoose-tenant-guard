/**
 * Connects a tenancy with Mongoose: it sees every collection and model that is
 * created, and guards the functions of a connection.
 *
 * Depends on collection.ts, models.ts, state.ts and timeout.ts. Used by tenancy.ts.
 *
 * Mongoose has no public way to see new collections, so some of its functions are
 * wrapped, once per copy of Mongoose:
 * - Connection#collection() creates every collection object;
 * - Model.compile() and Model.__subclass() create every model. The second one opens a model again, on
 *   another collection or connection. The "init" event of a schema is not enough: a child model
 *   (discriminator), and a schema that was copied from a protected one, do not have the listener;
 * - Query#cursor() and Aggregate#cursor() start work that goes on later;
 * - Query#clone() copies the filter, in which the plugin has shown the tenant;
 * - Aggregate#exec() and #cursor() of a connection do not go through a collection object;
 * - Connection#startSession() gives sessions whose callbacks lose the tenant in Mongoose 6, and that can have
 *   the option timeoutMS, see timeout.ts;
 * - Connection#openUri() can move a connection to another database.
 * If a future version has them no more, attach() fails at start instead of guarding nothing.
 */
import { AsyncResource } from 'node:async_hooks';
import { keepContext } from './bound';
import { guardCollection } from './collection';
import { bindLast, guardAggregate, replace } from './cursor';
import { TenantError, fail } from './errors';
import { guardModel, pluginOf } from './models';
import type { PipelineScope } from './rewrite';
import { MARK, SHOWN, State, markMoving } from './state';
import { isAffected, refuseTimeoutIn, refuseTimeoutOf } from './timeout';
import { list, ownCopy } from './values';

/** Where a Mongoose instance keeps its tenancy, shared by all copies of this package. */
const TENANCY = Symbol.for('mongoose-tenant-guard.tenancy');
/** Raised when a change of State makes two copies of this package incompatible. */
const VERSION = 1;

interface Entry {
  version: number;
  state: State;
  onCollection(collection: any): void;
  onModel(model: any): void;
}

const entryOf = (base: any): Entry | undefined => base?.[TENANCY];

/** Every connection of a Mongoose instance, also those from useDb(). */
export function connectionsOf(base: any): any[] {
  const found = new Set<any>();
  const visit = (connection: any) => {
    if (!connection || found.has(connection)) return;
    found.add(connection);
    for (const other of connection.otherDbs ?? []) visit(other);
    for (const other of Object.values(connection.relatedDbs ?? {})) visit(other);
  };
  for (const connection of base.connections) visit(connection);
  return [...found];
}

type Method = (this: any, ...args: any[]) => any;

/** Wraps a method where it is defined, so that all instances use it. */
function patch(object: any, name: string, make: (original: Method) => Method, optional = false) {
  let owner = object;
  while (owner && !Object.hasOwn(owner, name)) owner = Object.getPrototypeOf(owner);
  if (typeof owner?.[name] !== 'function') {
    if (optional) return;
    fail('CONFIGURATION', `This version of Mongoose is not supported: it has no ${name}()`);
  }
  if (owner[name][MARK]) return;
  const wrapper: any = make(owner[name]);
  wrapper[MARK] = true;
  owner[name] = wrapper;
}

/**
 * An aggregation of a connection, not of a model: connection.aggregate(), or
 * new mongoose.Aggregate(null, connection), which does the same.
 *
 * @returns A copy with a pipeline that is checked and that nobody else has, or undefined if there is nothing
 * to check
 */
function checkedAggregate(
  aggregate: any,
): { aggregate: any; guard: (cursor: any) => void } | undefined {
  const own = aggregate._connection;
  const state = own && entryOf(own.base)?.state;
  if (state?.protected.sharesClient(own)) {
    refuseTimeoutOf(own);
    refuseTimeoutIn(own, 'connection.aggregate()', [aggregate.options]);
  }
  if (!state || state.context?.all || state.protected.size === 0) return undefined;
  if (state.protected.inAggregation(own)) state.requireAll('connection.aggregate()');
  // From here it reads nothing protected, but $out and $merge can write into another database.
  const scope: PipelineScope = {
    tenant: undefined,
    loose: true,
    kindOf: (name, database) => state.kindOf(name, own, database),
    touched: false,
    exact: false,
  };
  const copy = Object.assign(Object.create(Object.getPrototypeOf(aggregate)), aggregate);
  copy.options = state.rewriter.options(aggregate.options, scope);
  copy._pipeline = [...ownCopy(state.rewriter.ordinary(aggregate._pipeline, scope))];
  return { aggregate: copy, guard: (cursor) => guardAggregate(state.rewriter, scope, cursor) };
}

function patchMongoose(base: any): void {
  const { connection } = base;
  patch(
    connection,
    'collection',
    (original) =>
      function (...args) {
        const collection = original.apply(this, args);
        entryOf(this.base)?.onCollection(collection);
        return collection;
      },
  );
  for (const name of ['compile', '__subclass']) {
    patch(
      base.Model,
      name,
      (original) =>
        function (...args) {
          const model = original.apply(this, args);
          // A new mongoose.Mongoose() has no tenancy yet. The schema knows its own, also when it is a copy.
          pluginOf(model.schema)?.(model.base);
          entryOf(model.base)?.onModel(model);
          return model;
        },
    );
  }
  patch(
    base.Query.prototype,
    'clone',
    (original) =>
      function (...args) {
        const copy = original.apply(this, args);
        copy[SHOWN] = this[SHOWN];
        return copy;
      },
  );
  patch(
    base.Aggregate.prototype,
    'exec',
    (original) =>
      function (...args) {
        let checked;
        try {
          checked = checkedAggregate(this);
        } catch (error) {
          return Promise.reject(error);
        }
        return original.apply(checked?.aggregate ?? this, args);
      },
  );
  for (const Class of [base.Query, base.Aggregate]) {
    patch(
      Class.prototype,
      'cursor',
      (original) =>
        function (...args) {
          const checked = checkedAggregate(this);
          const cursor = original.apply(checked?.aggregate ?? this, args);
          // The cursor of the driver, to which stages can be added.
          if (checked && cursor?.cursor) checked.guard(cursor.cursor);
          // Aggregate keeps its model in _model and has a method model(); Query has the property model.
          const state = entryOf((this._model ?? this.model)?.base)?.state;
          const context = state?.context;
          if (!state || !context || !cursor || typeof cursor !== 'object') return cursor;
          return keepContext(state, cursor, context, ['next', 'eachAsync', 'close', '_read']);
        },
    );
  }
  patchConnection(connection);
}

/** The callbacks of a session keep the tenant of their caller. */
function guardSession(session: any): any {
  for (const name of ['commitTransaction', 'abortTransaction', 'endSession']) {
    const original = session?.[name];
    if (typeof original !== 'function') continue;
    replace(session, name, (...args: any[]) => original.apply(session, bindLast(args)));
  }
  return session;
}

/** The functions of a session take the option timeoutMS too, also at its end. Only for an affected driver. */
function guardTimeout(connection: any, session: any): any {
  for (const name of [
    ...['withTransaction', 'commitTransaction', 'abortTransaction', 'endSession'],
  ]) {
    const original = session?.[name];
    if (typeof original !== 'function') continue;
    replace(session, name, async (...args: any[]) => {
      refuseTimeoutIn(connection, `${name}() of a session`, args);
      return original.apply(session, args);
    });
  }
  return session;
}

/** Functions of a connection do not go through a collection object. */
function patchConnection(connection: any): void {
  /** An error unless inside runForAllTenants(), if a database has protected collections. */
  const refuse = (state: State | undefined, applies: (state: State) => boolean, what: string) => {
    if (state && !state.context?.all && applies(state)) state.requireAll(what);
  };
  for (const name of ['aggregate', 'watch']) {
    patch(
      connection,
      name,
      (original) =>
        function (...args) {
          const state = entryOf(this.base)?.state;
          const applies = ({ protected: own }: State) =>
            name === 'aggregate' ? own.inAggregation(this) : own.inDatabase(this);
          refuse(state, applies, `connection.${name}()`);
          if (state?.protected.sharesClient(this)) {
            refuseTimeoutOf(this);
            refuseTimeoutIn(this, `connection.${name}()`, args.slice(1));
          }
          return original.apply(this, args);
        },
      true, // Connection#aggregate() is new in Mongoose 8
    );
  }
  const asynchronous = (
    name: string,
    applies: (connection: any, state: State, args: any[]) => boolean,
  ) =>
    patch(
      connection,
      name,
      (original) =>
        function (...args) {
          try {
            const state = entryOf(this.base)?.state;
            if (name !== 'bulkWrite') state?.collations.forget();
            refuse(state, (own) => applies(this, own, args), `connection.${name}()`);
            if (state?.protected.sharesClient(this)) {
              if (name === 'bulkWrite') refuseTimeoutOf(this);
              refuseTimeoutIn(
                this,
                `connection.${name}()`,
                name === 'dropDatabase' ? args : args.slice(1),
              );
            }
          } catch (error) {
            if (!(error instanceof TenantError)) throw error;
            const callback = args[args.length - 1]; // Mongoose 6
            if (typeof callback !== 'function') return Promise.reject(error);
            process.nextTick(callback, error);
            return undefined;
          }
          return original.apply(this, bindLast(args));
        },
      name === 'bulkWrite', // new in Mongoose 8
    );
  patch(
    connection,
    'openUri',
    (original) =>
      function (...args) {
        markMoving(this, args[0], args[1]);
        return original.apply(this, args);
      },
  );
  patch(
    connection,
    'startSession',
    (original) =>
      function (...args) {
        // Later versions have no callbacks.
        if (!/^6\./.test(this.base?.version)) {
          const start = async () => {
            const session = await original.apply(this, args);
            // Now it is connected. Nothing was sent for the session yet.
            const isShared = entryOf(this.base)?.state.protected.sharesClient(this);
            if (!isShared || !isAffected(this.client)) return session;
            try {
              refuseTimeoutIn(this, 'startSession()', args);
            } catch (error) {
              await session.endSession();
              throw error;
            }
            return guardTimeout(this, session);
          };
          return start();
        }
        const callback = args[args.length - 1];
        if (typeof callback === 'function') {
          const done = (error: unknown, session: any) => callback(error, guardSession(session));
          return original.apply(this, bindLast([...args.slice(0, -1), done]));
        }
        return original.apply(this, args).then(guardSession);
      },
  );
  patchCreateCollection(connection);
  asynchronous('dropDatabase', (own, state) => state.protected.inDatabase(own));
  asynchronous('dropCollection', (own, state, [name, options]) =>
    [undefined, options?.dbName, options?.authdb].some(
      (database, i) =>
        (i === 0 || database) &&
        // Also new String('other'), which the driver takes.
        state.protected.has(name, own, database && String(database)),
    ),
  );
  asynchronous('bulkWrite', (own, state, [operations]) =>
    list(operations, 'bulkWrite()').some((operation) => {
      const { model } = operation ?? {};
      const found = typeof model === 'string' ? own.models[model] : model;
      return !found?.collection || state.protected.has(found.collection.name, found.db);
    }),
  );
}

/**
 * connection.createCollection() gives the collection of the driver, which has no
 * guard, also if the collection already exists. And it can make a view, which
 * would show protected documents under another name.
 */
function patchCreateCollection(connection: any): void {
  const isOpenView = (own: any, state: State, name: string, options: any): boolean => {
    if (!options?.viewOn || state.protected.has(name, own)) return false;
    const scope: PipelineScope = {
      tenant: undefined,
      loose: true,
      kindOf: (other, database) => state.kindOf(other, own, database),
      touched: state.protected.has(options.viewOn, own),
      exact: false,
    };
    try {
      state.rewriter.ordinary(options.pipeline, scope);
    } catch (error) {
      if (!scope.touched) throw error;
    }
    return scope.touched;
  };
  patch(
    connection,
    'createCollection',
    (original) =>
      function (...args) {
        const state = entryOf(this.base)?.state;
        if (!state) return original.apply(this, args);
        const [name, options] = args;
        const result = () => {
          state.collations.forget();
          return this.collection(name);
        };
        const last = args[args.length - 1]; // Mongoose 6
        const callback = typeof last === 'function' ? last : undefined;
        try {
          if (state.protected.sharesClient(this)) {
            refuseTimeoutIn(this, 'connection.createCollection()', [options]);
          }
          if (!state.context?.all && isOpenView(this, state, name, options)) {
            state.requireAll('A view on a protected collection');
          }
        } catch (error) {
          if (!callback) return Promise.reject(error);
          process.nextTick(callback, error);
          return undefined;
        }
        if (callback) {
          const done = AsyncResource.bind((error: unknown) =>
            error ? callback(error) : callback(null, result()),
          );
          return original.apply(this, [...args.slice(0, -1), done]);
        }
        return original.apply(this, args).then(result);
      },
  );
}

/**
 * Attaches a tenancy to a Mongoose instance. Returns the state to use: if the
 * same tenancy was already created, by a second copy of the package or by a
 * development server that loads a file again, both must see the same tenant.
 */
export function attach(state: State, base: any): State {
  if (!base) return state;
  const existing = entryOf(base);
  if (existing) {
    const { version, state: own } = existing;
    if (own === state) return state;
    if (version !== VERSION || own.field !== state.field || own.idType !== state.idType) {
      fail(
        'CONFIGURATION',
        'This Mongoose instance already has a tenancy with other options. Create one tenancy and import it where you need it',
      );
    }
    for (const name of state.sharedNames) own.sharedNames.add(name);
    return own;
  }
  patchMongoose(base);
  const entry: Entry = {
    version: VERSION,
    state,
    onCollection: (collection) => guardCollection(state, collection),
    onModel: (model) => guardModel(state, model),
  };
  Object.defineProperty(base, TENANCY, { value: entry });
  state.instances.add(base);
  for (const connection of connectionsOf(base)) {
    for (const collection of Object.values(connection.collections ?? {})) {
      guardCollection(state, collection);
    }
    // Made before this instance had a tenancy.
    for (const model of Object.values(connection.models ?? {})) guardModel(state, model);
  }
  return state;
}
