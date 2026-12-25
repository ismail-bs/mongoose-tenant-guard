# Architecture

How the package works inside, and why. For using it, see the
[README](../README.md); for its limits, [SECURITY-MODEL.md](SECURITY-MODEL.md).

## Parts

```mermaid
flowchart LR
  app[Your models] --> tenancy[tenancy.ts<br/>createTenancy, plugin]
  tenancy --> mongoose[mongoose.ts<br/>sees every collection and model]
  mongoose --> collection[collection.ts<br/>the guard]
  mongoose --> models[models.ts<br/>documents and model functions]
  collection --> rewrite[rewrite.ts<br/>filters, updates, pipelines]
  collection --> cursor[cursor.ts<br/>cursors that change later]
  rewrite --> expressions[expressions.ts<br/>$expr in filters]
  models --> bound[bound.ts<br/>byTenant]
  models --> indexes[indexes.ts<br/>unique per tenant]
  collection --> state[state.ts<br/>current tenant, which collections]
  bound --> state
```

`rewrite.ts` and `expressions.ts` know nothing about Mongoose. The protection is in
these two, `collection.ts` and `cursor.ts`; the other modules decide when a tenant is set, and make errors
come early.

## An operation

```mermaid
sequenceDiagram
  participant A as Application
  participant M as Mongoose
  participant G as Guard, on the collection
  participant D as MongoDB
  A->>M: runAsTenant('a', () => Student.find({ name }))
  M->>G: find({ name })
  G->>G: is this collection protected? which tenant?
  G->>D: find({ name, $and: [{ tenantId: 'a' }, { tenantId: /^a$/ }] })
  D-->>A: only rows of tenant a
```

