/**
 * createTenancy(): the public object, and the schema plugin.
 *
 * Depends on every other module. Used by index.ts.
 */
import { tie } from './bound';
import { fail } from './errors';
import { compareIndexes, type IndexProblem } from './indexes';
import { createView, fillTenant, guardModel, isGuarded, pluginOf } from './models';
import { attach, connectionsOf } from './mongoose';
import { type Context, MARK, SHOWN, State } from './state';
import { refuseTimeoutOf } from './timeout';
import { type TenantId, type TenantIdType, isSameId, toTenantId } from './values';

/**
 * Options of {@link createTenancy}.
 *
 * @since 1.0.0
 */
export interface TenancyOptions {
  /** The field that holds the tenant id. Default: `tenantId`. */
  field?: string;
  /**
   * How the id is stored: `string` (default), `number` or `objectId`. With `string`, a number or an ObjectId
   * is stored as its text.
   */
  idType?: TenantIdType;
}

/**
 * Anything with a collection: a Mongoose model.
 *
 * @since 1.0.0
 */
export interface ModelLike {
  /** The name of the model. */
  modelName: string;
  /** The collection of the model. */
  collection: {
    /** The name of the collection. */
    name: string;
  };
}

/**
 * Keeps the data of each tenant apart. Made by {@link createTenancy}.
 *
 * @since 1.0.0
 */
export interface Tenancy {
  /**
   * The schema plugin: adds the tenant field and protects the model.
   *
   * @param schema - The schema of a model whose documents belong to one tenant
   * @returns Nothing
   * @throws TenantError with the code `CONFIGURATION` if the schema cannot be protected
   * @example
   * ```ts
   * studentSchema.plugin(tenancy.plugin);
   * ```
   */
  plugin: (schema: any) => void;
  /**
   * Runs a function for one tenant. Everything inside it, also after an `await`, sees only this tenant.
   *
   * @param id - The tenant, from the login of the user. Never take it from something the user can change,
   * such as a header or a URL, without checking that the user belongs to it
   * @param run - The work to do. What it returns is awaited inside, so a query can be returned as it is
   * @returns What the function returns
   * @throws TenantError with the code `INVALID_TENANT_ID`, directly and not as a rejected promise
   * @example
   * ```ts
   * const students = await tenancy.runAsTenant('school-a', () => Student.find({}));
   * ```
   */
  runAsTenant<T>(id: TenantId, run: () => T): Promise<Awaited<T>>;
  /**
   * Runs a function without the limit to one tenant, for reports, migrations and support tools.
   *
   * New documents must have their tenant set, because without it no tenant could see them.
   *
   * @param reason - Why; for the person who reads the code. An empty one is an error
   * @param run - The work to do
   * @returns What the function returns
   * @throws TenantError with the code `CONFIGURATION` if there is no reason
   * @example
   * ```ts
   * const total = await tenancy.runForAllTenants('monthly report', () => Student.countDocuments({}));
   * ```
   */
  runForAllTenants<T>(reason: string, run: () => T): Promise<Awaited<T>>;
  /**
   * A view of a model that is tied to one tenant and works outside `runAsTenant()`. So do the documents that
   * come from it. The same as `Student.byTenant(id)`, with types.
   *
   * @param model - A model with the plugin
   * @param id - The tenant
   * @returns The view; use it like the model
   * @throws TenantError with the code `INVALID_TENANT_ID` or `CONFIGURATION`
   * @example
   * ```ts
   * const students = await tenancy.byTenant(Student, 'school-a').find({});
   * ```
   */
  byTenant<M>(model: M, id: TenantId): M;
  /**
   * The tenant that is set, as it is stored; undefined outside `runAsTenant()` and in `runForAllTenants()`.
   *
   * @returns The tenant id
   * @example
   * ```ts
   * logger.info({ school: tenancy.currentTenant() }, 'report created');
   * ```
   */
  currentTenant(): TenantId | undefined;
  /**
   * Declares collections that are the same for every tenant, such as countries. Pipelines of protected models
   * may then join them.
   *
   * @param models - Models, or names of collections
   * @returns Nothing
   * @throws TenantError with the code `CONFIGURATION` if a collection belongs to a protected model
   * @example
   * ```ts
   * tenancy.shared(Country, Plan);
   * ```
   */
  shared(...models: (ModelLike | string)[]): void;
  /**
   * Checks that every model is either protected or declared with `shared()`. Call it once at start, after all
   * models are loaded: a forgotten plugin is then an error, not a leak. After connecting, it also finds the
   * option `timeoutMS` on a MongoDB driver where it can mix up answers.
   *
   * @returns Nothing
   * @throws TenantError with the code `CONFIGURATION` that names the models, or `timeoutMS`
   * @example
   * ```ts
   * await mongoose.connect(uri);
   * tenancy.check();
   * ```
   */
  check(): void;
  /**
   * Compares the unique indexes of protected models with the database, for example after adding this package
   * to an application that already has data. Changes nothing.
   *
   * @returns Old indexes that are still unique over all tenants, and new ones that do not exist yet
   * @example
   * ```ts
   * for (const problem of await tenancy.checkIndexes()) console.log(problem);
   * ```
   */
  checkIndexes(): Promise<IndexProblem[]>;
}

