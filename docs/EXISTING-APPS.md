# An application that already has data

Adding this package changes two things in the database: every document needs a
tenant, and unique indexes get the tenant field. Plan it like a migration, and try it
on a copy of your data first.

- [From one customer to many](#from-one-customer-to-many)
- [You already have a tenant field](#you-already-have-a-tenant-field)
- [From mongo-tenant](#from-mongo-tenant)

## From one customer to many

A complete script that you can run: [examples/existing-data.ts](../examples/existing-data.ts).

**1. Add the plugin** to the schemas, and set the tenant for each request, as in the
[README](../README.md#quick-start). Try the application: each place that was forgotten
gives the error `NO_TENANT`.

**2. Give every old document its tenant.** Without one, no customer sees it:

```ts
await tenancy.runForAllTenants('add the school to old students', async () => {
  const missing = { schoolId: null }; // finds documents without the field, and with null in it
  await Student.collection.updateMany(missing, { $set: { schoolId: 'school-a' } });
  console.log(await Student.collection.countDocuments(missing)); // must be 0
});
```

Use `Student.collection`, as here, not `Student.updateMany()`. The model runs your hooks and add-ons. One
for soft delete skips the deleted documents, and `Student.countDocuments()` then says 0 all the same. A field that
is `immutable` in your schema is left out without a word, too.

The collection does not convert values. With `idType: 'objectId'`, write
`new mongoose.Types.ObjectId('…')`, not the text.

An empty text is no tenant either: if your old data can have one, do the same with
`{ schoolId: '' }`.

If you want a key per tenant from `mongoose-encryption-decryption` (`tenantKeys`), turn it on after
this step: it refuses to change the field that chooses the keys.

Run it before the new version of your application starts, and once more after the old
version has stopped: the old version creates documents without a tenant.

**3. Replace the unique indexes.** Look first:

```ts
console.log(await tenancy.checkIndexes());
```

`global` is an old index that still covers all customers. `missing` is a new one that
does not exist yet. `sparse` has the right fields but must be
created again. Then create the new indexes and drop the old ones,
for every model, also for discriminators:

```ts
await Student.createIndexes();
await Student.collection.dropIndex('email_1'); // the name from checkIndexes()
```

If the index has a name of its own (`{ unique: true, name: 'mail' }`), drop the old one
first: MongoDB does not take two indexes with the same name.

`Student.syncIndexes()` does both, but it drops **every** index that is not in the
schema. On a large collection, do it when there is little traffic.

**4. Call `tenancy.check()`** at start, and declare the collections that are the same
for everybody with `tenancy.shared()`.

**5. Look for these places in your code:**

- **Messages for duplicates.** `Object.keys(error.keyValue)[0]` was `email` and is now the
  tenant field. The index is called `schoolId_1_email_1`, no longer `email_1`.
- **`$where`** is an error for a tenant. Use `$expr`.
- **A fixed `_id`**, such as `Counter.findOneAndUpdate({ _id: 'invoice' }, …)`: an `_id` is
  unique over all customers, so the second one gets a duplicate error. Move the name to
  an ordinary field.
- **Upload parsers** that come after the tenant in Express can lose it. See
  [Express](../README.md#express).
- **Hooks** that need the tenant field must be added after the plugin.
- **`validateSync()`** on a new document does not fill in the tenant. `validate()` and
  `save()` do.
- **`mongoose.plugin(tenancy.plugin)`** for all schemas also adds the field to schemas of
  subdocuments. Add the plugin to each schema of a model instead.

## You already have a tenant field

Use its name and type:

```ts
import { createTenancy } from 'mongoose-tenant-guard';

export const tenancy = createTenancy({ field: 'companyId', idType: 'objectId' });
```

The schema may keep its own definition of the field, for example with `required`,
`immutable` or `ref`, but not with `lowercase`, `trim`, `set` or `get`. The type must be the same as `idType`, or you get an error at start. Values of
another type in the database (`'1'` and `1`) belong to nobody: look for them in
`runForAllTenants()`. A list, such as `['a', 'b']`, belongs to each tenant in it.

Your own filters on the tenant can stay. You can remove them step by step.

## From `mongo-tenant`

The data stays as it is: both use the field `tenantId` by default, and unique indexes
are the same. The exception is `unique` together with `sparse`: there, `checkIndexes()`
shows the problem `sparse`, and the index must be created again (step 3 above).

| `mongo-tenant`                                     | `mongoose-tenant-guard`                                       |
| -------------------------------------------------- | ------------------------------------------------------------- |
| `schema.plugin(mongoTenant)`                       | `schema.plugin(tenancy.plugin)`                               |
| `tenantIdKey: 'x'`                                 | `createTenancy({ field: 'x' })`                               |
| `tenantIdType: Number`                             | `createTenancy({ idType: 'number' })`                         |
| `Student.byTenant('a').find()`                     | The same, or `runAsTenant('a', () => Student.find())`         |
| `Student.byTenant('a').getTenantId()`              | The same                                                      |
| `Student.find()` without a tenant reads everything | Error. Use `runForAllTenants('reason', () => Student.find())` |
| `preserveUniqueKey: true`                          | `tenantUnique: false`                                         |
| `requireTenantId: true`                            | Always so                                                     |
| `accessorMethod`, `tenantIdGetter`                 | Not available: the names are `byTenant` and `getTenantId`     |
| `document.getTenantId()`                           | `document.tenantId` (in TypeScript, write it in the schema)   |

**What will be different when you run it:**

1. Every use of a model without a tenant is an error. Search your code for these
   places before you release: login, reports, scripts, jobs, tests.
2. `$lookup` into a collection without the plugin is an error until you share it.
3. A document from `byTenant('a')` cannot be used inside `runAsTenant('b', …)`.
4. `watch()` and `$where` work only in `runForAllTenants()`.
5. `estimatedDocumentCount()` counts the documents of the tenant exactly, which takes longer than an estimate.
6. A query that has run keeps the tenant in its filter. Create a new query for another tenant;
   a `clone()` of the old one is an error there, and `toConstructor()`, `merge()` or its
   filter find nothing.

You can move step by step: keep `byTenant()` where it is, and use `runAsTenant()` in new
code.
