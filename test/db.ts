import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from './generated/prisma/client.js';
import { multiTenancy } from '../src/prisma.js';

const schemaSql = readFileSync(new URL('./prisma/schema.sql', import.meta.url), 'utf8');

/** A fresh SQLite database with the test schema, plus a tenant-aware client over it. */
export function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'mh-mt-'));
  const file = join(dir, 'test.db');
  const raw = new Database(file);
  raw.exec(schemaSql);
  raw.close();

  const base = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  const db = base.$extends(
    multiTenancy({ models: { Appointment: {}, Invoice: { tenantField: 'practice' } } }),
  );
  return {
    base,
    db,
    async close() {
      await base.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const NORTHFIELD = '3f2a6b1e-8c4d-4e7a-9b0c-1d2e3f4a5b6c';
export const RIVERSIDE = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
export const LEEDS = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
export const YORK = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
