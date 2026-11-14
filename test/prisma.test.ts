import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  platformAdminContext,
  runAsPlatformAdmin,
  runAsTenant,
  runWithTenantContext,
  TenantMismatchError,
} from '../src/index.js';
import { visibleToSubTenants } from '../src/prisma.js';
import { LEEDS, NORTHFIELD, openDb, RIVERSIDE, YORK } from './db.js';

let h: ReturnType<typeof openDb>;

beforeEach(async () => {
  h = openDb();
  // Seed through the plain client, which has no tenant rules.
  await h.base.appointment.createMany({
    data: [
      { tenantId: NORTHFIELD, subTenantId: LEEDS, petName: 'Biscuit' },
      { tenantId: NORTHFIELD, subTenantId: YORK, petName: 'Pepper' },
      { tenantId: NORTHFIELD, subTenantId: null, petName: 'Group-wide' },
      { tenantId: RIVERSIDE, subTenantId: null, petName: 'Rolo' },
    ],
  });
  await h.base.breed.create({ data: { name: 'Beagle' } });
});

afterEach(async () => {
  await h.close();
});

const names = (rows: { petName: string }[]) => rows.map((r) => r.petName).sort();

describe('reads', () => {
  it('adds the forgotten tenant filter', async () => {
    const rows = await runAsTenant(NORTHFIELD, () => h.db.appointment.findMany());
    expect(names(rows)).toEqual(['Biscuit', 'Group-wide', 'Pepper']);
  });

  it('keeps the caller’s own conditions', async () => {
    const rows = await runAsTenant(NORTHFIELD, () =>
      h.db.appointment.findMany({ where: { OR: [{ petName: 'Biscuit' }, { petName: 'Rolo' }] } }),
    );
    expect(names(rows)).toEqual(['Biscuit']);
  });

  it('returns nothing when there is no tenant', async () => {
    expect(await h.db.appointment.findMany()).toEqual([]);
    expect(await h.db.appointment.count()).toBe(0);
  });

  it('shows a platform admin every tenant', async () => {
    expect(await runAsPlatformAdmin(() => h.db.appointment.count())).toBe(4);
  });

  it('limits an impersonating admin to that tenant', async () => {
    const impersonating = { ...platformAdminContext(), tenantId: RIVERSIDE, hasTenant: true, isPlatformAdmin: false, isImpersonating: true };
    const rows = await runWithTenantContext(impersonating, () => h.db.appointment.findMany());
    expect(names(rows)).toEqual(['Rolo']);
  });

  it('filters findUnique, so another tenant’s row is invisible', async () => {
    const rolo = await h.base.appointment.findFirstOrThrow({ where: { petName: 'Rolo' } });
    expect(await runAsTenant(NORTHFIELD, () => h.db.appointment.findUnique({ where: { id: rolo.id } }))).toBeNull();
    expect(await runAsTenant(RIVERSIDE, () => h.db.appointment.findUnique({ where: { id: rolo.id } }))).not.toBeNull();
  });

  it('filters count, aggregate and groupBy', async () => {
    await runAsTenant(NORTHFIELD, async () => {
      expect(await h.db.appointment.count()).toBe(3);
      expect((await h.db.appointment.aggregate({ _count: { _all: true } }))._count._all).toBe(3);
      const groups = await h.db.appointment.groupBy({ by: ['tenantId'], _count: { _all: true } });
      expect(groups).toEqual([{ tenantId: NORTHFIELD, _count: { _all: 3 } }]);
    });
  });

  it('leaves models that are not tenant-owned alone', async () => {
    expect(await h.db.breed.count()).toBe(1);
  });
});

