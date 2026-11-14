import { AsyncLocalStorage } from 'node:async_hooks';

/** Who the current request or job is acting for. Immutable once created. */
export interface TenantContext {
  /** The tenant this request or job acts for, or `null` when there is none. */
  readonly tenantId: string | null;
  /** True when {@link tenantId} is set. */
  readonly hasTenant: boolean;
  /** True when the request carried a signed-in user (or the context was created for a job). */
  readonly isAuthenticated: boolean;
  /**
   * True for a platform admin who is **not** impersonating: tenant filters are bypassed and every tenant's rows
   * are visible. Impersonating switches the bypass off.
   */
  readonly isPlatformAdmin: boolean;
  /** True when a platform admin is acting as one tenant through the impersonation header. */
  readonly isImpersonating: boolean;
  /** True when the user may only see their own sub-tenants (for example, branches). */
  readonly isSubTenantScoped: boolean;
  /** The sub-tenants named in the user's token. */
  readonly subTenantIds: readonly string[];
  /** The user's id, used in audit log messages. */
  readonly userId: string | null;
}

/** Thrown when a write would touch another tenant's data, or the tenant context is misused. */
export class TenantMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantMismatchError';
  }
}

interface ContextParts {
  tenantId?: string | null;
  isAuthenticated?: boolean;
  isPlatformAdmin?: boolean;
  isImpersonating?: boolean;
  isSubTenantScoped?: boolean;
  subTenantIds?: readonly string[] | null;
  userId?: string | null;
}

/** @internal Builds a frozen context. */
export function createTenantContext(parts: ContextParts): TenantContext {
  const tenantId = parts.tenantId ?? null;
  return Object.freeze({
    tenantId,
    hasTenant: tenantId !== null,
    isAuthenticated: parts.isAuthenticated ?? false,
    isPlatformAdmin: parts.isPlatformAdmin ?? false,
    isImpersonating: parts.isImpersonating ?? false,
    isSubTenantScoped: parts.isSubTenantScoped ?? false,
    subTenantIds: Object.freeze([...new Set(parts.subTenantIds ?? [])]),
    userId: parts.userId ?? null,
  });
}

/** No signed-in user and no tenant: every tenant filter matches nothing. */
export const ANONYMOUS: TenantContext = createTenantContext({});

/** A context for one tenant, for background jobs, scripts and tests. */
export function tenantContextFor(tenantId: string, subTenantIds?: readonly string[]): TenantContext {
  if (typeof tenantId !== 'string' || tenantId.trim() === '') {
    throw new TypeError('A tenant id is required.');
  }
  const ids = subTenantIds ?? [];
  return createTenantContext({
    tenantId,
    isAuthenticated: true,
    isSubTenantScoped: ids.length > 0,
    subTenantIds: ids,
  });
}

/** A platform-admin context with the cross-tenant bypass on, for maintenance work and tests. */
export function platformAdminContext(): TenantContext {
  return createTenantContext({ isAuthenticated: true, isPlatformAdmin: true });
}

const storage = new AsyncLocalStorage<TenantContext>();

/**
 * The tenant context of the current request or job. Outside any context this is {@link ANONYMOUS},
 * so a query that runs without one sees no tenant rows.
 */
export function getTenantContext(): TenantContext {
  return storage.getStore() ?? ANONYMOUS;
}

/**
 * Runs `fn` with `context` as the current tenant context, including everything it awaits.
 *
 * A context can only be set once: calling this inside a context for a different tenant throws, so one tenant's
 * work can't silently switch to another. Start work for another tenant outside the current one.
 *
 * If `fn` returns a promise-like value, it is started inside the context. Prisma queries are lazy (they only
 * run when awaited), so `runAsTenant(id, () => db.invoice.findMany())` still runs as that tenant.
 */
export function runWithTenantContext<T>(context: TenantContext, fn: () => T): Started<T> {
  const current = storage.getStore();
  if (current !== undefined && !sameScope(current, context)) {
    throw new TenantMismatchError(
      'A tenant context is already active. Start work for another tenant outside the current tenant context.',
    );
  }
  return storage.run(context, () => {
    const result = fn();
    return (isThenable(result) ? Promise.resolve(result) : result) as Started<T>;
  });
}

/** What {@link runWithTenantContext} returns: a promise-like result becomes a started `Promise`. */
export type Started<T> = T extends PromiseLike<infer U> ? Promise<U> : T;

/** Runs `fn` as the given tenant: shorthand for `runWithTenantContext(tenantContextFor(id), fn)`. */
export function runAsTenant<T>(tenantId: string, fn: () => T, subTenantIds?: readonly string[]): Started<T> {
  return runWithTenantContext(tenantContextFor(tenantId, subTenantIds), fn);
}

/** Runs `fn` as a platform admin, with the cross-tenant bypass on. */
export function runAsPlatformAdmin<T>(fn: () => T): Started<T> {
  return runWithTenantContext(platformAdminContext(), fn);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function sameScope(a: TenantContext, b: TenantContext): boolean {
  return a === b || (a.tenantId === b.tenantId && a.isPlatformAdmin === b.isPlatformAdmin);
}
