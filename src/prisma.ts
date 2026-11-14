import { Prisma } from '@prisma/client/extension';
import { getTenantContext, TenantMismatchError, type TenantContext } from './context.js';

/** Per-model settings. */
export interface TenantModelOptions {
  /** The scalar field that holds the tenant id. Default `tenantId`. */
  tenantField?: string;
}

export interface PrismaMultiTenancyOptions {
  /**
   * The tenant-owned models, by the name used in your schema (for example `Appointment`). Either a list of
   * names, which uses `tenantId` as the field, or a map from name to {@link TenantModelOptions}.
   */
  models: readonly string[] | Readonly<Record<string, TenantModelOptions>>;
  /** Where the current tenant comes from. Default {@link getTenantContext}. */
  getContext?: () => TenantContext;
}

type Args = Record<string, unknown>;
type Where = Record<string, unknown>;

const READS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
]);
const CREATES = new Set(['create', 'createMany', 'createManyAndReturn']);
const UPDATES = new Set(['update', 'updateMany', 'updateManyAndReturn']);
const DELETES = new Set(['delete', 'deleteMany']);

/**
 * A Prisma Client extension that keeps every query and write on a tenant-owned model inside the current tenant.
 *
 * - Reads, updates and deletes get `tenantId = <current tenant>` added to their `where`. A platform admin who
 *   isn't impersonating sees every tenant; with no tenant at all, nothing matches.
 * - Creates are stamped with the current tenant, and a create, update or upsert that names a different tenant
 *   throws {@link TenantMismatchError}.
 *
 * ```ts
 * const db = new PrismaClient({ adapter }).$extends(multiTenancy({ models: ['Appointment', 'Invoice'] }));
 * ```
 */
export function multiTenancy(options: PrismaMultiTenancyOptions) {
  const fields = toFieldMap(options.models);
  const getContext = options.getContext ?? getTenantContext;

  return Prisma.defineExtension({
    name: '@modelhub-solutions/multitenancy',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const field = fields.get(model);
          if (field === undefined) return query(args);
          const next = applyTenant(model, operation, field, (args ?? {}) as Args, getContext());
          return query(next as typeof args);
        },
      },
    },
  });
}

/**
 * A `where` fragment that limits sub-tenant-scoped users (such as a branch manager) to their own sub-tenants.
 * Unscoped users get an empty fragment, which matches everything their tenant filter allows.
 *
 * ```ts
 * db.booking.findMany({ where: { AND: [visibleToSubTenants(getTenantContext()), { status: 'Open' }] } });
 * ```
 */
export function visibleToSubTenants(
  context: TenantContext,
  options: { field?: string; includeTenantWide?: boolean } = {},
): Where {
  if (!context.isSubTenantScoped) return {};
  const field = options.field ?? 'subTenantId';
  const ids = [...context.subTenantIds];
  return options.includeTenantWide
    ? { OR: [{ [field]: null }, { [field]: { in: ids } }] }
    : { [field]: { in: ids } };
}

/** @internal Exported for tests. Returns new args with the tenant rules applied. */
export function applyTenant(model: string, operation: string, field: string, args: Args, context: TenantContext): Args {
  const bypass = context.isPlatformAdmin;
  const filter: Where | null = bypass
    ? null
    : context.hasTenant
      ? { [field]: context.tenantId }
      : { [field]: { in: [] } }; // no tenant: match nothing

  if (READS.has(operation) || DELETES.has(operation)) {
    return filter ? { ...args, where: and(args.where as Where | undefined, filter) } : args;
  }

  if (CREATES.has(operation)) {
    const data = args.data;
    const rows = Array.isArray(data) ? data : [data];
    const stamped = rows.map((row) => stampForCreate(model, field, row as Args, context));
    return { ...args, data: Array.isArray(data) ? stamped : stamped[0] };
  }

  if (UPDATES.has(operation)) {
    rejectMove(model, field, args.data as Args | undefined, context);
    return filter ? { ...args, where: and(args.where as Where | undefined, filter) } : args;
  }

  if (operation === 'upsert') {
    rejectMove(model, field, args.update as Args | undefined, context);
    const create = stampForCreate(model, field, args.create as Args, context);
    return filter
      ? { ...args, create, where: and(args.where as Where | undefined, filter) }
      : { ...args, create };
  }

  // Anything else (for example MongoDB's raw operations) can't be filtered, so refuse it for non-admins.
  if (!bypass) {
    throw new TenantMismatchError(`${model}.${operation} can't be limited to a tenant. Use a filtered operation instead.`);
  }
  return args;
}

function stampForCreate(model: string, field: string, row: Args | undefined, context: TenantContext): Args {
  const data: Args = { ...(row ?? {}) };
  const value = scalar(data[field]);
  if (value === undefined || value === null || value === '') {
    if (!context.hasTenant) {
      throw new TenantMismatchError(
        `Cannot add ${model}: there is no current tenant, so ${field} must be set explicitly.`,
      );
    }
    data[field] = context.tenantId;
    return data;
  }
  if (!context.isPlatformAdmin && value !== context.tenantId) {
    throw new TenantMismatchError(`Cannot add ${model}: it belongs to a different tenant.`);
  }
  return data;
}

function rejectMove(model: string, field: string, data: Args | undefined, context: TenantContext): void {
  if (!data || !(field in data) || context.isPlatformAdmin) return;
  const value = scalar(data[field]);
  if (value !== undefined && value !== context.tenantId) {
    throw new TenantMismatchError(`Cannot move ${model} to another tenant.`);
  }
}

/** A field's value in create/update data: plain, or `{ set: value }`. */
function scalar(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && 'set' in (value as Args)) return (value as Args).set;
  return value;
}

function and(where: Where | undefined, filter: Where): Where {
  if (!where) return filter;
  const existing = where.AND;
  const list = existing === undefined ? [] : Array.isArray(existing) ? existing : [existing];
  return { ...where, AND: [...list, filter] };
}

function toFieldMap(models: PrismaMultiTenancyOptions['models']): Map<string, string> {
  const map = new Map<string, string>();
  if (Array.isArray(models)) {
    for (const name of models as readonly string[]) map.set(name, 'tenantId');
  } else {
    for (const [name, opts] of Object.entries(models as Record<string, TenantModelOptions>)) {
      map.set(name, opts.tenantField ?? 'tenantId');
    }
  }
  if (map.size === 0) throw new TypeError('List at least one tenant-owned model.');
  return map;
}
