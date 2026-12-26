# Security model

What this package promises, against what, and where it ends.

## The promise

For every model with the plugin, operations through Mongoose read and change only
the data of the current tenant, or give a clear error. Without a tenant, they give an
error.

It protects against **mistakes in your own code**: a forgotten filter, a filter from
a visitor that asks for more, a join that reads too much, a job without a customer.
It does not protect against code that wants to go around it.

## Threats

| Threat                                                                    |                                               |
| ------------------------------------------------------------------------- | --------------------------------------------- |
| A developer forgets the filter                                            | Added to every operation                      |
| A visitor sends a filter such as `?schoolId=b` or `?schoolId[$ne]=`       | Finds nothing of another tenant               |
| A visitor sends the id of a document of another tenant                    | Not found                                     |
| A visitor sends `{ "schoolId": "b" }` when creating or changing something | Error                                         |
| An object such as `{ $ne: null }` arrives as the tenant id                | Error                                         |
| A join, or `populate`, follows an id into the data of another tenant      | Not returned                                  |
| Two tenants are called `acme` and `ACME`, and a search ignores case       | Stay apart                                    |
| An error of MongoDB shows a value of another tenant (`$expr`)             | Expressions run on own rows only              |
| Many requests at the same time                                            | Each keeps its tenant                         |
| A forgotten middleware, or a job without a tenant                         | Error                                         |
| A new model without the plugin                                            | `check()` finds it at start, if you call it   |
| **The application sets the wrong tenant**                                 | **Not protected.** Take the id from the login |
| **Code that uses the driver directly**                                    | **Not protected**                             |
| **Somebody has the password of the database**                             | **Not protected**                             |

## Limits

1. **The id is believed.** `runAsTenant(req.headers['x-school'], …)` lets every
   visitor choose a customer.
2. **Around Mongoose:** `connection.db`, `connection.getClient()`,
   `Model.collection.collection` and what you get from them, `new mongoose.Collection()`, changing internal
   properties of the driver (such as `cursor.namespace`), files in GridFS (`GridFSBucket`), `mongosh`, and other programs.
   For a file, keep its id in a protected document, and look that up first.
   Also a second installed copy of Mongoose, if its schemas do not have the plugin, or are the schemas of
   protected models or copies of them (`new Schema(protectedSchema)`): most operations of such a
   copy are an error, but not `bulkWrite()`, `estimatedDocumentCount()` and `Model.collection`.
   Have one copy (`npm ls mongoose`).
   And a schema without the plugin: `schema.pick()` drops every plugin, and a plugin that is added after
   the model was made has no effect. That is an error, but not if Mongoose had copied the schema, as
   for a child model or with `cloneSchemas`. `tenancy.check()` names such models, so call it at start; but a child of a
   model that you declared with `tenancy.shared()` counts as shared too.
3. **Inside `runForAllTenants()`** nothing is limited. Only new documents are checked
   for a tenant, not in `connection.bulkWrite()` and `initializeOrderedBulkOp()`.
4. **Duplicate `_id`.** Ids are unique in the whole collection. Creating a document
   with an `_id` that another tenant uses gives a duplicate error, which shows that
   the id exists. The same is true for `tenantUnique: false`, for an old unique
   index that you have not dropped, and for creating a unique index while there are
   duplicates: that error shows a value, so create indexes at start, not in a request.
5. **Views.** A MongoDB view on a protected collection is a collection of its own.
   Give its model the plugin; the view must keep the tenant field. A view has no
   indexes, so also set `autoIndex: false` in the options of that schema. (Making one with
   `connection.createCollection()` is an error if its model does not have the plugin.)
6. **Database names.** Two servers with the same database name count as the same
   database. If a collection is protected on one of them, it is on the other too. And
   before `connect()` is called for a protected model, nobody knows its database: a
   collection of the same name is protected everywhere until then.
7. **Lost context.** A library that calls you back from its own queue may lose the
   tenant. That gives the error `NO_TENANT`. If such a callback was created inside the
   request of another tenant, it runs for that tenant: call `runAsTenant()` in the
   callback. The handlers of a cursor or stream, such as `on('data')`, run where the
   cursor was made: also in `runForAllTenants()`, if it was made there.
8. **`byTenant()` and functions that return functions.** What a static function of
   yours returns runs in the tenant if it is a query, promise, document or cursor. A
   plain function that it returns does not. Inside `runAsTenant()` there is no such
   difference.
9. **Virtuals** and methods of subdocuments do not know the tenant of a document from
   `byTenant()`. If they use the database, they work for the tenant that is set around
   them, or give an error.
10. **Ids that differ only in case**, such as `acme` and `ACME`, are different tenants.
    But a unique index with a collation that ignores case sees them as one, so the
    second one gets a duplicate error.
11. **Numbers about the whole collection.** `explain('executionStats')` counts rows of
    all tenants. How long a query takes, and in which order rows come without a sort,
    also depend on the data of the others.
12. **Filters from a visitor.** Somebody who can send a complete filter with `$expr` can
    guess indexed values of other tenants: if the expression fails on an own row,
    MongoDB's choice of an index decides if there is an error. No value is shown. Do
    not take `$expr` from a visitor, with or without this package.
13. **Load.** One customer can still make the database slow for all.
14. **Backups** hold the data of all customers.
15. **Your own caches**, in memory or in Redis: the package does not see them. Put the tenant into the key.

## Known problems of the MongoDB driver

Mongoose brings the MongoDB driver with it. This package cannot see a bug below it. As of
2026-12-25, two published problems matter for data that has to stay
apart:

| Problem                                                                                                                                                                                                     | Mongoose versions              | What to do                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------- |
| With the option `timeoutMS`, a later operation can get the answer of an earlier one, so one customer can see the data of another ([GHSA-77w5-j825-v4qm](https://github.com/advisories/GHSA-77w5-j825-v4qm)) | 8.9 and later 8.x, 9.0 to 9.11 | Do not set `timeoutMS`. The guard refuses it, see below. Without it you are not affected |
| Somebody who controls your DNS can redirect a `mongodb+srv://` connection to another server ([GHSA-qmhq-mh7j-xr7c](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c))                                      | 6, 7, 8, 9.0 to 9.11           | Use Mongoose 9.12 or later, or a `mongodb://` address with a list of hosts               |

With an affected driver, `timeoutMS` gives the error `CONFIGURATION`: in the address or the
options of a connection (by the first operation, and by `tenancy.check()` after connecting),
in the options of an operation, and for a session or transaction. That is also so for
ordinary models on the same connection, because they share it with the protected ones. A
driver without the bug ignores the option, and nothing is refused. The guard does not see
the option where you use the driver directly, in `close()` of a cursor, and in a function of
a connection, such as `connection.bulkWrite()`, that you call before `connect()`.

Mongoose 9.12 and later have a driver without both problems. On Mongoose 8 you can
also solve the first one with a newer driver, in the `package.json` of your
application (npm; the tests of this package pass with it):

```json
{ "overrides": { "mongodb": "6.22.0" } }
```

`npm audit` in your application shows problems that became known later.

## Errors

A `TenantError` names models, collections, fields and operations. It never contains
a tenant id or a value.

## No audit

This package has had no independent security audit by a company. How it is tested is
described in [ARCHITECTURE.md](ARCHITECTURE.md#how-it-is-tested).
