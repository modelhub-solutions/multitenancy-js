import type { SqlMiddleware } from '@prisma/orm-postgres/family-runtime';
import {
  AndExpr,
  BinaryExpr,
  ColumnRef,
  ListExpression,
  NullCheckExpr,
  OrExpr,
  ParamRef,
} from '@prisma/orm-postgres/relational-core/ast';
import { getTenantContext, TenantMismatchError, type TenantContext } from '@modelhub-solutions/multitenancy';

/** Per-model settings. */
export interface TenantModelOptions {
  /** The field that holds the tenant id. Default `tenantId`. */
  tenantField?: string;
  /**
   * The field that holds the sub-tenant id (for example a branch or clinic). When set, users scoped to
   * sub-tenants see and change only rows of their own sub-tenants. Default: no sub-tenant filter.
   */
  subTenantField?: string;
  /** With {@link subTenantField}: also show sub-tenant-scoped users rows whose sub-tenant is null. Default false. */
  includeTenantWide?: boolean;
}

export interface MultiTenancyOptions {
  /** Your contract, as `src/prisma/db.ts` builds it with `contractFromJson(...)`. */
  contract: unknown;
  /**
   * The tenant-owned models, by their name in the contract (for example `Appointment`). Either a list of names,
   * which uses `tenantId` as the field, or a map from name to {@link TenantModelOptions}. A model that exists in
   * more than one namespace is written `namespace.Model`.
   */
  models: readonly string[] | Readonly<Record<string, TenantModelOptions>>;
  /** Where the current tenant comes from. Default `getTenantContext` from `@modelhub-solutions/multitenancy`. */
  getContext?: () => TenantContext;
}

interface ColumnInfo {
  column: string;
  codecId: string;
}

interface TableRule {
  model: string;
  table: string;
  namespace: string | undefined;
  tenant: ColumnInfo;
  subTenant: ColumnInfo | undefined;
  includeTenantWide: boolean;
}

// The AST classes are typed per statement kind. The rewrite below works on them by their `kind` field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any;

/**
 * Prisma ORM 8 middleware that scopes statements on the listed models to the current tenant
 * (platform admins see every tenant).
 *
 * - Reads, updates and deletes get `tenantId = <current tenant>` added to their WHERE, including the nested reads
 *   that `.include(...)` sends and tables joined in. A platform admin who isn't impersonating sees every tenant;
 *   with no tenant at all, nothing matches.
 * - New rows are stamped with the current tenant. A create or update that names a different tenant throws
 *   `TenantMismatchError`, as do upserts on tenant-owned tables and raw SQL (see the README).
 *
 * ```ts
 * export const db = postgres({
 *   contract,
 *   url: process.env['DATABASE_URL']!,
 *   middleware: [multiTenancy({ contract, models: ['Appointment', 'Invoice'] })],
 * });
 * ```
 */
export function multiTenancy(options: MultiTenancyOptions): SqlMiddleware {
  const rules = buildRules(options.contract, options.models);
  const getContext = options.getContext ?? getTenantContext;

  return {
    name: '@modelhub-solutions/prisma-orm-multitenancy',
    familyId: 'sql',
    async beforeCompile(draft) {
      const context = getContext();
      const ast: Node = draft.ast;
      switch (ast.kind) {
        case 'select':
          return { ...draft, ast: scopeSelect(ast, rules, context) };
        case 'update':
          return { ...draft, ast: scopeUpdate(ast, rules, context) };
        case 'delete':
          return { ...draft, ast: scopeDelete(ast, rules, context) };
        case 'insert':
          return { ...draft, ast: scopeInsert(ast, rules, context) };
        case 'raw-query':
          // Raw SQL can't be limited to a tenant, so only a platform admin may send it.
          if (!context.isPlatformAdmin) {
            throw new TenantMismatchError(
              "Raw SQL can't be limited to a tenant. Use an ORM or SQL query builder call instead.",
            );
          }
          return undefined;
        default:
          return undefined;
      }
    },
  };
}

/** The rule for a table the statement names, if it is tenant-owned. */
function ruleFor(rules: readonly TableRule[], table: Node): TableRule | undefined {
  return rules.find(
    (r) => r.table === table.name && (table.namespaceId === undefined || r.namespace === undefined || r.namespace === table.namespaceId),
  );
}

