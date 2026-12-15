# @modelhub-solutions/prisma-orm-multitenancy

[![npm](https://img.shields.io/npm/v/@modelhub-solutions/prisma-orm-multitenancy?logo=npm)](https://www.npmjs.com/package/@modelhub-solutions/prisma-orm-multitenancy)
[![CI](https://github.com/modelhub-solutions/multitenancy-js/actions/workflows/ci.yml/badge.svg)](https://github.com/modelhub-solutions/multitenancy-js/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)

**Claim-based multi-tenancy for Prisma ORM 8.**
Middleware that scopes reads and writes on the models you list to the signed-in user's tenant. Platform admins can
see every tenant.

> **Experimental.** Prisma ORM 8 is a release candidate, and Prisma promises no compatibility between release
> candidates. This version is built and tested against `@prisma/orm-postgres` **8.0.0-rc.28**, and lists that exact
> version as a peer dependency, as Prisma asks of extensions until 8.0. Expect a new version for each release
> candidate. For Prisma 7, use [`@modelhub-solutions/multitenancy`](https://www.npmjs.com/package/@modelhub-solutions/multitenancy)'s
> Prisma Client extension instead.

Prisma ORM 8 removes `$extends`, so the Prisma 7 extension can't run on it. This package does the same job as
Prisma 8 middleware. The tenant still comes from
[`@modelhub-solutions/multitenancy`](https://github.com/modelhub-solutions/multitenancy-js#readme): its Express
middleware reads the tenant from the user's token, and `runAsTenant(...)` sets it for jobs and scripts.

```
npm install @modelhub-solutions/prisma-orm-multitenancy @modelhub-solutions/multitenancy
```

Node.js 22.18 or later, PostgreSQL, Prisma ORM 8 (`@prisma/orm-postgres` 8.0.0-rc.28).

## Use it

Register the middleware where you create your client, in `src/prisma/db.ts`, and name the tenant-owned models:

```ts
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import { multiTenancy } from '@modelhub-solutions/prisma-orm-multitenancy';
import type { Contract } from './contract.d.js';
import contractJson from './contract.json' with { type: 'json' };

export const contract = contractFromJson<Contract>(contractJson);

export const db = postgres({
  contract,
  url: process.env['DATABASE_URL']!,
  middleware: [
    multiTenancy({
      contract,
      models: {
        Appointment: { subTenantField: 'subTenantId' }, // tenant field defaults to tenantId
        Invoice: { tenantField: 'practiceId' },
      },
    }),
  ],
});
```

`models` can also be a plain list, `['Appointment', 'Invoice']`, when every model uses a `tenantId` field. The
middleware reads each model's table, column names and column types from the contract, so `@@map` and `@map`
work without extra settings. Models you don't list, such as shared reference data, are left alone.

Then set the tenant per request with the Express middleware from `@modelhub-solutions/multitenancy`, or per job:

```ts
import { runAsTenant } from '@modelhub-solutions/multitenancy';

const appointments = await runAsTenant('northfield-vets', () => db.orm.public.Appointment.all());
```

## What it does

The middleware's `beforeCompile` hook gets each statement as a tree before Prisma turns it into SQL:

| Statement | What happens |
|---|---|
| Read (`.all()`, `.first()`, aggregates) | `tenantId = $n` is added to the WHERE of the table read, of every nested read (which is how `.include(...)` loads related rows), and to the ON clause of joined tables |
| Update, delete | `tenantId = $n` is added to the WHERE. An update that sets the tenant to another tenant throws `TenantMismatchError` |
| Create | Rows that don't name a tenant get the current one. A row for another tenant throws |
| Upsert on a tenant-owned model | Throws (see limits) |
| Raw SQL (`db.raw.sql`) | Throws, except for a platform admin |

- **No tenant means no rows.** Outside a tenant context, reads return nothing and creates throw.
- **Platform admins** (not impersonating) see and write every tenant. An impersonating admin is limited to that tenant.
- **Sub-tenants.** With `subTenantField`, users scoped to sub-tenants (for example branch staff) see and change only
  their sub-tenants' rows. Add `includeTenantWide: true` to also show them rows with no sub-tenant.
- The tenant id is always a bound parameter, never part of the SQL text.

Rows loaded with `.include(...)` are filtered too, which the Prisma 7 extension can't do.

## Limits

- **Upserts on tenant-owned models are refused.** Prisma 8 turns an upsert into `INSERT ... ON CONFLICT DO UPDATE`,
  and the update branch can't be given a WHERE, so it can't be kept inside the tenant: the conflicting row could
  belong to another tenant. Read the row first, then create or update it. Upserts on models you don't list work.
- **PostgreSQL only.** Prisma 8's other SQL databases are Early Access.
- **Subqueries you write inside an update's or delete's own WHERE** aren't filtered. ORM calls don't produce them.
- **Not a replacement for database security.** For defence in depth, add PostgreSQL row-level security as a
  second layer; Prisma 8 migrations can create the policies.

## Development

`npm test` emits the test contract and runs the tests against an in-memory PostgreSQL ([PGlite](https://pglite.dev)),
so no database install is needed. `npm run check-pins` checks the exact Prisma versions.

## Licence

MIT © ModelHub Solutions Ltd
