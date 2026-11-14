import type { IncomingMessage, ServerResponse } from 'node:http';
import { ANONYMOUS, createTenantContext, runWithTenantContext, type TenantContext } from './context.js';

/** Claims from a verified token, such as a decoded JWT payload. */
export type Claims = Readonly<Record<string, unknown>>;

/** Receives audit messages: impersonation, and ignored or invalid impersonation headers. */
export type TenantLog = (level: 'info' | 'warn', message: string, data: Record<string, unknown>) => void;

export interface MultiTenancyOptions {
  /** Claim holding the tenant id. Default `tenant_id`. */
  tenantIdClaim?: string;
  /** Claim holding the user's sub-tenant ids: a string or an array. Default `sub_tenant_id`. */
  subTenantIdClaim?: string;
  /** Claim that marks a platform admin when it is `true` or `"true"`. Default `is_platform_admin`; `null` to disable. */
  platformAdminClaim?: string | null;
  /** Roles whose holders are platform admins, with the cross-tenant bypass. */
  platformAdminRoles?: readonly string[];
  /** Roles that see the whole tenant, even if the token also lists sub-tenants. */
  tenantAdminRoles?: readonly string[];
  /** Roles limited to the sub-tenants in their token. */
  subTenantScopedRoles?: readonly string[];
  /** Header a platform admin sends to act as one tenant. Default `x-tenant-id`; `null` to disable impersonation. */
  impersonationHeader?: string | null;
  /** Reads the user's roles from the claims. Default: the `roles` claim, else `role` (a string or an array). */
  getRoles?: (claims: Claims) => readonly string[];
  /** Reads the user id for log messages. Default: the `sub` claim. */
  getUserId?: (claims: Claims) => string | null | undefined;
  /** Decides whether a tenant or sub-tenant id is well formed. Default: a UUID other than the all-zero UUID. */
  isValidId?: (id: string) => boolean;
  /** Where audit messages go. Default: the console. */
  log?: TenantLog;
}

