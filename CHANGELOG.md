# Changelog

## 0.1.1

- Published from GitHub Actions with npm Trusted Publishing, so this version and later ones carry a provenance statement that links each one to the commit and workflow run that built it. No code changes.

## 0.1.0

First release: a Node.js port of [ModelHub.MultiTenancy](https://github.com/modelhub-solutions/ModelHub.MultiTenancy) for .NET.

- Tenant resolution from token claims, with sub-tenants, platform admins and audited impersonation.
- Connect-style middleware for Express 4 and 5.
- A tenant context that follows the request through every `await` (AsyncLocalStorage).
- A Prisma 7 Client extension: tenant filters on reads, updates and deletes; tenant stamping and cross-tenant checks on creates, updates and upserts.
