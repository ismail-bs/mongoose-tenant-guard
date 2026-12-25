/**
 * What the guard adds to a protected model: its collection is registered, and
 * its documents know their tenant.
 *
 * Depends on bound.ts, indexes.ts and state.ts. Used by mongoose.ts and tenancy.ts.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { bindModel, bindResult, refuseForeign, tenantOf } from './bound';
import { TenantError, fail } from './errors';
import { limitUniqueIndexes } from './indexes';
import { MARK, type State, wrapMethod } from './state';
import { type TenantId, list, toTenantId } from './values';

/** Methods of a document that use the database. They return a promise or a query. */
const DOCUMENT_METHODS = [
  ...['save', 'validate', 'populate', 'deleteOne', 'updateOne', 'replaceOne'],
  ...['remove', 'update'], // Mongoose 6
];

const installed = new WeakSet<object>();

interface Refusal {
  /** The same for a model and its byTenant(). */
  readonly prototype: unknown;
  error?: TenantError | undefined;
}

/** The second form is the one of Bun. */
const SPOILED = /\(reading 'find'\)|\.writeErrors\.find\b/;

/** Why the guard refused the last bulkWrite() of a running bulkSave(). */
const saving = new AsyncLocalStorage<Refusal>();

/**
 * The function that attaches the tenancy of a schema to a Mongoose instance, or undefined if the schema does
 * not have the plugin. It is kept on a hook, because hooks stay when an application replaces all statics
 * (`schema.statics = { … }`), and Mongoose copies them with the schema, except in pick().
 */
export const pluginOf = (schema: any): ((base: any) => State) | undefined =>
  (schema?.s?.hooks?._pres?.get('find') ?? []).find((hook: any) => hook?.fn?.[MARK])?.fn[MARK];

/** Whether a model has the plugin. Child models (discriminators) inherit it. */
export const isGuarded = (model: any): boolean =>
  typeof model === 'function' &&
  (model.byTenant?.[MARK] === true || pluginOf(model.schema) !== undefined);

/** The static byTenant() of a model. */
export function createView(getState: () => State): (id: TenantId) => any {
  const view: any = function (this: any, id: TenantId) {
    const state = getState();
    return bindModel(state, this, toTenantId(id, state.idType, state.ObjectId));
  };
  view[MARK] = true;
  return view;
}

/** Puts byTenant() back, if the application has replaced all statics after adding the plugin. */
function restoreView(state: State, model: any): void {
  if (model.byTenant?.[MARK]) return;
  if (model.byTenant) {
    fail(
      'CONFIGURATION',
      `The model "${model.modelName}" has another static byTenant(). Give yours another name`,
    );
  }
  model.byTenant = createView(() => state);
}

/** The collection object that Mongoose keeps. `model.collection` can be another plugin's wrapper around it. */
function collectionOf(model: any): any {
  const { name } = model.collection;
  const collection = model.db.collections[name];
  if (!collection) fail('CONFIGURATION', `The collection "${name}" is not on its connection`);
  return collection;
}

function protect(state: State, model: any): void {
  const collection = collectionOf(model);
  if (state.isShared(collection.name, collection.conn)) {
    fail(
      'CONFIGURATION',
      `"${collection.name}" was declared with shared(), but the model "${model.modelName}" has tenancy.plugin`,
    );
  }
  state.protected.add(collection);
}

/** Puts the tenant into a new document, where hooks and validators can see it. The guard does not need it. */
export function fillTenant(state: State, document: any): void {
  const tenant = tenantOf(document)?.tenant ?? state.context?.tenant;
  if (tenant === undefined || document.$isSubdocument || !document.isNew) return;
  if (document.get(state.field) == null) document.set(state.field, tenant);
}

/** Documents from byTenant() work in their tenant; every document refuses to work in another one. */
function guardDocuments(state: State, model: any): void {
  const own = Object.keys(model.schema.methods ?? {});
  for (const name of new Set([...DOCUMENT_METHODS, '$clone', ...own])) {
    wrapMethod(
      model.prototype,
      name,
      (original) =>
        function (this: any, ...args: any[]) {
          try {
            refuseForeign(state, this);
          } catch (error) {
            const callback = args[args.length - 1];
            if (typeof callback === 'function' && DOCUMENT_METHODS.includes(name)) {
              process.nextTick(callback, error);
              return undefined;
            }
            if (DOCUMENT_METHODS.includes(name)) return Promise.reject(error);
            throw error;
          }
          const context = tenantOf(this);
          if (!context) return original.apply(this, args);
          const result = state.contexts.run(context, () => original.apply(this, args));
          return bindResult(state, result, context);
        },
    );
  }
}