/** The request parts tenant resolution looks at. */
export interface TenantRequest {
  /** The verified claims of the signed-in user, or `null`/`undefined` when nobody is signed in. */
  claims: Claims | null | undefined;
  /** Request headers. Names are matched without regard to case. */
  headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** The request path, for log messages. */
  path?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/** The default id check: a UUID, not the all-zero one. */
export function isUuid(id: string): boolean {
  return UUID.test(id) && id !== NIL_UUID;
}

const consoleLog: TenantLog = (level, message, data) => {
  (level === 'warn' ? console.warn : console.info)(`[multitenancy] ${message}`, data);
};

/**
 * Works out who a request acts for, from its claims and headers. Never throws: a missing or malformed claim
 * means no tenant, and an invalid or unauthorised impersonation header is ignored and logged.
 */
export function resolveTenantContext(request: TenantRequest, options: MultiTenancyOptions = {}): TenantContext {
  const claims = request.claims;
  if (claims === null || claims === undefined || typeof claims !== 'object') return ANONYMOUS;

  const isValid = options.isValidId ?? isUuid;
  const log = options.log ?? consoleLog;
  const roles = new Set((options.getRoles ?? defaultRoles)(claims));
  const hasAnyRole = (wanted: readonly string[] | undefined) => (wanted ?? []).some((r) => roles.has(r));
  const userId = (options.getUserId ?? defaultUserId)(claims) ?? '(unknown)';
  const parse = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() !== '' && isValid(value.trim()) ? value.trim() : null;

  // 1. Platform admin, by role or by claim.
  const adminClaim = options.platformAdminClaim === undefined ? 'is_platform_admin' : options.platformAdminClaim;
  let isPlatformAdmin =
    hasAnyRole(options.platformAdminRoles) ||
    (adminClaim !== null && String(first(claims[adminClaim]) ?? '').toLowerCase() === 'true');

  // 2. Tenant from the token.
  let tenantId = parse(first(claims[options.tenantIdClaim ?? 'tenant_id']));

  // 3. Impersonation header: platform admins only.
  let isImpersonating = false;
  const headerName = options.impersonationHeader === undefined ? 'x-tenant-id' : options.impersonationHeader;
  const headerValue = headerName === null ? undefined : header(request.headers, headerName);
  if (headerName !== null && headerValue !== undefined && headerValue.trim() !== '') {
    const requested = parse(headerValue);
    const path = request.path ?? null;
    if (requested === null) {
      log('warn', `Ignored invalid ${headerName} value for user ${userId}.`, { header: headerName, userId, path });
    } else if (isPlatformAdmin) {
      tenantId = requested;
      isPlatformAdmin = false; // scoped to the impersonated tenant: no bypass
      isImpersonating = true;
      log('info', `Platform admin ${userId} is acting as tenant ${requested} on ${path ?? '(unknown path)'}.`, {
        userId,
        tenantId: requested,
        path,
      });
    } else {
      log('warn', `Ignored ${headerName} from non-admin user ${userId}.`, {
        header: headerName,
        userId,
        requested,
        tokenTenantId: tenantId,
        path,
      });
    }
  }

  // 4. Sub-tenant scoping.
  const subTenantIds = all(claims[options.subTenantIdClaim ?? 'sub_tenant_id'])
    .map(parse)
    .filter((id): id is string => id !== null);
  const isSubTenantScoped =
    !isPlatformAdmin && !hasAnyRole(options.tenantAdminRoles) && hasAnyRole(options.subTenantScopedRoles);

  return createTenantContext({
    tenantId,
    isAuthenticated: true,
    isPlatformAdmin,
    isImpersonating,
    isSubTenantScoped,
    subTenantIds,
    userId: userId === '(unknown)' ? null : userId,
  });
}

export interface TenantMiddlewareOptions extends MultiTenancyOptions {
  /**
   * Reads the verified claims from the request. Default: `req.auth.payload` (express-oauth2-jwt-bearer),
   * then `req.auth` (express-jwt), then `req.user` (Passport).
   */
  getClaims?: (req: IncomingMessage) => Claims | null | undefined;
}

type Next = (err?: unknown) => void;

/**
 * Connect-style middleware for Express (4 and 5) and anything compatible. Put it after your authentication
 * middleware. It resolves the tenant context, sets `req.tenant`, and runs the rest of the request inside it,
 * so the Prisma extension and {@link getTenantContext} see it.
 */
export function tenantMiddleware(options: TenantMiddlewareOptions = {}) {
  const getClaims = options.getClaims ?? defaultClaims;
  return function multiTenancy(req: IncomingMessage, _res: ServerResponse, next: Next): void {
    let context: TenantContext;
    try {
      context = resolveTenantContext(
        { claims: getClaims(req), headers: req.headers, path: requestPath(req) },
        options,
      );
    } catch (err) {
      next(err);
      return;
    }
    (req as IncomingMessage & { tenant?: TenantContext }).tenant = context;
    runWithTenantContext(context, () => next());
  };
}

function defaultClaims(req: IncomingMessage): Claims | null | undefined {
  const r = req as IncomingMessage & { auth?: unknown; user?: unknown };
  const auth = r.auth as { payload?: unknown } | undefined;
  const candidate = (auth && typeof auth === 'object' && auth.payload) || r.auth || r.user;
  return candidate && typeof candidate === 'object' ? (candidate as Claims) : undefined;
}

function requestPath(req: IncomingMessage): string | undefined {
  const r = req as IncomingMessage & { originalUrl?: string; path?: string };
  const url = r.originalUrl ?? req.url;
  return url ? url.split('?')[0] : r.path;
}

function defaultRoles(claims: Claims): readonly string[] {
  return all(claims.roles ?? claims.role);
}

function defaultUserId(claims: Claims): string | null {
  const sub = first(claims.sub);
  return typeof sub === 'string' ? sub : null;
}

function first(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function all(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return typeof value === 'string' ? [value] : [];
}

function header(
  headers: TenantRequest['headers'],
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return Array.isArray(value) ? value[0] : (value as string | undefined);
  }
  return undefined;
}
