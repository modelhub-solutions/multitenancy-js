// Used by the test suite only: the library itself doesn't own a schema.
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'test/prisma/schema.prisma',
  datasource: { url: process.env.DATABASE_URL ?? 'file:./test/prisma/test.db' },
});
