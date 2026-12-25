/**
 * byTenant(): a view of a model that is tied to one tenant, and the documents
 * that come from it.
 *
 * It exists for code that cannot be wrapped in runAsTenant(), and for users of
 * mongo-tenant, who write `Student.byTenant(id).find()` everywhere.
 *
 * Depends on state.ts. Used by models.ts, mongoose.ts and tenancy.ts.
 *
 * This is about the right tenant being set at the right time. The protection
 * itself is in collection.ts: whatever is forgotten here is an error there, or
 * runs in the tenant that is set around it.
 */
import { AsyncResource } from 'node:async_hooks';
import { fail } from './errors';
import type { Context, State } from './state';

const documents = new WeakMap<object, Context>();

const isDocument = (value: any): boolean =>
  value !== null &&
  typeof value === 'object' &&
  typeof value.$isNew === 'boolean' &&
  typeof value.save === 'function';

/** A Query or an Aggregate: runs only when it is awaited, so perhaps in another tenant. */
const isLazy = (value: any): boolean =>
  value !== null &&
  typeof value === 'object' &&
  typeof value.exec === 'function' &&
  typeof value.then === 'function';

const redefine = (object: any, name: string, value: unknown) =>
  Object.defineProperty(object, name, {
    configurable: true,
    writable: true,
    enumerable: false,
    value,
  });

/** The tenant a document is tied to, if it comes from byTenant(). */
export const tenantOf = (document: object): Context | undefined => documents.get(document);

/** Ties a document to a tenant. */
export function tie(value: any, context: Context): void {
  if (isDocument(value)) documents.set(value, context);
}

/**
 * Makes the methods of a cursor run in the tenant it was opened for: it loads
 * and populates step by step, wherever it is read. Callbacks of the user keep
 * the tenant around the call.
 */
export function keepContext(state: State, object: any, context: Context, names: string[]): any {
  for (const name of names) {
    const original = object[name];
    if (typeof original !== 'function') continue;
    redefine(object, name, function (this: unknown, ...args: any[]) {
      const own = args.map((arg) => (typeof arg === 'function' ? AsyncResource.bind(arg) : arg));
      return state.contexts.run(context, () => original.apply(this, own));
    });
  }
  return object;
}

/** Ties a result of a model function to a tenant: a query, a promise, a document or a generator. */
export function bindResult(state: State, result: any, context: Context): any {
  if (isLazy(result)) {
    for (const name of ['exec', 'cursor', 'explain', 'clone', 'toConstructor']) {
      const original = result[name];
      if (typeof original !== 'function') continue;
      redefine(result, name, (...args: any[]) => {
        const value = state.contexts.run(context, () => original.apply(result, args));
        if (name === 'clone') return bindResult(state, value, context);
        if (name !== 'toConstructor') return value;
        const create = (Class: any, given: any[]) =>
          bindResult(state, new Class(...given), context);
        return new Proxy(value, {
          construct: create,
          apply: (Class, _this, given) => create(Class, given),
        });
      });
    }
    return result;
  }
  if (result instanceof Promise) {
    return result.then((value) => {
      for (const item of Array.isArray(value) ? value : [value]) tie(item, context);
      return value;
    });
  }
  if (isDocument(result)) tie(result, context);
  else if (
    result !== null &&
    typeof result === 'object' &&
    typeof result.next === 'function' &&
    typeof result[Symbol.asyncIterator] === 'function' &&
    typeof result.eachAsync !== 'function' // a Mongoose cursor: already done in mongoose.ts
  ) {
    keepContext(state, result, context, ['next', 'return', 'throw']);
  }
  return result;
}

/** The view of a model. Everything it is not asked for by name comes from the model itself. */
export function bindModel(state: State, model: any, tenant: any): any {
  const context: Context = { tenant, bound: true };
  const inTenant = (call: () => any) => state.contexts.run(context, call);
  const bindCollection = (collection: any) =>
    new Proxy(collection, {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (typeof value !== 'function') return value;
        return (...args: any[]) => inTenant(() => value.apply(target, args));
      },
    });
  const view: any = new Proxy(model, {
    construct(Model, args) {
      const document = inTenant(() => new Model(...args));
      document.set(state.field, tenant);
      tie(document, context);
      return document;
    },
    get(Model, name) {
      switch (name) {
        case 'getTenantId':
          return () => tenant;
        case 'hasTenantContext':
          return true;
        case 'byTenant':
          return (id: unknown) => Model.byTenant(id);
        case 'model':
          return (other: string) => {
            const found = Model.db.model(other);
            return typeof found.byTenant === 'function' ? found.byTenant(tenant) : found;
          };
        case 'discriminators':
          return (
            Model.discriminators &&
            Object.fromEntries(
              Object.entries(Model.discriminators).map(([key, child]) => [
                key,
                bindModel(state, child, tenant),
              ]),
            )
          );
        case 'collection':
        case '$__collection':
          return bindCollection(Model[name]);
      }
      const value = Reflect.get(Model, name, Model);
      const isPlain =
        typeof value !== 'function' ||
        typeof name !== 'string' ||
        ['prototype', 'constructor', 'Query', 'base', 'db'].includes(name);
      if (isPlain) return value;
      // Statics of the user call this.find(); functions of Mongoose need the real model.
      const isOwn = Object.hasOwn(Model.schema.statics ?? {}, name);
      return (...args: any[]) =>
        bindResult(
          state,
          inTenant(() => value.apply(isOwn ? view : Model, args)),
          context,
        );
    },
  });
  return view;
}

/** Whether a document belongs to another tenant than the one that is set. */
export function isForeign(state: State, document: any): boolean {
  const { context } = state;
  if (!context || context.all) return false;
  const own = documents.get(document);
  if (own) return String(own.tenant) !== String(context.tenant);
  if (document.$isNew) return false;
  // populate() puts a document in the place of the id.
  const stored = document.populated(state.field) ?? document[state.field];
  return stored !== undefined && stored !== null && String(stored) !== String(context.tenant);
}

/** Fails if a document belongs to another tenant than the one that is set. */
export function refuseForeign(state: State, document: any): void {
  if (isForeign(state, document)) {
    fail('OTHER_TENANT', 'This document belongs to another tenant than the one that is set');
  }
}
