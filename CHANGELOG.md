# mongoose-tenant-guard

## 1.0.0

### Major Changes

- 9185fee: First release: keeps the data of each customer apart in one MongoDB database, for Mongoose 6 to 9. `runAsTenant()`, `runForAllTenants()`, `byTenant()`, `shared()`, `check()` and `checkIndexes()`; protected joins, upserts, cursors and transactions; unique fields per tenant; an error for the option `timeoutMS` with a MongoDB driver that can then mix up answers (GHSA-77w5-j825-v4qm).

## 1.0.0-next.0

### Major Changes

- 9185fee: First release: keeps the data of each customer apart in one MongoDB database, for Mongoose 6 to 9. `runAsTenant()`, `runForAllTenants()`, `byTenant()`, `shared()`, `check()` and `checkIndexes()`; protected joins, upserts, cursors and transactions; unique fields per tenant; an error for the option `timeoutMS` with a MongoDB driver that can then mix up answers (GHSA-77w5-j825-v4qm).
