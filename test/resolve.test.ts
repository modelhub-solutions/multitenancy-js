import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  ANONYMOUS,
  getTenantContext,
  resolveTenantContext,
  runAsTenant,
  runWithTenantContext,
  tenantContextFor,
  tenantMiddleware,
  TenantMismatchError,
  type MultiTenancyOptions,
  type TenantContext,
} from '../src/index.js';
import { LEEDS, NORTHFIELD, RIVERSIDE, YORK } from './db.js';

const options = (log = vi.fn()): MultiTenancyOptions => ({
  platformAdminRoles: ['vetdesk_support'],
  tenantAdminRoles: ['practice_manager'],
  subTenantScopedRoles: ['receptionist'],
  log,
});

describe('resolveTenantContext', () => {
  it('treats a request without claims as anonymous', () => {
    expect(resolveTenantContext({ claims: undefined }, options())).toBe(ANONYMOUS);
    expect(ANONYMOUS.hasTenant).toBe(false);
    expect(ANONYMOUS.isAuthenticated).toBe(false);
  });

  it('takes the tenant from the token', () => {
    const t = resolveTenantContext({ claims: { sub: 'u1', tenant_id: NORTHFIELD } }, options());
    expect(t.tenantId).toBe(NORTHFIELD);
    expect(t.isAuthenticated).toBe(true);
    expect(t.isPlatformAdmin).toBe(false);
    expect(t.userId).toBe('u1');
  });

  it.each([['not-a-guid'], ['00000000-0000-0000-0000-000000000000'], [''], [42]])(
    'treats a malformed tenant claim (%s) as no tenant',
    (value) => {
      const t = resolveTenantContext({ claims: { tenant_id: value } }, options());
      expect(t.hasTenant).toBe(false);
      expect(t.isAuthenticated).toBe(true);
    },
  );

  it('accepts other id formats with a custom check', () => {
    const t = resolveTenantContext({ claims: { tenant_id: 'org_42' } }, { isValidId: (id) => /^org_\d+$/.test(id) });
    expect(t.tenantId).toBe('org_42');
  });

  it('recognises a platform admin by role or by claim', () => {
    expect(resolveTenantContext({ claims: { roles: ['vetdesk_support'] } }, options()).isPlatformAdmin).toBe(true);
    expect(resolveTenantContext({ claims: { role: 'vetdesk_support' } }, options()).isPlatformAdmin).toBe(true);
    expect(resolveTenantContext({ claims: { is_platform_admin: true } }, options()).isPlatformAdmin).toBe(true);
    expect(resolveTenantContext({ claims: { is_platform_admin: 'TRUE' } }, options()).isPlatformAdmin).toBe(true);
    expect(
      resolveTenantContext({ claims: { is_platform_admin: true } }, { ...options(), platformAdminClaim: null })
        .isPlatformAdmin,
    ).toBe(false);
  });

  it('lets a platform admin act as one tenant, with the bypass off, and logs it', () => {
    const log = vi.fn();
    const t = resolveTenantContext(
      { claims: { sub: 'support-7', roles: ['vetdesk_support'] }, headers: { 'X-Tenant-Id': NORTHFIELD }, path: '/appointments' },
      options(log),
    );
    expect(t.tenantId).toBe(NORTHFIELD);
    expect(t.isPlatformAdmin).toBe(false);
    expect(t.isImpersonating).toBe(true);
    expect(log).toHaveBeenCalledWith(
      'info',
      `Platform admin support-7 is acting as tenant ${NORTHFIELD} on /appointments.`,
      expect.objectContaining({ userId: 'support-7', tenantId: NORTHFIELD }),
    );
  });

  it('ignores the header from anyone else, keeps their own tenant, and logs it', () => {
    const log = vi.fn();
    const t = resolveTenantContext(
      { claims: { sub: 'u1', tenant_id: NORTHFIELD }, headers: { 'x-tenant-id': RIVERSIDE } },
      options(log),
    );
    expect(t.tenantId).toBe(NORTHFIELD);
    expect(t.isImpersonating).toBe(false);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('non-admin user u1'), expect.objectContaining({ requested: RIVERSIDE }));
  });

  it('ignores an invalid header value', () => {
    const log = vi.fn();
    const t = resolveTenantContext({ claims: { roles: ['vetdesk_support'] }, headers: { 'x-tenant-id': 'nope' } }, options(log));
    expect(t.isPlatformAdmin).toBe(true);
    expect(t.isImpersonating).toBe(false);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('Ignored invalid'), expect.anything());
  });

  it('can switch impersonation off', () => {
    const t = resolveTenantContext(
      { claims: { roles: ['vetdesk_support'] }, headers: { 'x-tenant-id': NORTHFIELD } },
      { ...options(), impersonationHeader: null },
    );
    expect(t.isPlatformAdmin).toBe(true);
    expect(t.hasTenant).toBe(false);
  });

  it('scopes a receptionist to the sub-tenants in their token', () => {
    const t = resolveTenantContext(
      { claims: { tenant_id: NORTHFIELD, roles: ['receptionist'], sub_tenant_id: [YORK, YORK, 'bad'] } },
      options(),
    );
    expect(t.isSubTenantScoped).toBe(true);
    expect(t.subTenantIds).toEqual([YORK]);
  });

  it('does not scope a practice manager, even with sub-tenants in the token', () => {
    const t = resolveTenantContext(
      { claims: { tenant_id: NORTHFIELD, roles: ['practice_manager', 'receptionist'], sub_tenant_id: LEEDS } },
      options(),
    );
    expect(t.isSubTenantScoped).toBe(false);
    expect(t.subTenantIds).toEqual([LEEDS]);
  });
});

describe('the tenant context scope', () => {
  it('is anonymous outside any request or job', () => {
    expect(getTenantContext()).toBe(ANONYMOUS);
  });

  it('flows through awaits', async () => {
    await runAsTenant(NORTHFIELD, async () => {
      await new Promise((r) => setTimeout(r, 5));
      expect(getTenantContext().tenantId).toBe(NORTHFIELD);
    });
  });

  it("can't be switched to another tenant from inside", () => {
    expect(() => runAsTenant(NORTHFIELD, () => runAsTenant(RIVERSIDE, () => 1))).toThrow(TenantMismatchError);
    expect(runAsTenant(NORTHFIELD, () => runWithTenantContext(tenantContextFor(NORTHFIELD), () => 2))).toBe(2);
  });

  it('rejects an empty tenant id', () => {
    expect(() => tenantContextFor('  ')).toThrow(TypeError);
  });
});

describe('tenantMiddleware', () => {
  it('runs the rest of the request inside the resolved context', async () => {
    const app = express();
    app.use((req, _res, next) => {
      // Stand-in for your JWT middleware.
      (req as unknown as { auth: unknown }).auth = { payload: { sub: 'u1', tenant_id: NORTHFIELD } };
      next();
    });
    app.use(tenantMiddleware(options()));
    app.get('/me', async (req, res) => {
      await new Promise((r) => setTimeout(r, 5));
      const fromReq = (req as unknown as { tenant: TenantContext }).tenant;
      res.json({ ambient: getTenantContext().tenantId, fromReq: fromReq.tenantId });
    });

    const server = app.listen(0);
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const body = await (await fetch(`http://127.0.0.1:${port}/me`)).json();
      expect(body).toEqual({ ambient: NORTHFIELD, fromReq: NORTHFIELD });
    } finally {
      server.close();
    }
  });
});