The regular expression in the picture is shortened, see [ADR 5](#adr-5-the-tenant-is-compared-exactly).

## Decisions

### ADR 1: The guard is on the collection, not in hooks

Mongoose hooks are written for one operation each. An operation without a hook is
a silent hole, and `Model.collection` has no hooks at all. Every operation of
Mongoose ends in a method of its collection object. Mongoose keeps one such object
for each connection and name, so the guard wraps the methods of that object, once.

Every collection object is wrapped, not only those of protected models, and each
call decides anew by the name of the database and the collection. So a second
model without the plugin, another connection and `useDb()` are covered, also if
they were made first. An ordinary collection passes through unchanged; only its
pipelines are read, because they can join a protected one.

Mongoose has no public way to see new collections and models. The package wraps
some functions of it (listed in `src/mongoose.ts`). If a version does not have
them, `schema.plugin()` fails at start.

### ADR 2: Allow-lists

Operations, `bulkWrite` entries and pipeline stages that are not in a list are
refused. A new stage in MongoDB that reads another collection is then an error,
until somebody has looked at it, and not a hole. On an ordinary collection, stages
that are not known go to MongoDB, so that a new one can be used there; those that can
reach another collection (`$lookup`, `$graphLookup`, `$unionWith`, `$facet`, `$out`,
`$merge`) are checked.

### ADR 3: No tenant is an error, without a switch

An option "return everything if no tenant is set" would be used to make the first
error go away, and would then hide every later one. `runForAllTenants()` does the
same on purpose, in one place, with a reason.

### ADR 4: The filter is added, never mixed in

The tenant goes into `$and`, next to the filter of the user. If it was merged, a
filter `{ tenantId: 'b' }` from a query string could replace it. This way it
means "b and a", which finds nothing.

An upsert is different: MongoDB copies equalities of the filter into the new
document. Two equalities on one field are an error, and a filter that can never
match copies nothing, which would store a document without a tenant. So an
equality with the tenant that is already in the filter is checked and taken out, the
guard adds its own, and `$setOnInsert` writes the tenant.

Two upserts of the same new key at the same time both find nothing and both insert.
MongoDB repeats the second one, but only if the filter has nothing but equalities.
So the guard adds one equality, and where it needs more (ADR 5), it repeats the upsert
itself, except in a transaction, which has ended by then.

### ADR 5: The tenant is compared exactly

With a collation, MongoDB can treat `acme` and `ACME` as equal. An operation can have
one, and a collection can have one by default, which the client cannot see.

Regular expressions ignore collations. So the filter has the equality, which uses the
index, and a regular expression, which is exact. But then MongoDB has to read the
documents for a `distinct` or a count, instead of only the index.

Most collections have no collation. So the guard asks the database (`listCollections`,
in the background, about once a minute, and more often while a collection does not exist). If a collection has none, the filter has only
the equality, and the operation says `collation: { locale: 'simple' }`. That is
what MongoDB does anyway. If the answer is out of date, because somebody has made the
collection again with a collation, the operation is still exact. Until the answer is
there, or if the user of the database may not ask, the tenant is compared twice.

### ADR 6: What is checked is what is sent

BSON leaves out functions and `undefined`, unpacks a `Map`, and calls `toBSON()`.
Each of these can hide a `$lookup` from a check that looks at the JavaScript
object. The guard takes plain objects only, reads each getter once, and sends the
copy that it has checked. The options are copied too.

The driver can change an operation after the check: `options.out` adds a `$out`,
`options.dbName` sends some commands to another database, and a cursor has methods
that replace the filter or add stages. The first two are refused, and each stage that
is added to a cursor is checked like the others. The filter and the stages that a cursor
holds are frozen copies, so changing what it shows changes nothing. Options are the one place without an
allow-list, because Mongoose and its plugins pass their own options through.

### ADR 7: The work is awaited inside

A Mongoose query runs when it is awaited. `runAsTenant('a', () => Student.find())`
returns an unawaited query, which would run outside. So `runAsTenant()` awaits the
result inside. Until the connection is open, Mongoose keeps calls in a list and runs
them from the event "open"; each keeps the tenant of its caller
(`AsyncResource`).

### ADR 8: byTenant() is a view, not the protection

`byTenant()` returns a proxy of the model that sets the tenant around every
function, and ties the documents that come out to it. It is much code for many
special cases. If a case is forgotten there, the guard gives an error or uses the
tenant that is set around it. It never reads everything.

### ADR 9: Unique indexes start with the tenant

`unique: true` over all tenants stops two customers from having the same value,
and the error tells one of them that the value exists. `schema.indexes()` returns
the changed indexes, so all functions of Mongoose that create or compare indexes
see them.

`sparse` has no effect together with a field that every document has. It becomes a
partial filter: `{ $gt: '' }` for text, because MongoDB does not use an index with
`{ $type: 'string' }` for an ordinary search, and `{ $exists: true }` for other
types. A sparse index over several fields has no such form and is an error at start.

### ADR 10: Two copies of the package work together

Next.js bundles one copy for pages and one for routes, and a development server
loads files again. Both copies work on the same Mongoose. The state of a tenancy is
kept on the Mongoose instance, and the second copy uses the first one's, if the
options are the same. `instanceof TenantError` works across copies. A copy knows the
Mongoose instance only after its `plugin` or `shared()` was used with a schema or a model: each copy
that calls `runAsTenant()` must also load the models.

A model is recognised by a hook of its schema, not by its static `byTenant()`: an
application can replace all statics (`schema.statics = { … }`), but the hook stays, and
Mongoose copies it with the schema. The hook also knows the tenancy, so a copied schema
brings it to a new Mongoose instance. Two tenancies with the same options, each with its own instance, must not share schemas: the first one then follows the other instance, and its own models only give errors. The guard is installed in the two functions that
all models are made with, `Model.compile()` and `Model.__subclass()`.

### ADR 11: One build for `import` and `require`

`dist/index.mjs` re-exports the CommonJS build, so an application that uses both
has one copy.

### ADR 12: Expressions look at the tenant themselves

MongoDB chooses the order in which it checks a filter. In
`{ $and: [{ tenantId: 'a' }], $or: [{ $expr: { $toInt: '$name' } }, …] }` it may
calculate the expression for a row of tenant b first. The row is not returned, but the
error says "Failed to parse number 'Karim'".

So an expression in a filter becomes `{ $cond: [<row is of a>, <expression>, false] }`,
which calculates only what it needs. Comparisons that can never fail stay as they
are, because `$cond` would stop them from using an index; joins with `let` need that.
In an `$and`, only the parts that can fail go into `$cond`.
`$where` has no such form and is refused, and so is every operator that is not known.

In a pipeline, MongoDB moves a later `$match` forward and joins it with the first one,
even through `$project`. By then the tenant field can have another name. If a later
`$match` has an expression that can fail, the guard puts a `$limit` with the largest
possible number before it. MongoDB moves nothing over a `$limit`. After each stage that
reads another collection it is needed again, because MongoDB also moves a `$match` into
`$unionWith`.

### ADR 13: A refused aggregation is a cursor that fails

The cursors of Mongoose 6 to 8 call `collection.aggregate()` in a callback where
nobody catches an error. An error that is thrown there ends the process, so one
request with `$where` in its filter would stop the server for everybody. The guard
gives back a cursor instead, and reading it fails with the error. The driver also
tells most errors only when a cursor is read. Like a cursor of the driver, it is closed after
the error, so a loop until the end stops. A filter that is nested more deeply
than the stack allows is a `TenantError` (`INVALID_INPUT`) too.

### ADR 14: `timeoutMS` is refused, by looking at the driver

With some drivers, `timeoutMS` can give an operation the answer of another one, also of another
tenant (GHSA-77w5-j825-v4qm). A warning in the docs is not enough for a package whose purpose is
to keep tenants apart, and a wrong answer cannot be recognised, so the option is an error. Taking it out
silently would leave an application without the limit it asked for.

The guard does not compare versions. It asks the driver for a collection object with the option,
which needs no request: only an affected driver keeps the option. So a driver that was changed
with `overrides` is judged by what it does.

## How it is tested

- `test/attacks.spec.ts`: tenant A tries to reach the data of tenant B in every way
  that Mongoose offers, with `runAsTenant()`, with `byTenant()` and without a tenant.
- `test/random.spec.ts`: random operations with random filters, updates and
  pipelines that ask for other tenants. Each result, and the whole database after
  each write, must be the same as in a database that holds only this tenant's data.
- `test/models.spec.ts`: every way to make a model in Mongoose, and that each one is
  protected.
- `test/visitor.spec.ts`: random filters as a visitor can write them in JSON. The answer must
  be the same whether other tenants have rows or not.
- `test/everyday.spec.ts`: normal code goes on working, and MongoDB can use its fast plans.
- `test/count.spec.ts`: `estimatedDocumentCount()` is a count of the tenant's own documents,
  because MongoDB can estimate only for all tenants together.
- `test/timeout.spec.ts`: `timeoutMS` is refused with a driver that mixes up answers, and
  only there.
- `test/refusals.spec.ts`: a refused operation is an error for its caller, and never ends the process.
- Tests for each topic: collations, upserts, hidden stages, cursors, work before the
  connection is open, transactions, indexes, encryption, two copies.
- The tests themselves: holes are put into the guard on purpose, and a test has to
  fail for each.
- All of it on Mongoose 6 to 9; MongoDB 6.0 to 9.0; Node.js 20 to 26.