/** The condition that keeps rows of `ref` (a table name or alias) inside the tenant, or undefined for an admin. */
function tenantCondition(ref: string, rule: TableRule, context: TenantContext): Node | undefined {
  if (context.isPlatformAdmin) return undefined;
  const tenantColumn = ColumnRef.of(ref, rule.tenant.column);
  if (!context.hasTenant) {
    // No tenant: match nothing. `x IS DISTINCT FROM x` is false for every row, NULLs included.
    return new BinaryExpr('isDistinctFrom', tenantColumn, tenantColumn);
  }
  const tenant = BinaryExpr.eq(tenantColumn, param(context.tenantId, rule.tenant));
  if (!rule.subTenant || !context.isSubTenantScoped) return tenant;

  const subColumn = ColumnRef.of(ref, rule.subTenant.column);
  const ids = context.subTenantIds;
  const own = ids.length > 0
    ? BinaryExpr.in(subColumn, ListExpression.of(ids.map((id) => param(id, rule.subTenant!))))
    : new BinaryExpr('isDistinctFrom', subColumn, subColumn);
  const sub = rule.includeTenantWide ? OrExpr.of([NullCheckExpr.isNull(subColumn), own]) : own;
  return AndExpr.of([tenant, sub]);
}

function param(value: unknown, column: ColumnInfo): Node {
  return ParamRef.of(value, { codec: { codecId: column.codecId } });
}

function andWhere(where: Node | undefined, condition: Node | undefined): Node | undefined {
  if (condition === undefined) return where;
  return where ? AndExpr.of([where, condition]) : condition;
}

// AST nodes are frozen, so SELECTs already scoped are remembered here.
const scoped = new WeakSet<object>();

/**
 * Adds the tenant condition to a SELECT and to every SELECT nested in it: subqueries in the column list (how
 * `.include(...)` loads related rows), in WHERE, and derived tables in FROM or JOIN. Directly joined tables get
 * the condition in their ON clause, so a LEFT JOIN keeps its meaning.
 */
function scopeSelect(select: Node, rules: readonly TableRule[], context: TenantContext): Node {
  const nested = select.rewrite({
    select: (inner: Node) => (inner === select ? inner : scopeOne(inner, rules, context)),
  });
  return scopeOne(nested, rules, context);
}

function scopeOne(select: Node, rules: readonly TableRule[], context: TenantContext): Node {
  if (scoped.has(select)) return select;
  let out = select;
  const from = select.from;
  if (from?.kind === 'table-source') {
    const rule = ruleFor(rules, from);
    if (rule) out = out.withWhere(andWhere(out.where, tenantCondition(from.alias ?? from.name, rule, context)));
  }
  if (Array.isArray(out.joins) && out.joins.length > 0) {
    const joins = out.joins.map((join: Node) => {
      const source = join.source;
      if (source?.kind !== 'table-source') return join;
      const rule = ruleFor(rules, source);
      const condition = rule && tenantCondition(source.alias ?? source.name, rule, context);
      if (!condition) return join;
      return new join.constructor(join.joinType, source, AndExpr.of([join.on, condition]), join.lateral);
    });
    out = out.withJoins(joins);
  }
  scoped.add(out);
  return out;
}

function scopeUpdate(update: Node, rules: readonly TableRule[], context: TenantContext): Node {
  const rule = ruleFor(rules, update.table);
  if (!rule) return update;
  rejectMove(rule, update.set, context);
  const ref = update.table.alias ?? update.table.name;
  return update.withWhere(andWhere(update.where, tenantCondition(ref, rule, context)));
}

function scopeDelete(del: Node, rules: readonly TableRule[], context: TenantContext): Node {
  const rule = ruleFor(rules, del.table);
  if (!rule) return del;
  const ref = del.table.alias ?? del.table.name;
  return del.withWhere(andWhere(del.where, tenantCondition(ref, rule, context)));
}

