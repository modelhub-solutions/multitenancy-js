import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from '@prisma/orm-postgres/runtime';
import { all } from '@prisma/orm-postgres/orm-client';
import {
  platformAdminContext,
  runAsPlatformAdmin,
  runAsTenant,
  runWithTenantContext,
  TenantMismatchError,
} from '@modelhub-solutions/multitenancy';
import { multiTenancy } from '../src/index.js';
import { contract, DATABASE_URL, LEEDS, NORTHFIELD, plainClient, RIVERSIDE, YORK } from './db.js';

const base = plainClient();
const sqlSeen: string[] = [];
const db = postgres({
  contract,
  url: DATABASE_URL,
  middleware: [
    multiTenancy({
      contract,
      models: {
        Appointment: { subTenantField: 'subTenantId' },
        Vet: {},
        Invoice: { tenantField: 'practice' },
      },
    }),
    { name: 'sql-log', familyId: 'sql', async beforeEncode(plan) { sqlSeen.push(plan.sql); } },
  ],
});
// The ORM is typed per model; these tests use it loosely to keep the cases short.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const raw = base.orm.public as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const orm = db.orm.public as any;

beforeEach(async () => {
  await raw.Appointment.where(all()).deleteAll();
  await raw.Vet.where(all()).deleteAll();
  await raw.Invoice.where(all()).deleteAll();
  await raw.Breed.where(all()).deleteAll();
  const northVet = (await raw.Vet.create({ tenantId: NORTHFIELD, name: 'Dr North' })).id;
  const riverVet = (await raw.Vet.create({ tenantId: RIVERSIDE, name: 'Dr River' })).id;
  await raw.Appointment.createAll([
    { tenantId: NORTHFIELD, subTenantId: LEEDS, petName: 'Biscuit', vetId: northVet },
    { tenantId: NORTHFIELD, subTenantId: YORK, petName: 'Pepper', vetId: northVet },
    { tenantId: NORTHFIELD, petName: 'Group-wide' },
    { tenantId: RIVERSIDE, petName: 'Rolo', vetId: riverVet },
    // A bad link: Riverside's appointment points at Northfield's vet. `.include` must not leak it to Northfield.
    { tenantId: RIVERSIDE, petName: 'Leaky', vetId: northVet },
  ]);
  await raw.Invoice.createAll([
    { practice: NORTHFIELD, number: 'N-1', amount: 100 },
    { practice: RIVERSIDE, number: 'R-1', amount: 200 },
  ]);
  await raw.Breed.create({ name: 'Beagle' });
  sqlSeen.length = 0;
});

afterAll(async () => {
  await db.close();
  await base.close();
});

const names = (rows: { petName: string }[]) => rows.map((r) => r.petName).sort();
const count = async () => Number((await orm.Appointment.aggregate((a: any) => ({ n: a.count() }))).n);

describe('reads', () => {
  it('adds the forgotten tenant filter', async () => {
    const rows = await runAsTenant(NORTHFIELD, () => orm.Appointment.all());
    expect(names(rows)).toEqual(['Biscuit', 'Group-wide', 'Pepper']);
  });

  it("keeps the caller's own conditions", async () => {
    expect(await runAsTenant(NORTHFIELD, () => orm.Appointment.where({ petName: 'Rolo' }).all())).toEqual([]);
    const own = await runAsTenant(NORTHFIELD, () => orm.Appointment.where({ petName: 'Biscuit' }).all());
    expect(names(own)).toEqual(['Biscuit']);
  });

  it('returns nothing when there is no tenant', async () => {
    expect(await orm.Appointment.all()).toEqual([]);
    expect(await count()).toBe(0);
  });

  it('filters aggregates', async () => {
    expect(await runAsTenant(RIVERSIDE, count)).toBe(2);
  });

  it('shows a platform admin every tenant', async () => {
    expect(await runAsPlatformAdmin(count)).toBe(5);
  });

  it('limits an impersonating admin to that tenant', async () => {
    const impersonating = {
      ...platformAdminContext(),
      tenantId: RIVERSIDE,
      hasTenant: true,
      isPlatformAdmin: false,
      isImpersonating: true,
    };
    const rows = await runWithTenantContext(impersonating, () => orm.Appointment.all());
    expect(names(rows)).toEqual(['Leaky', 'Rolo']);
  });

  it('leaves shared tables alone', async () => {
    expect((await orm.Breed.all()).map((b: { name: string }) => b.name)).toEqual(['Beagle']);
  });

  it('filters related rows loaded with include', async () => {
    const vets = await runAsTenant(NORTHFIELD, () => orm.Vet.include('appointments').all());
    expect(vets).toHaveLength(1);
    expect(names(vets[0].appointments)).toEqual(['Biscuit', 'Pepper']);
  });

  it('filters inside a transaction', async () => {
    const rows = await runAsTenant(RIVERSIDE, () =>
      db.transaction(async (tx) => (tx.orm.public as any).Appointment.all()),
    );
    expect(names(rows)).toEqual(['Leaky', 'Rolo']);
  });

  it('sends the tenant as a bound parameter, never in the SQL text', async () => {
    await runAsTenant(NORTHFIELD, () => orm.Appointment.all());
    expect(sqlSeen.join('\n')).not.toContain(NORTHFIELD);
    expect(sqlSeen.join('\n')).toMatch(/"Appointment"\."tenantId" = \$\d/);
  });
});

