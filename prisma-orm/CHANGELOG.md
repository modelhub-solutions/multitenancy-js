# Changelog

## 0.1.1

- The README and npm description now say that tenant scoping covers the models you list in `models`, and that
  platform admins see every tenant. No code changes.

## 0.1.0 (experimental)

First release, for Prisma ORM 8 release candidate `@prisma/orm-postgres` 8.0.0-rc.28 (PostgreSQL).

- `multiTenancy({ contract, models })`: Prisma 8 middleware that filters reads, updates and deletes to the current
  tenant, including rows loaded with `.include(...)` and joined tables, and stamps the tenant on creates.
- Refuses writes that name another tenant, upserts on tenant-owned models, and raw SQL for non-admins.
- Optional sub-tenant scoping per model (`subTenantField`, `includeTenantWide`).
- Reads table names, column names and column types from the contract, so `@@map` and `@map` work.
- Uses the tenant context of `@modelhub-solutions/multitenancy`.