const ID_TYPES: Record<TenantIdType, string> = {
  string: 'String',
  number: 'Number',
  objectId: 'ObjectId',
};

/** Queries whose filter shows the tenant to other plugins. */
const QUERIES = [
  ...['find', 'findOne', 'countDocuments', 'distinct', 'deleteOne', 'deleteMany'],
  ...['updateOne', 'updateMany', 'replaceOne'],
  ...['findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete'],
];

/** Older names of these, in Mongoose 6 and 7. */
const OLD_QUERIES = ['count', 'findOneAndRemove', 'remove', 'update'];

/**
 * `immutable` is also a setter, which keeps the old value and makes no other one. Mongoose 6 to 9 add
 * it twice, as two functions with the same code, and remember only the second.
 */
const changesValue = ({ setters, getters, $immutableSetter }: any): boolean =>
  setters?.some((setter: unknown) => String(setter) !== String($immutableSetter)) ||
  getters?.length > 0;

/**
 * A second net under mongoose.ts, which registers every model when it is made. A schema that was copied into
 * another installed copy of Mongoose keeps these hooks, but nobody sees the model: an error, not a hole.
 */
function requireGuard(state: State, model: any): void {
  if (!model?.collection || state.protected.has(model.collection.name, model.db)) return;
  fail(
    'CONFIGURATION',
    `The model "${model.modelName}" is not protected, because it comes from another copy of Mongoose (see "npm ls mongoose"). Add tenancy.plugin to a schema of that copy`,
  );
}

/** Adds the field and the hooks to a schema. */
function protectSchema(getState: () => State, setState: (base: any) => State, schema: any): void {
  if (typeof schema?.path !== 'function' || typeof schema.pre !== 'function') {
    fail('CONFIGURATION', 'tenancy.plugin needs a Mongoose schema: schema.plugin(tenancy.plugin)');
  }
  if (pluginOf(schema)) return; // Twice, or copied from a protected schema.
  if (schema.statics.byTenant) {
    fail('CONFIGURATION', 'The schema already has a static byTenant(). Remove the other plugin');
  }
  const { field, idType } = getState();
  const type = ID_TYPES[idType];
  if (schema.pathType(field) === 'adhocOrUndefined') {
    schema.add({ [field]: { type, index: true } });
  } else if (String(schema.path(field)?.instance).toLowerCase() !== type.toLowerCase()) {
    fail('CONFIGURATION', `"${field}" of the schema must have the type ${type}, or be left out`);
  } else if (changesValue(schema.path(field))) {
    // lowercase, trim, set or get: the document would hold another id than the guard looks for.
    fail('CONFIGURATION', `"${field}" of the schema cannot have lowercase, trim, set or get`);
  }

  schema.static('byTenant', createView(getState));
  // For a model that is compiled by another copy of Mongoose than the one that made the schema.
  schema.on('init', (model: any) => guardModel(setState(model.base), model));

  schema.post('init', function (this: any) {
    const { context } = getState();
    if (context?.bound) tie(this, context);
  });
  // The next two are not for safety: the guard does not need them. They show the tenant to other plugins
  // before the operation, for example to choose an encryption key, and to validators.
  for (const hook of ['validate', 'save']) {
    // Also "save", because validation can be switched off.
    schema.pre(hook, function (this: any) {
      if (!this.$isSubdocument) requireGuard(getState(), this.constructor);
      fillTenant(getState(), this);
    });
  }
  schema.pre('aggregate', function (this: any) {
    requireGuard(getState(), this._model);
  });
  const ofQuery = { query: true, document: false };
  const mark: any = function (this: any) {
    const state = getState();
    requireGuard(state, this.model);
    const tenant = state.context?.tenant;
    const filter = this.getFilter();
    const before = state.context && this[SHOWN];
    if (before !== undefined && isSameId(filter[field], before) && !isSameId(before, tenant)) {
      // A clone. Its filter still has the tenant of the first run, so it would silently find nothing. It does
      // so in Mongoose 6.6.0, which runs no hooks of a clone: safe, because the guard adds its own condition.
      fail(
        'OTHER_TENANT',
        'This query has already run for one tenant. Create a new query instead of using clone()',
      );
    }
  };
  mark[MARK] = setState;
  schema.pre([...QUERIES, ...OLD_QUERIES], ofQuery, mark);
  if (!pluginOf(schema)) {
    fail(
      'CONFIGURATION',
      'This version of Mongoose is not supported: the hooks of a schema changed',
    );
  }
  schema.pre(QUERIES, ofQuery, function (this: any) {
    const state = getState();
    const tenant = state.context?.tenant;
    const filter = this.getFilter();
    if (tenant === undefined || filter[field] !== undefined) return;
    // Two equalities on one field are an error in an upsert.
    if (state.rewriter.equalities(filter).length > 0) return;
    this.where({ [field]: tenant });
    this[SHOWN] = tenant;
  });
}