describe('table and column names from the contract', () => {
  it('filters a model whose table and tenant column are mapped', async () => {
    const rows = await runAsTenant(RIVERSIDE, () => orm.Invoice.all());
    expect(rows.map((r: { number: string }) => r.number)).toEqual(['R-1']);
    expect(sqlSeen.join('\n')).toMatch(/"invoices"\."practice_id" = \$\d/);
  });

  it('stamps the mapped tenant column', async () => {
    const row = await runAsTenant(NORTHFIELD, () => orm.Invoice.create({ number: 'N-2', amount: 5 }));
    expect(row.practice).toBe(NORTHFIELD);
  });

  it('rejects a model or field that is not in the contract', () => {
    expect(() => multiTenancy({ contract, models: ['Nope'] })).toThrow(/not in the contract/);
    expect(() => multiTenancy({ contract, models: { Vet: { tenantField: 'nope' } } })).toThrow(/no field nope/);
    expect(() => multiTenancy({ contract, models: [] })).toThrow(/at least one/);
    expect(() => multiTenancy({ contract: {}, models: ['Vet'] })).toThrow(/contract/);
  });
});

describe('sub-tenants', () => {
  it('limits a sub-tenant-scoped user to their own sub-tenants', async () => {
    const rows = await runAsTenant(NORTHFIELD, () => orm.Appointment.all(), [LEEDS]);
    expect(names(rows)).toEqual(['Biscuit']);
  });

  it('can include rows that belong to the whole tenant', async () => {
    const withWide = postgres({
      contract,
      url: DATABASE_URL,
      middleware: [multiTenancy({ contract, models: { Appointment: { subTenantField: 'subTenantId', includeTenantWide: true } } })],
    });
    try {
      const rows = await runAsTenant(NORTHFIELD, () => (withWide.orm.public as any).Appointment.all(), [LEEDS]);
      expect(names(rows)).toEqual(['Biscuit', 'Group-wide']);
    } finally {
      await withWide.close();
    }
  });

  it("doesn't let a sub-tenant user update another sub-tenant's rows", async () => {
    const rows = await runAsTenant(NORTHFIELD, () => orm.Appointment.where(all()).updateAll({ petName: 'Renamed' }), [YORK]);
    expect(rows).toHaveLength(1);
    expect(names(await raw.Appointment.where({ tenantId: NORTHFIELD }).all())).toEqual(['Biscuit', 'Group-wide', 'Renamed']);
  });

  it('leaves tenant-wide users unscoped', async () => {
    expect(await runAsTenant(NORTHFIELD, count)).toBe(3);
  });
});

