# @modelhub-solutions/multitenancy

[![npm](https://img.shields.io/npm/v/@modelhub-solutions/multitenancy?logo=npm)](https://www.npmjs.com/package/@modelhub-solutions/multitenancy)
[![CI](https://github.com/modelhub-solutions/multitenancy-js/actions/workflows/ci.yml/badge.svg)](https://github.com/modelhub-solutions/multitenancy-js/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22%20%7C%2024-5FA04E?logo=nodedotjs)](https://nodejs.org/)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)

**Claim-based multi-tenancy for Node.js and Prisma.**
The tenant comes from the signed-in user's token, and one Prisma Client extension keeps every query and every write inside that tenant.

This is the Node.js port of [ModelHub.MultiTenancy](https://github.com/modelhub-solutions/ModelHub.MultiTenancy) for .NET, which was extracted from [StrideWell](https://stridewell.app), a multi-tenant SaaS platform for gyms and coaches.

Listed on Prisma's [community extensions](https://www.prisma.io/docs/orm/v7/prisma-client/client-extensions/extension-examples) page.

```
npm install @modelhub-solutions/multitenancy
```

Node.js 22 or later. The Prisma extension needs Prisma 7. Written in TypeScript; ships ESM with type definitions.

**Using Prisma ORM 8?** Prisma 8 removes `$extends`, so use [`@modelhub-solutions/prisma-orm-multitenancy`](prisma-orm#readme) (experimental) with this package: the same tenant rules as Prisma 8 middleware.

## What you get

- **No tenant store to configure.** The tenant id is a claim in the user's token.
- **Two levels: tenant → sub-tenant** (company → branch, school → class). Branch staff see only their branches; tenant admins see everything.
- **Audited platform-admin impersonation.** A support admin sends `X-Tenant-Id` to act as one tenant. Their cross-tenant bypass is switched off for that request, and it is logged. Anyone else sending the header is ignored and logged.
- **Write protection, not just read filtering.** New rows get the tenant stamped automatically. Creates, updates and upserts that name another tenant throw `TenantMismatchError`.
- **Safe defaults.** No tenant means no tenant rows. A malformed claim is treated as no tenant.

## Example: a veterinary practice SaaS

VetDesk sells practice-management software to groups of vet clinics. Each practice group is a **tenant** and each clinic is a **sub-tenant**. All customers share one database.

```prisma
model Appointment {
  id          Int      @id @default(autoincrement())
  tenantId    String   // the practice group
  subTenantId String?  // the clinic
  petName     String
  startsAt    DateTime

  @@index([tenantId])
}
```

```ts
import express from 'express';
import { tenantMiddleware } from '@modelhub-solutions/multitenancy';
import { multiTenancy } from '@modelhub-solutions/multitenancy/prisma';

export const db = new PrismaClient({ adapter }).$extends(multiTenancy({ models: ['Appointment'] }));

app.use(yourJwtMiddleware); // sets req.auth (express-jwt, express-oauth2-jwt-bearer) or req.user (Passport)
app.use(
  tenantMiddleware({
    platformAdminRoles: ['vetdesk_support'],
    tenantAdminRoles: ['practice_manager'],
    subTenantScopedRoles: ['receptionist'],
  }),
);
```

**1. The forgotten filter.** A developer adds a "today's appointments" endpoint and forgets to filter by practice:

```ts
app.get('/appointments/today', async (req, res) => {
  res.json(await db.appointment.findMany({ where: { startsAt: { gte: startOfToday() } } }));
});
```

Without tenant filtering, Northfield's staff would see Riverside's clients and pets. With the extension, Prisma adds `tenantId = <Northfield>` to the query, so Northfield gets Northfield's appointments only. Nobody has to remember the filter.

**2. The York receptionist.** The receptionist's token says tenant Northfield, role `receptionist`, sub-tenant York:

```ts
import { getTenantContext } from '@modelhub-solutions/multitenancy';
import { visibleToSubTenants } from '@modelhub-solutions/multitenancy/prisma';

const appointments = await db.appointment.findMany({ where: visibleToSubTenants(getTenantContext()) });
```

They see York's diary only. Northfield's practice manager runs the same code and sees Leeds and York.

**3. The faulty import.** A CSV import running as Northfield picks up a row with Riverside's tenant id:

```ts
await db.appointment.create({ data: { tenantId: riversideId, petName: 'Biscuit', startsAt } });
// TenantMismatchError: Cannot add Appointment: it belongs to a different tenant.
```

The write is refused before anything reaches the database. Rows created without a `tenantId` are stamped with Northfield's automatically.

**4. The support engineer.** A VetDesk engineer (`vetdesk_support`) investigates a Northfield ticket:

```http
GET /appointments/today
Authorization: Bearer <support engineer's token>
X-Tenant-Id: <Northfield's tenant id>
```

For this request they see exactly what Northfield sees, and nothing from other practices, because the cross-tenant bypass is switched off while impersonating. The log records it:

```
[multitenancy] Platform admin support-7 is acting as tenant 3f2a…c91e on /appointments/today.
```

## How it works

1. **`tenantMiddleware`** reads the verified claims, works out the tenant, and runs the rest of the request inside a tenant context. The context follows every `await`, using Node's `AsyncLocalStorage`. It is also on `req.tenant`.
2. **`multiTenancy()`** is a Prisma Client extension. Before each operation on a tenant-owned model, it reads the current context and:
   - adds `tenantId = <current tenant>` to the `where` of reads, updates and deletes;
   - stamps the tenant on creates, and refuses a create, update or upsert that names a different tenant.

| Who | Reads, updates, deletes | Creates |
|---|---|---|
| Tenant user | Their tenant's rows only | Stamped with their tenant; another tenant's id throws |
| Impersonating platform admin | The impersonated tenant's rows only | As the impersonated tenant |
| Platform admin (not impersonating) | Every tenant | Must set `tenantId` explicitly |
| No tenant (anonymous, bad claim) | Nothing | Throws |

Updating or deleting another tenant's row by its id fails with Prisma's usual "record not found" error (`P2025`). To the caller, the row doesn't exist, so the API doesn't reveal that it does.

## Quick start

### 1. Resolve the tenant on each request

```ts
app.use(
  tenantMiddleware({
    tenantIdClaim: 'tenant_id', // default
    platformAdminRoles: ['platform_admin'],
    tenantAdminRoles: ['tenant_admin'],
    subTenantScopedRoles: ['branch_manager'],
  }),
);

app.get('/me', (req, res) => res.json(getTenantContext()));
```

Not on Express? Call `resolveTenantContext({ claims, headers, path }, options)` yourself, then run the request handler inside `runWithTenantContext(context, handler)`.

### 2. Add the Prisma extension

```ts
import { multiTenancy } from '@modelhub-solutions/multitenancy/prisma';

export const db = new PrismaClient({ adapter }).$extends(
  multiTenancy({
    models: {
      Appointment: {},                     // field: tenantId
      Invoice: { tenantField: 'practiceId' },
    },
  }),
);
```

Use the extended client (`db`) everywhere in request code. Keep the plain client for migrations and seeding only.

### 3. Background jobs

There is no request in a job, so set the tenant yourself:

```ts
import { runAsTenant, runAsPlatformAdmin } from '@modelhub-solutions/multitenancy';

await runAsTenant(tenantId, () => sendReminders(db));
await runAsPlatformAdmin(() => db.appointment.deleteMany({ where: { startsAt: { lt: cutoff } } }));
```

A context can only be set once. Starting work for a different tenant inside an active context throws, so one tenant's job can't silently switch to another.

## Limitations

- **Top-level operations only.** Prisma extensions see the operation you call, not the relations it loads or writes:
  - Rows loaded through `include` or `select` aren't filtered. Load tenant-owned data from the model itself, or filter the relation explicitly.
  - Nested writes (`create: { children: { create: [...] } }`) aren't stamped. Create tenant rows at the top level, or set `tenantId` yourself.
- **Raw SQL isn't filtered.** `$queryRaw`, `$executeRaw` and other database clients bypass the extension, so filter by tenant yourself.
- **Use the scalar field.** Set the tenant with `tenantId`, not with a `tenant: { connect: ... }` relation.
- **Shared database, shared schema.** This library is for row-level tenancy. It doesn't switch databases or schemas per tenant.

## Options

| Option | Default | Meaning |
|---|---|---|
| `tenantIdClaim` | `tenant_id` | Claim holding the tenant id |
| `subTenantIdClaim` | `sub_tenant_id` | Claim (a string or an array) holding sub-tenant ids |
| `platformAdminClaim` | `is_platform_admin` | Claim that marks a platform admin when `true`; `null` to disable |
| `platformAdminRoles` | none | Roles with the cross-tenant bypass |
| `tenantAdminRoles` | none | Roles that see the whole tenant |
| `subTenantScopedRoles` | none | Roles limited to the sub-tenants in their token |
| `impersonationHeader` | `x-tenant-id` | Header a platform admin sends to act as one tenant; `null` to disable |
| `getRoles` | `roles` or `role` claim | Reads the user's roles from the claims |
| `getUserId` | `sub` claim | Reads the user id for log messages |
| `isValidId` | a non-zero UUID | Decides whether a tenant or sub-tenant id is well formed |
| `log` | the console | Receives audit messages: `(level, message, data)` |
| `getClaims` (middleware) | `req.auth.payload`, `req.auth`, `req.user` | Reads the verified claims from the request |

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). The test suite runs on Node.js 22 and 24, against SQLite through Prisma.

## Licence

MIT © ModelHub Solutions Ltd