/** document.overwrite() takes out every field that it does not get, so also the tenant, which nobody writes. */
function keepTenant(state: State, model: any): void {
  wrapMethod(
    model.prototype,
    'overwrite',
    (original) =>
      function (this: any, ...args: any[]) {
        const tenant = this.get(state.field);
        const result = original.apply(this, args);
        if (tenant != null && this.get(state.field) == null) this.set(state.field, tenant);
        return result;
      },
  );
}

/** Installs the guard on a model that has the plugin. Safe to call again. */
export function guardModel(state: State, model: any): void {
  if (typeof model !== 'function' || installed.has(model) || !isGuarded(model)) return;
  protect(state, model);
  installed.add(model);
  restoreView(state, model);
  limitUniqueIndexes(state, model.schema);
  guardDocuments(state, model);
  keepTenant(state, model);

  wrapMethod(
    model,
    'discriminator',
    (original) =>
      function (this: any, ...args: any[]) {
        const child = original.apply(this, args);
        guardModel(state, child);
        // Mongoose adds the methods of a child model again after creating it.
        guardDocuments(state, child);
        return child;
      },
  );
  wrapMethod(
    model,
    'watch',
    (original) =>
      function (this: any, ...args: any[]) {
        // Here, because in Mongoose 6 to 8 the stream turns an error of the collection into a TypeError.
        state.requireAll('watch()');
        return original.apply(this, args);
      },
  );
  wrapMethod(
    model,
    'bulkSave',
    (original) =>
      async function (this: any, documents: any, ...args: any[]) {
        for (const document of list(documents, 'bulkSave()')) refuseForeign(state, document);
        // Mongoose 6 to 8.0 read error.writeErrors.find of any error, and give a TypeError instead of ours.
        const refusal: Refusal = { prototype: this.prototype };
        try {
          return await saving.run(refusal, () => original.call(this, documents, ...args));
        } catch (error) {
          // Only that TypeError: a hook can have caught a refusal of its own before something else failed.
          const isSpoiled = error instanceof TypeError && SPOILED.test(error.message);
          throw (isSpoiled && refusal.error) || error;
        }
      },
  );
  wrapMethod(
    model,
    'bulkWrite',
    (original) =>
      function (this: any, operations: any, ...args: any[]) {
        const running = saving.getStore();
        const refusal = running?.prototype === this.prototype ? running : undefined; // Not one of a hook, for another model.
        if (refusal) refusal.error = undefined;
        const result = original.call(this, showTenant(state, operations), ...args);
        if (!refusal || typeof result?.then !== 'function') return result;
        return result.then(undefined, (error: unknown) => {
          if (error instanceof TenantError) refusal.error = error;
          throw error;
        });
      },
  );
  // Mongoose 8.10 and later.
  wrapMethod(
    model,
    'useConnection',
    (original) =>
      function (this: any, ...args: any[]) {
        const result = original.apply(this, args);
        protect(state, typeof result === 'function' ? result : this);
        return result;
      },
  );
}

/**
 * bulkWrite() has no hooks that could show the tenant to other plugins, as
 * tenancy.ts does for queries. Not for safety: anything unusual is passed on, and
 * refused by the guard.
 */
function showTenant(state: State, operations: any): any {
  const tenant = state.context?.tenant;
  if (tenant === undefined || !Array.isArray(operations)) return operations;
  const add = (part: any) =>
    part && typeof part === 'object' && !part.$__ && part[state.field] === undefined
      ? { ...part, [state.field]: tenant }
      : part;
  return operations.map((operation) => {
    const [name, ...more] = Object.keys(operation ?? {});
    const part = operation?.[name];
    if (more.length > 0 || !part || typeof part !== 'object') return operation;
    const shown = { ...part };
    for (const key of ['filter', 'document', 'replacement']) {
      if (part[key]) shown[key] = add(part[key]);
    }
    return { [name]: shown };
  });
}