/**
 * Creates the tenancy of an application. Call it once, in a file of its own, and import the result where you
 * define models and handle requests.
 *
 * @param options - The tenant field and the type of the id
 * @returns The plugin and the functions to set the tenant
 * @throws TenantError with the code `CONFIGURATION` if an option is wrong
 * @example
 * ```ts
 * import { createTenancy } from 'mongoose-tenant-guard';
 *
 * export const tenancy = createTenancy({ field: 'schoolId' });
 * ```
 * @since 1.0.0
 */
export function createTenancy(options: TenancyOptions = {}): Tenancy {
  const { field = 'tenantId', idType = 'string' } = options;
  if (typeof field !== 'string' || !/^[A-Za-z_][\w-]*$/.test(field) || field === '_id') {
    fail('CONFIGURATION', 'field must be the name of a top-level field, such as "tenantId"');
  }
  if (!Object.hasOwn(ID_TYPES, idType)) {
    fail('CONFIGURATION', 'idType must be "string", "number" or "objectId"');
  }

  let state = new State(field, idType);
  const getState = () => state;
  const setState = (base: any) => (state = attach(state, base));
  const run = async (context: Context, work: () => unknown): Promise<any> =>
    // Awaited inside: a query of Mongoose runs only when somebody awaits it.
    state.contexts.run(context, async () => await work());
  const models = (): any[] =>
    [...state.instances].flatMap(connectionsOf).flatMap((own) => Object.values(own.models));

  return {
    plugin(schema) {
      setState(schema?.base);
      const late = models().find((model) => model.schema === schema && !isGuarded(model));
      if (late) {
        fail(
          'CONFIGURATION',
          `The model "${late.modelName}" was made before its schema got tenancy.plugin. Add the plugin first`,
        );
      }
      protectSchema(getState, setState, schema);
    },
    runAsTenant(id, work) {
      return run({ tenant: toTenantId(id, idType, state.ObjectId) }, work);
    },
    runForAllTenants(reason, work) {
      if (typeof reason !== 'string' || reason.trim() === '') {
        fail('CONFIGURATION', 'runForAllTenants() needs a reason, such as "monthly report"');
      }
      return run({ all: true }, work);
    },
    byTenant(model: any, id) {
      if (!isGuarded(model)) fail('CONFIGURATION', 'byTenant() needs a model with tenancy.plugin');
      return model.byTenant(id);
    },
    currentTenant: () => state.context?.tenant,
    shared(...items) {
      for (const item of items) {
        const isName = typeof item === 'string';
        const name = isName ? item : item?.collection?.name;
        if (!name) fail('CONFIGURATION', 'shared() needs models or names of collections');
        if (!isName) setState((item as any).base);
        const connection = isName ? undefined : (item as any).db;
        if (state.protected.has(name, connection)) {
          fail('CONFIGURATION', `"${name}" belongs to a protected model, so it cannot be shared`);
        }
        if (isName) state.sharedNames.add(name);
        else state.sharedModels.add((item as any).db.collections[name]);
      }
    },
    check() {
      if (!models().some(isGuarded)) {
        fail('CONFIGURATION', 'No model has tenancy.plugin. Load your models before check()');
      }
      for (const model of models().filter(isGuarded)) refuseTimeoutOf(model.db);
      const forgotten = models()
        .filter((model) => state.kindOf(model.collection.name, model.db) === 'unknown')
        .map((model) => `"${model.modelName}"`);
      if (forgotten.length > 0) {
        fail(
          'CONFIGURATION',
          `These models are neither protected nor shared: ${forgotten.join(', ')}. Add tenancy.plugin to the schema, or call tenancy.shared()`,
        );
      }
    },
    async checkIndexes() {
      const problems = new Map<string, IndexProblem>();
      const placeOf = (model: any) => `${model.db.name}/${model.collection.name}`;
      const guarded = models().filter(isGuarded);
      for (const model of guarded) {
        const sharing = guarded.filter((other) => placeOf(other) === placeOf(model));
        // Child models share the collection, and the indexes of their parent.
        for (const problem of await compareIndexes(state, model, sharing)) {
          const { fields } = problem;
          const key = `${placeOf(model)}/${JSON.stringify(Object.entries(fields))}`;
          if (!problems.has(key)) problems.set(key, problem);
        }
      }
      return [...problems.values()];
    },
  };
}