describe('creates', () => {
  it('stamps the current tenant', async () => {
    const row = await runAsTenant(RIVERSIDE, () => orm.Appointment.create({ petName: 'Nala' }));
    expect(row.tenantId).toBe(RIVERSIDE);
  });

  it('stamps every row of createAll', async () => {
    const rows = await runAsTenant(RIVERSIDE, () => orm.Appointment.createAll([{ petName: 'A' }, { petName: 'B' }]));
    expect(rows.map((r: { tenantId: string }) => r.tenantId)).toEqual([RIVERSIDE, RIVERSIDE]);
  });

  it('accepts a row that names the current tenant', async () => {
    const row = await runAsTenant(RIVERSIDE, () => orm.Appointment.create({ tenantId: RIVERSIDE, petName: 'Explicit' }));
    expect(row.tenantId).toBe(RIVERSIDE);
  });

  it('refuses a row for another tenant', async () => {
    await expect(
      runAsTenant(RIVERSIDE, () => orm.Appointment.create({ tenantId: NORTHFIELD, petName: 'Sneaky' })),
    ).rejects.toBeInstanceOf(TenantMismatchError);
    expect(await runAsPlatformAdmin(count)).toBe(5);
  });

  it('refuses a create with no tenant', async () => {
    await expect(orm.Appointment.create({ petName: 'Orphan' })).rejects.toBeInstanceOf(TenantMismatchError);
  });

  it('lets a platform admin create for any tenant', async () => {
    const row = await runAsPlatformAdmin(() => orm.Appointment.create({ tenantId: NORTHFIELD, petName: 'Admin' }));
    expect(row.tenantId).toBe(NORTHFIELD);
  });
});

describe('updates and deletes', () => {
  it("can't update another tenant's row, even by id", async () => {
    const rolo = (await raw.Appointment.where({ petName: 'Rolo' }).first()).id;
    const result = await runAsTenant(NORTHFIELD, () => orm.Appointment.where({ id: rolo }).updateFirst({ petName: 'Hacked' }));
    expect(result).toBeNull();
    expect((await raw.Appointment.where({ id: rolo }).first()).petName).toBe('Rolo');
  });

  it('limits updateAll to the tenant', async () => {
    const rows = await runAsTenant(NORTHFIELD, () => orm.Appointment.where(all()).updateAll({ petName: 'Renamed' }));
    expect(rows).toHaveLength(3);
    expect(names(await raw.Appointment.where({ tenantId: RIVERSIDE }).all())).toEqual(['Leaky', 'Rolo']);
  });

  it('refuses moving a row to another tenant', async () => {
    await expect(
      runAsTenant(NORTHFIELD, () => orm.Appointment.where({ petName: 'Biscuit' }).updateFirst({ tenantId: RIVERSIDE })),
    ).rejects.toBeInstanceOf(TenantMismatchError);
  });

  it('limits deleteAll to the tenant', async () => {
    await runAsTenant(RIVERSIDE, () => orm.Appointment.where(all()).deleteAll());
    expect(await runAsPlatformAdmin(count)).toBe(3);
  });

  it("can't delete another tenant's row by id", async () => {
    const biscuit = (await raw.Appointment.where({ petName: 'Biscuit' }).first()).id;
    await runAsTenant(RIVERSIDE, () => orm.Appointment.where({ id: biscuit }).deleteFirst());
    expect(await raw.Appointment.where({ id: biscuit }).first()).not.toBeNull();
  });
});

describe('upserts and raw SQL', () => {
  it('refuses an upsert on a tenant-owned table', async () => {
    await expect(
      runAsTenant(NORTHFIELD, () =>
        orm.Appointment.where({ id: 1 }).upsert({ create: { petName: 'X' }, update: { petName: 'Y' } }),
      ),
    ).rejects.toBeInstanceOf(TenantMismatchError);
  });

  it('allows an upsert on a shared table', async () => {
    const breed = await runAsTenant(NORTHFIELD, () =>
      orm.Breed.where({ name: 'Collie' }).upsert({ create: { name: 'Collie' }, update: { name: 'Collie' } }),
    );
    expect(breed.name).toBe('Collie');
  });

  it('refuses raw SQL for a tenant user', async () => {
    const plan = (db as any).raw.sql`SELECT "petName" FROM "Appointment"`.returnsRow({ petName: 'pg/text@1' }).build();
    await expect(runAsTenant(NORTHFIELD, () => db.query(plan))).rejects.toBeInstanceOf(TenantMismatchError);
  });

  it('allows raw SQL for a platform admin', async () => {
    const plan = (db as any).raw.sql`SELECT "petName" FROM "Appointment"`.returnsRow({ petName: 'pg/text@1' }).build();
    expect(await runAsPlatformAdmin(() => db.query(plan))).toHaveLength(5);
  });
});