function scopeInsert(insert: Node, rules: readonly TableRule[], context: TenantContext): Node {
  const rule = ruleFor(rules, insert.table);
  if (!rule) return insert;

  const action = insert.onConflict?.action;
  if (action?.kind === 'do-update-set' && !context.isPlatformAdmin) {
    // Prisma 8 turns an upsert into INSERT ... ON CONFLICT DO UPDATE, and that node has no WHERE, so the update
    // branch can't be limited to the tenant: the conflicting row could belong to another tenant.
    throw new TenantMismatchError(
      `Upsert on ${rule.model} can't be limited to a tenant. Read the row first, then create or update it.`,
    );
  }
  return insert.withRows(insert.rows.map((row: Record<string, Node>) => stampRow(rule, row, context)));
}

/** Stamps the current tenant on a new row, or checks the tenant it names. */
function stampRow(rule: TableRule, row: Record<string, Node>, context: TenantContext): Record<string, Node> {
  const column = rule.tenant.column;
  const given = row[column];
  if (given === undefined) {
    if (!context.hasTenant) {
      throw new TenantMismatchError(
        `Cannot add ${rule.model}: there is no current tenant, so its tenant must be set explicitly.`,
      );
    }
    return { ...row, [column]: param(context.tenantId, rule.tenant) };
  }
  if (context.isPlatformAdmin) return row;
  if (given.kind !== 'param-ref' || given.value !== context.tenantId) {
    throw new TenantMismatchError(`Cannot add ${rule.model}: it belongs to a different tenant.`);
  }
  return row;
}

function rejectMove(rule: TableRule, set: Record<string, Node> | undefined, context: TenantContext): void {
  if (!set || !(rule.tenant.column in set) || context.isPlatformAdmin) return;
  const value = set[rule.tenant.column];
  if (value.kind !== 'param-ref' || value.value !== context.tenantId) {
    throw new TenantMismatchError(`Cannot move ${rule.model} to another tenant.`);
  }
}

// ---- Reading the contract ------------------------------------------------------------------------------------

interface ContractModel {
  fields?: Record<string, { type?: { codecId?: string } }>;
  storage?: { table?: string; namespaceId?: string; fields?: Record<string, { column?: string }> };
}

function buildRules(contract: unknown, models: MultiTenancyOptions['models']): TableRule[] {
  const entries: [string, TenantModelOptions][] = Array.isArray(models)
    ? (models as readonly string[]).map((name) => [name, {}])
    : Object.entries(models as Record<string, TenantModelOptions>);
  if (entries.length === 0) throw new TypeError('List at least one tenant-owned model.');

  const all = contractModels(contract);
  return entries.map(([name, opts]) => {
    const [model, where] = findModel(all, name);
    const table = model.storage?.table;
    if (!table) throw new TypeError(`Model ${name} has no table in the contract.`);
    return {
      model: name,
      table,
      namespace: model.storage?.namespaceId ?? where,
      tenant: column(model, name, opts.tenantField ?? 'tenantId'),
      subTenant: opts.subTenantField ? column(model, name, opts.subTenantField) : undefined,
      includeTenantWide: opts.includeTenantWide ?? false,
    };
  });
}

function contractModels(contract: unknown): [string, string, ContractModel][] {
  const namespaces = (contract as { domain?: { namespaces?: Record<string, { models?: Record<string, ContractModel> }> } })
    ?.domain?.namespaces;
  if (!namespaces) throw new TypeError('Pass the contract from your db.ts (the value contractFromJson returns).');
  const out: [string, string, ContractModel][] = [];
  for (const [ns, body] of Object.entries(namespaces)) {
    for (const [name, model] of Object.entries(body.models ?? {})) out.push([ns, name, model]);
  }
  return out;
}

function findModel(all: [string, string, ContractModel][], name: string): [ContractModel, string] {
  const dot = name.indexOf('.');
  const matches = dot > 0
    ? all.filter(([ns, n]) => ns === name.slice(0, dot) && n === name.slice(dot + 1))
    : all.filter(([, n]) => n === name);
  if (matches.length === 0) throw new TypeError(`Model ${name} is not in the contract.`);
  if (matches.length > 1) throw new TypeError(`Model ${name} is in more than one namespace. Write it as namespace.${name}.`);
  const [ns, , model] = matches[0]!;
  return [model, ns];
}

function column(model: ContractModel, modelName: string, field: string): ColumnInfo {
  const codecId = model.fields?.[field]?.type?.codecId;
  if (!codecId) throw new TypeError(`Model ${modelName} has no field ${field}.`);
  return { column: model.storage?.fields?.[field]?.column ?? field, codecId };
}