describe('writes', () => {
  it('stamps the current tenant on new rows', async () => {
    const row = await runAsTenant(NORTHFIELD, () => h.db.appointment.create({ data: { petName: 'Mochi' } as never }));
    expect(row.tenantId).toBe(NORTHFIELD);
  });

  it('refuses a row for another tenant (the faulty import)', async () => {
    await expect(
      runAsTenant(NORTHFIELD, () => h.db.appointment.create({ data: { tenantId: RIVERSIDE, petName: 'Biscuit' } })),
    ).rejects.toThrow(new TenantMismatchError('Cannot add Appointment: it belongs to a different tenant.'));
    expect(await h.base.appointment.count()).toBe(4);
  });

  it('stamps and checks every row of createMany', async () => {
    await runAsTenant(NORTHFIELD, () =>
      h.db.appointment.createMany({ data: [{ petName: 'A' }, { petName: 'B', tenantId: NORTHFIELD }] as never }),
    );
    expect(await h.base.appointment.count({ where: { tenantId: NORTHFIELD } })).toBe(5);
    await expect(
      runAsTenant(NORTHFIELD, () =>
        h.db.appointment.createMany({ data: [{ petName: 'C' }, { petName: 'D', tenantId: RIVERSIDE }] as never }),
      ),
    ).rejects.toThrow(TenantMismatchError);
  });

  it('needs an explicit tenant when there is none to stamp', async () => {
    await expect(h.db.appointment.create({ data: { petName: 'Orphan' } as never })).rejects.toThrow(
      'there is no current tenant',
    );
    await expect(runAsPlatformAdmin(() => h.db.appointment.create({ data: { petName: 'Orphan' } as never }))).rejects.toThrow(
      TenantMismatchError,
    );
    const row = await runAsPlatformAdmin(() =>
      h.db.appointment.create({ data: { tenantId: RIVERSIDE, petName: 'Seeded by support' } }),
    );
    expect(row.tenantId).toBe(RIVERSIDE);
  });

  it('can’t update another tenant’s row: it is reported as not found', async () => {
    const rolo = await h.base.appointment.findFirstOrThrow({ where: { petName: 'Rolo' } });
    await expect(
      runAsTenant(NORTHFIELD, () => h.db.appointment.update({ where: { id: rolo.id }, data: { petName: 'Hacked' } })),
    ).rejects.toMatchObject({ code: 'P2025' });
    expect((await h.base.appointment.findUniqueOrThrow({ where: { id: rolo.id } })).petName).toBe('Rolo');
  });

  it('limits updateMany and deleteMany to the tenant', async () => {
    await runAsTenant(NORTHFIELD, async () => {
      expect((await h.db.appointment.updateMany({ data: { petName: 'Renamed' } })).count).toBe(3);
      expect((await h.db.appointment.deleteMany()).count).toBe(3);
    });
    expect(names(await h.base.appointment.findMany())).toEqual(['Rolo']);
  });

  it('refuses to move a row to another tenant', async () => {
    const biscuit = await h.base.appointment.findFirstOrThrow({ where: { petName: 'Biscuit' } });
    await expect(
      runAsTenant(NORTHFIELD, () => h.db.appointment.update({ where: { id: biscuit.id }, data: { tenantId: RIVERSIDE } })),
    ).rejects.toThrow('Cannot move Appointment to another tenant.');
    await expect(
      runAsTenant(NORTHFIELD, () =>
        h.db.appointment.updateMany({ data: { tenantId: { set: RIVERSIDE } } }),
      ),
    ).rejects.toThrow(TenantMismatchError);
  });

  it('can’t delete another tenant’s row', async () => {
    const rolo = await h.base.appointment.findFirstOrThrow({ where: { petName: 'Rolo' } });
    await expect(runAsTenant(NORTHFIELD, () => h.db.appointment.delete({ where: { id: rolo.id } }))).rejects.toMatchObject({
      code: 'P2025',
    });
    expect(await h.base.appointment.count()).toBe(4);
  });

  it('upserts inside the tenant only', async () => {
    const created = await runAsTenant(NORTHFIELD, () =>
      h.db.invoice.upsert({
        where: { practice_number: { practice: NORTHFIELD, number: 'INV-1' } },
        create: { number: 'INV-1', amount: 100 } as never,
        update: { amount: 150 },
      }),
    );
    expect(created.practice).toBe(NORTHFIELD);
    await expect(
      runAsTenant(NORTHFIELD, () =>
        h.db.invoice.upsert({
          where: { practice_number: { practice: NORTHFIELD, number: 'INV-1' } },
          create: { number: 'INV-1', amount: 100 } as never,
          update: { practice: RIVERSIDE },
        }),
      ),
    ).rejects.toThrow('Cannot move Invoice to another tenant.');
  });

  it('uses a custom tenant field', async () => {
    await runAsTenant(RIVERSIDE, () => h.db.invoice.create({ data: { number: 'R-1', amount: 5 } as never }));
    expect(await runAsTenant(NORTHFIELD, () => h.db.invoice.count())).toBe(0);
    expect(await runAsTenant(RIVERSIDE, () => h.db.invoice.count())).toBe(1);
  });
});

describe('visibleToSubTenants', () => {
  it('limits a receptionist to their clinics', async () => {
    await runAsTenant(
      NORTHFIELD,
      async () => {
        const context = (await import('../src/index.js')).getTenantContext();
        expect(names(await h.db.appointment.findMany({ where: visibleToSubTenants(context) }))).toEqual(['Pepper']);
        expect(
          names(await h.db.appointment.findMany({ where: visibleToSubTenants(context, { includeTenantWide: true }) })),
        ).toEqual(['Group-wide', 'Pepper']);
      },
      [YORK],
    );
  });

  it('changes nothing for an unscoped user', async () => {
    const rows = await runAsTenant(NORTHFIELD, async () =>
      h.db.appointment.findMany({ where: visibleToSubTenants((await import('../src/index.js')).getTenantContext()) }),
    );
    expect(rows).toHaveLength(3);
  });
});
