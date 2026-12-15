// Starts an in-memory PostgreSQL (PGlite) and creates the tables with Prisma 8's own `prisma db init`.
// The CLI must run asynchronously: PGlite answers on this process's event loop, so a blocking call would deadlock.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DATABASE_URL, startServer } from './pg-server.js';

export default async function setup() {
  const stop = await startServer();
  await promisify(execFile)('npx', ['prisma', 'db', 'init', '--yes'], {
    env: { ...process.env, DATABASE_URL, CHECKPOINT_DISABLE: '1', DO_NOT_TRACK: '1' },
    shell: true,
    timeout: 120000,
  });
  return stop;
}
