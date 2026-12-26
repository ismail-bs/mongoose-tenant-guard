# mongoose-tenant-guard

[![npm version](https://img.shields.io/npm/v/mongoose-tenant-guard.svg)](https://www.npmjs.com/package/mongoose-tenant-guard)
[![CI](https://github.com/ismail-bs/mongoose-tenant-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/ismail-bs/mongoose-tenant-guard/actions/workflows/ci.yml)
![types: included](https://img.shields.io/badge/types-included-blue.svg)
[![license: MIT](https://img.shields.io/npm/l/mongoose-tenant-guard.svg)](LICENSE)

**Multi-tenant Mongoose: many customers in one MongoDB database, and nobody sees the data of another.** You say once per request who the customer is. After that, your normal Mongoose code reads and changes only the data of that customer. If you forget to say it, you get an error, not everybody's data.

```ts
await Student.find({}); // error: no school is set
await tenancy.runAsTenant('school-a', () => Student.find({})); // only the students of school A
```

- Protects `find`, `save`, updates, deletes, upserts, `bulkWrite`, `populate`, cursors and transactions
- Protects **joins** too: `$lookup`, `$graphLookup`, `$unionWith` and `$facet`, at every depth
- What it cannot limit to one customer **stops with a clear error**
- `unique: true` becomes unique inside one customer
- Finds a model that you forgot to protect, when your application starts
- `Model.byTenant(id)` for code outside a request, and for an easy move from `mongo-tenant`
- Express, NestJS, Next.js, background jobs; TypeScript types included
- No runtime dependencies. Mongoose 6, 7, 8 and 9

```bash
npm install mongoose-tenant-guard
```

A **tenant** is one customer of your application: a school, a shop, a company.

## Contents

- **Start:** [Quick start](#quick-start) · [Express](#express) · [NestJS](#nestjs) · [Jobs and scripts](#jobs-queues-and-scripts) · [An application that already has data](docs/EXISTING-APPS.md)
- **Use:** [Reports over all tenants](#reports-over-all-tenants) · [Joins and shared collections](#joins-and-shared-collections) · [Unique fields](#unique-fields) · [byTenant()](#bytenant) · [Your tests](#in-your-tests)
- **Reference:** [What is protected](#what-is-protected) · [What is not protected](#what-is-not-protected) · [Options](#options) · [Errors](#errors) · [Supported versions](#supported-versions) · [TypeScript](#typescript) · [Performance](#performance) · [FAQ](#faq)

## Quick start

**1.** Create one tenancy, in a file of its own. `field` is the name of the field that holds the customer:

```ts
// tenancy.ts
import { createTenancy } from 'mongoose-tenant-guard';

export const tenancy = createTenancy({ field: 'schoolId' });
```

**2.** Add the plugin to every schema whose data belongs to a customer. It adds the field, you do not have to write it (in TypeScript, [write it](#typescript) if your code reads or sets it):

```ts
studentSchema.plugin(tenancy.plugin);
export const Student = mongoose.model('Student', studentSchema);
```

**3.** Name the models that are the same for everybody, and check at start that no model was forgotten:

```ts
tenancy.shared(Country, Plan);

await mongoose.connect(uri);
tenancy.check(); // An error that names each model that is neither protected nor shared
```

**4.** Set the customer for each request, after the login. Then write Mongoose code as always:

```ts
await tenancy.runAsTenant('school-a', async () => {
  await Student.create({ name: 'Rahim' }); // schoolId is filled in
  const student = await Student.findOne({ name: 'Rahim' });
  student!.score = 9;
  await student!.save();
});
```

Runnable examples: [basics](examples/basic.ts), [Express](examples/express.ts), [NestJS](examples/nestjs.ts), [existing data](examples/existing-data.ts).

## Express

One middleware, after the body parser and the login, before the routes:

```ts
import type { Request } from 'express';

app.use(express.json());
app.use((req: Request & { user?: { schoolId: string } }, res, next) => {
  if (!req.user) {
    res.sendStatus(401);
    return;
  }
  void tenancy.runAsTenant(req.user.schoolId, () => next());
});

app.get('/students', async (_req, res) => {
  res.json(await Student.find({}));
});
```

**File uploads:** put the upload parser before this middleware, or set the customer again after it. Some parsers (`multer` 1, `express-fileupload`, `formidable` with a callback, your own `req.on('end')`) go on outside the request, so the customer is lost and the route gets the error `NO_TENANT`:

```ts
const setTenant: RequestHandler = (req, _res, next) => {
  void tenancy.runAsTenant(schoolOf(req), () => next());
};
app.post('/photo', uploadPhoto, setTenant, savePhoto); // login, upload, customer, route
```

**The login itself** has no customer yet. If your users are protected too, look them up over all customers, and only there:

```ts
const user = await tenancy.runForAllTenants('login', () => User.findOne({ email }));
```

`unique: true` is [per customer](#unique-fields), so two schools can have a user with the same email. Then also ask for the school, or make the email unique over all with `tenantUnique: false`.

**Take the customer from the login**: the session, or a signed token. Never take it from something that a visitor can change, such as a header or a part of the URL, unless you check that the user belongs to it.

## NestJS

Use an interceptor. It runs after the guards, which log the user in:

```ts
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';

export class TenantInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const { user } = context.switchToHttp().getRequest();
    return new Observable((subscriber) => {
      const handle = () => subscriber.add(next.handle().subscribe(subscriber));
      tenancy.runAsTenant(user.schoolId, handle).catch((error) => subscriber.error(error));
    });
  }
}
```

It passes on every value, so streams with `@Sse()` work too.

**WebSocket gateways:** NestJS 10 and 11 do not run global interceptors for them, NestJS 12 does. So put `@UseInterceptors(TenantInterceptor)` on the gateway class, which is right in all versions, and take the customer from the socket there: `context.getType() === 'ws'`, then `context.switchToWs().getClient()`. No interceptor runs for `handleConnection()` and `handleDisconnect()`, so call `runAsTenant()` in them yourself.

Schemas from `SchemaFactory` take the plugin in the same way: `StudentSchema.plugin(tenancy.plugin)`. The complete application is in [examples/nestjs.ts](examples/nestjs.ts). A guard that uses a protected model itself runs before the interceptor, so it needs [`byTenant()`](#bytenant) or `runForAllTenants()`.

## Jobs, queues and scripts

There is no request, so put the customer into the job, and set it when the job runs:

```ts
async function handleJob(job: { schoolId: string }) {
  await tenancy.runAsTenant(job.schoolId, async () => {
    await Student.updateMany({}, { score: 0 });
  });
}
```

## Reports over all tenants

```ts
const total = await tenancy.runForAllTenants('monthly report', () => Student.countDocuments({}));
```

The first argument is the reason. It is there for the person who reads your code: search for `runForAllTenants` to see every place that can read everything. New documents need their customer inside it (`Student.create({ schoolId: 'school-a', name: 'Rahim' })`), because without one no customer could ever see them.

## Joins and shared collections

A join into a protected collection sees one customer, also deep inside a pipeline:

```ts
await tenancy.runAsTenant('school-a', () =>
  Student.aggregate([
    { $lookup: { from: 'grades', localField: '_id', foreignField: 'student', as: 'grades' } },
  ]),
);
```

A join into a collection that you have not declared is an error. If it is the same for everybody, share it, by model or by name: `tenancy.shared(Country, 'currencies')`.

Pipeline stages that the package does not know are an error for a tenant, so a new stage in MongoDB cannot open a hole. `$out`, `$merge`, `$search` and `$vectorSearch` are errors as well. Outside a tenant, in `runForAllTenants()`, everything works.

## Unique fields

`unique: true` means "unique inside one customer". Two schools can have a student with the same email, one school cannot have it twice:

```ts
const userSchema = new Schema({
  email: { type: String, unique: true }, // index: { schoolId: 1, email: 1 }
  phone: { type: String, unique: true, sparse: true }, // many users may have none
  login: { type: String, unique: true, tenantUnique: false }, // unique over all schools
});
userSchema.index({ year: 1, roll: 1 }, { unique: true }); // also per school
userSchema.plugin(tenancy.plugin);
```

In TypeScript, `schema.index()` does not know `tenantUnique`. Put the options in a variable first: `const options = { unique: true, tenantUnique: false }`.

**`_id` is always unique over all customers.** A fixed one, such as `Counter.findOneAndUpdate({ _id: 'invoice' }, …, { upsert: true })`, works for the first customer and gives a duplicate error for the second. Use an ordinary field with `unique: true` instead: `{ name: 'invoice' }`.

**If your database already has the old index, it stays until you drop it**, and two schools still cannot have the same email. `checkIndexes()` finds such indexes and changes nothing:

```ts
for (const problem of await tenancy.checkIndexes()) console.log(problem);
// { model: 'User', collection: 'users', fields: { email: 1 }, name: 'email_1', problem: 'global' }
```

`User.syncIndexes()` replaces them. It also drops every other index that is not in your schema.

An error for a duplicate now names both fields: `error.keyValue` is `{ schoolId: 'school-a', email: '…' }`. If your code shows the first key to a visitor, let it skip `schoolId`.

## byTenant()

A model that is tied to one customer, for code that cannot run inside `runAsTenant()`:

```ts
const Students = tenancy.byTenant(Student, 'school-a');
const student = await Students.findOne({ name: 'Rahim' });
student!.score = 10;
await student!.save(); // still school A
```

`Student.byTenant('school-a')` is the same without types. It wins over `runAsTenant()` around it. A document of school A that is used while school B is set is an error.

## In your tests

Many tests clean up with `dropDatabase()`. That would delete the data of every customer, so it needs `runForAllTenants()`, like everything else that is not for one customer:

```ts
await tenancy.runForAllTenants('clean up', () => mongoose.connection.dropDatabase());
```

## What is protected

For every model with the plugin, operations through Mongoose read and change only the data of the current tenant, or give a clear error. Without a tenant, they give an error.

| You write                                                                      | What happens                                            |
| ------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `find`, `findOne`, `findById`, `exists`, `distinct`, `countDocuments`, cursors | Only own data                                           |
| `updateOne`, `updateMany`, `replaceOne`, `findOneAnd…`, `delete…`, `bulkWrite` | Only own data                                           |
| `create`, `save`, `insertMany`, `bulkSave`, upserts                            | The tenant is filled in; another tenant is an error     |
| An update that changes the tenant of a document                                | Error                                                   |
| `populate`                                                                     | A document of another tenant is not returned            |
| `aggregate` with `$lookup`, `$graphLookup`, `$unionWith`, `$facet`             | Only own data, in every collection                      |
| `Model.collection.find()` and similar                                          | Only own data                                           |
| Transactions, `useDb()`, several connections, discriminators, copied schemas\* | Protected in the same way                               |
| **Another model without the plugin on the same collection**                    | Protected too                                           |
| A model without the plugin that joins a protected collection                   | Only own data there                                     |
| `estimatedDocumentCount`                                                       | The exact number of own documents                       |
| `watch`, `$where`, `$out`, `$merge`, `$search`                                 | Error, except in `runForAllTenants()`                   |
| `connection.dropDatabase()`, `dropCollection()`, `aggregate()`, `watch()`      | Error if protected data is affected, except in the same |

\* Except `schema.pick()`: Mongoose drops every plugin there, so add the plugin again. `tenancy.check()` finds a model without it.

How this is done and tested: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What is not protected

- **The wrong tenant.** The package believes the id that you give it. See [Express](#express).
- **Code that goes around Mongoose:** `connection.db`, `connection.getClient()`, files in GridFS (`GridFSBucket`), `mongosh`, other programs, and everybody who has the password of the database.
- **Your own caches.** If you keep results in memory or in Redis, put the tenant into the key.
- **A collection that no protected model uses.** If you forget the plugin on a model, its data is not separated. `tenancy.check()` finds that, if you call it.
- **Existing documents without a tenant.** Nobody sees them. See [existing data](docs/EXISTING-APPS.md).
- **Bugs in the MongoDB driver.** One is known that can give one customer the answer of another, if you set `timeoutMS` with Mongoose 8.9 to 9.11. The guard refuses that option there. See [known problems of the driver](docs/SECURITY-MODEL.md#known-problems-of-the-mongodb-driver).

All limits, also the small ones: [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md). If a law or a contract asks for stronger separation, one database per customer is the better choice.

## Options

| `createTenancy({ … })` |                                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `field`                | Name of the field that holds the tenant. Default: `tenantId`                                                                           |
| `idType`               | How the id is stored: `'string'` (default), `'number'` or `'objectId'`. With `'string'`, a number or an ObjectId is stored as its text |

| The tenancy                      |                                                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| `plugin`                         | For `schema.plugin(tenancy.plugin)`                                                     |
| `runAsTenant(id, work)`          | Runs `work` for one tenant and gives its result. A query that `work` returns is awaited |
| `runForAllTenants(reason, work)` | Runs `work` without the limit                                                           |
| `byTenant(Model, id)`            | A model that is tied to one tenant                                                      |
| `currentTenant()`                | The id that is set, for example for your logs                                           |
| `shared(...models)`              | Models or names of collections that are the same for everybody                          |
| `check()`                        | An error if a model is neither protected nor shared                                     |
| `checkIndexes()`                 | Unique indexes that differ between the schemas and the database                         |

## Errors

All errors of this package are a `TenantError` with a `code`. They name models and operations, never ids or data.

```ts
app.get('/report', async (_req, res) => {
  try {
    res.json(await Student.find({}));
  } catch (error) {
    if (error instanceof TenantError && error.code === 'NO_TENANT') res.sendStatus(401);
    else throw error;
  }
});
```

| `code`                  | Meaning                                                                                                                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NO_TENANT`             | No tenant is set, or a new document has none inside `runForAllTenants()`                                                                                                                           |
| `INVALID_TENANT_ID`     | The id is empty, a list, an object such as `{ $ne: null }`, not of the `idType`, or a number that is too large to be exact                                                                         |
| `OTHER_TENANT`          | A document, update or upsert names another tenant, or a query that has run for one tenant is cloned for another                                                                                    |
| `NOT_ALLOWED`           | The operation cannot be limited to one tenant                                                                                                                                                      |
| `UNDECLARED_COLLECTION` | A join into a collection that is neither protected nor shared                                                                                                                                      |
| `INVALID_INPUT`         | A filter, update or pipeline has a form that cannot be checked, such as a `Map` as a filter                                                                                                        |
| `CONFIGURATION`         | Something is set up wrongly, or `timeoutMS` is set with a [driver that mixes up answers](docs/SECURITY-MODEL.md#known-problems-of-the-mongodb-driver). Comes at start, or with the first operation |

## Supported versions

| Mongoose               | MongoDB            | Node.js        |
| ---------------------- | ------------------ | -------------- |
| 6.6 and later, 7, 8, 9 | 6.0, 7.0, 8.0, 9.0 | 20, 22, 24, 26 |

The tests run on these versions. The package also loads in Bun, Deno, Next.js 14 to 16, webpack, Rspack, Rollup, Vite, esbuild and Jest; NestJS 10 to 12 are tested over HTTP. Leave `mongoose` out of your bundle: it must be the same copy for your whole application.

## TypeScript

The plugin adds the field when your program runs, so TypeScript does not know it. If your code reads it (`teacher.schoolId`) or sets it (`Teacher.create({ schoolId: 'school-a', … })` in `runForAllTenants()`), write it in the schema. The plugin then uses yours:

```ts
const teacherSchema = new Schema({
  name: String,
  schoolId: { type: String, index: true },
});
teacherSchema.plugin(tenancy.plugin);
```

## Performance

Measured against the same code with the tenant filter written by hand:

| Operation                                               | With the package                                 |
| ------------------------------------------------------- | ------------------------------------------------ |
| `findOne`, `find`, `updateOne`, `aggregate` with a join | About the same: less than the measurement varies |
| `insertMany` and `bulkWrite` with 1,000 entries         | About 5 to 25% longer                            |

Four things can be slower:

- **A collection with a collation.** There, `distinct` and counting have to read the documents, not only the index.
- **`$expr` with a calculation** (`$toInt`, `$size`, …) after a `$sort` in a pipeline. The package keeps MongoDB from moving it forward, where it could run on the rows of others.
- **`estimatedDocumentCount()`.** MongoDB can estimate only the whole collection, so for a customer it counts, on the index. Millions of documents take time.
- **A missing index.** The plugin adds an index on the tenant field. For large collections, begin your own indexes with that field: `schema.index({ schoolId: 1, createdAt: -1 })`.

Run it yourself: `npm run bench`.

## FAQ

**Is this row-level security?** It has the same purpose. MongoDB has no row-level security for ordinary drivers, so the rule is in your application, in one place instead of in every query.

**Why an error, and not an empty result, without a tenant?** An empty list looks like "no students yet". A forgotten middleware must be found on the first day, not by a customer.

**Does it work with `mongoose-encryption-decryption`?** Yes, in both orders of the plugins, also with a key per tenant (`tenantKeys`).

**My query says `NO_TENANT`, but I am inside `runAsTenant()`.** The query was made inside, but awaited outside, for example because it was stored in a variable. Or a library calls you back outside the request, such as an [upload parser](#express) or a queue. Await inside, or call `runAsTenant()` in the callback.

**My own hook does not see the tenant.** Add the plugin before your `pre('validate')` and `pre('find')` hooks: Mongoose runs hooks in the order in which they were added. The data is protected in both cases.

**Does it send extra commands?** One: about once a minute, and more often while a collection does not exist yet, it asks which collections have a collation (`listCollections`), because with one, `acme` and `ACME` can be equal. If your database user may not do that, everything works, but counting and `distinct` can be slower.

**Does it work with `mongoose-paginate-v2`?** Yes, in both orders of the plugins. `totalDocs` is the number of documents of the customer.

**One database per customer instead?** It separates more strictly, and one customer can be restored alone. It costs more connections, and every index and migration has to run for every customer. With this package there is one database and no such work.

**Can a document belong to two tenants?** Not in this version.

## Contributing and security

[CONTRIBUTING.md](CONTRIBUTING.md) has the commands. Please report a security problem [privately](SECURITY.md), not as an issue. Reading or changing the data of another tenant is one.

## License

[MIT](LICENSE)
