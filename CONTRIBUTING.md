# Contributing

Thanks for helping. Small, focused pull requests are easiest to review.

1. Before starting larger work, open an issue describing the change, or comment on an existing one.
2. Fork the repo, create a branch, and make the change with tests.
3. Run `npm ci` and then `npm test`. The suite runs against SQLite through Prisma, on Node.js 22 and 24.
4. Run `npm run typecheck` and `npm run build`.
5. Open a pull request that links the issue (`Closes #123`).

Issues labelled **good first issue** are scoped for a first contribution.

## Ground rules

- Tenant isolation is the whole point, so every change to the Prisma extension needs a test showing that one tenant still can't read or write another tenant's rows.
- Fail closed: with no tenant, queries match nothing. Don't add defaults that widen access.
- Keep the public API small. New options need a sensible, safe default.
- Be kind. We follow the [Contributor Covenant](https://www.contributor-covenant.org/version/2/1/code_of_conduct/).
