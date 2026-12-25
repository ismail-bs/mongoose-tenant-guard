# Security policy

## Supported versions

The newest version on the npm tag `latest` gets security fixes.

## Reporting a vulnerability

Please do not open a public issue. Report privately through GitHub: on the
repository page open **Security → Report a vulnerability**. Include what you
found, the versions, and how to reproduce it, with fake data only.

You can expect an answer within 7 days, and a fix or a plan within 30 days for
confirmed problems. Fixes are developed in a private fork, credited if you
wish, and get a CVE when warranted. The process is in
[docs/RELEASING.md](docs/RELEASING.md#security-incident).

## Scope

In scope:

- **an operation through Mongoose on a protected collection that reads or changes
  the data of another tenant**, or works without a tenant;
- a document that is stored without its tenant, or with a wrong one;
- tenant ids or data in the errors of this package.

Out of scope: the limits in [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md),
such as an application that takes the tenant from the visitor, and code that uses
the MongoDB driver directly.

This package has not had an independent security audit.
