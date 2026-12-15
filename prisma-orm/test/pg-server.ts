// An in-memory PostgreSQL (PGlite) on a local port, so the prototype runs without a database install.
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

export const PORT = 55432;
export const DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres?sslmode=disable`;

export async function startServer(): Promise<() => Promise<void>> {
  const pg = await PGlite.create();
  const server = new PGLiteSocketServer({ db: pg, host: '127.0.0.1', port: PORT, maxConnections: 20 });
  await server.start();
  return async () => {
    await server.stop();
    await pg.close();
  };
}

