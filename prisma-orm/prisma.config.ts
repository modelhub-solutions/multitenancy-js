// Prisma 8 config for this package's tests. `parent: false` stops the CLI from also reading the Prisma 7 config
// of @modelhub-solutions/multitenancy at the repository root.
import { defineConfig as ormConfig, postgres18, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  parent: false,
  orm: ormConfig({
    contract: {
      path: './test/prisma/contract.prisma',
      requiredCapabilities: [...postgres18, ...postgresDriver],
    },
    db: {
      // The tests start their own in-memory PostgreSQL on this port (test/pg-server.ts).
      connection: process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@127.0.0.1:55432/postgres?sslmode=disable',
    },
  }),
});
