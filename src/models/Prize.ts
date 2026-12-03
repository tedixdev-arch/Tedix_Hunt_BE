import type { PoolClient } from 'pg';
import { pool } from '../lib/postgres.js';
import { fail } from '../domain/participantAccess.js';
import { huntPlaceSql, isPrizePool, prizeFitsHunt, usedUnitsSql, type PrizePool, type PrizeStatus } from '../domain/prizes.js';
import type { IUser } from './User.js';

export interface PrizeActor { id: string; admin: boolean }
export interface PrizeInput {
  pool?: unknown; name?: unknown; description?: unknown; kind?: unknown; quantityTotal?: unknown;
  ownerOrganizationId?: unknown; scope?: unknown;
}
interface Scope { country: string | null; region: string | null; city: string | null; organizationId: string | null; huntId: string | null }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && uuid.test(v);
export const prizeActor = (user: IUser): PrizeActor => ({ id: user.id, admin: !user.isGuest && user.roles.includes('admin') });

export async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

/** Non-independent organizations the user owns or belongs to. */
export async function managedOrganizations(client: Pick<PoolClient, 'query'>, userId: string): Promise<string[]> {
  const { rows } = await client.query(`SELECT DISTINCT o.id FROM organizations o LEFT JOIN organization_members om ON om.organization_id=o.id
    WHERE (o.owner_id=$1 OR om.user_id=$1) AND o.independent IS NOT TRUE`, [userId]);
  return rows.map(r => r.id);
}

const SELECT = `SELECT p.*, so.name AS scope_organization_name, sh.name AS scope_hunt_name, oo.name AS owner_organization_name
  FROM prizes p LEFT JOIN organizations so ON so.id=p.scope_organization_id LEFT JOIN hunts sh ON sh.id=p.scope_hunt_id
  LEFT JOIN organizations oo ON oo.id=p.owner_organization_id`;

const toScope = (row: any) => ({
  pool: row.pool, status: row.status, scopeCountry: row.scope_country, scopeRegion: row.scope_region, scopeCity: row.scope_city,
  scopeOrganizationId: row.scope_organization_id, scopeHuntId: row.scope_hunt_id, ownerOrganizationId: row.owner_organization_id,
});

async function dto(client: Pick<PoolClient, 'query'>, row: any, actor: PrizeActor, orgs: string[]) {
  const used = (await client.query(usedUnitsSql, [row.id, null])).rows[0].used as number;
  return {
    id: row.id, pool: row.pool as PrizePool, name: row.name, description: row.description, kind: row.kind,
    quantityTotal: row.quantity_total, quantityUsed: used, quantityAvailable: Math.max(0, row.quantity_total - used),
    scope: { country: row.scope_country, region: row.scope_region, city: row.scope_city,
      organizationId: row.scope_organization_id, organizationName: row.scope_organization_name ?? null,
      huntId: row.scope_hunt_id, huntName: row.scope_hunt_name ?? null },
    ownerOrganizationId: row.owner_organization_id, ownerOrganizationName: row.owner_organization_name ?? null,
    status: row.status as PrizeStatus, statusReason: row.status_reason, statusChangedAt: row.status_changed_at,
    canManage: actor.admin || (!!row.owner_organization_id && orgs.includes(row.owner_organization_id)),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

const text = (v: unknown, max: number): string | null | undefined =>
  v == null ? null : typeof v === 'string' ? (v.trim() ? v.trim().slice(0, max) : null) : undefined;

function parseScope(value: unknown): Scope | null {
  if (value == null) return { country: null, region: null, city: null, organizationId: null, huntId: null };
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(k => !['country', 'region', 'city', 'organizationId', 'huntId'].includes(k))) return null;
  const country = text(v.country, 100), region = text(v.region, 100), city = text(v.city, 100);
  if (country === undefined || region === undefined || city === undefined) return null;
  for (const id of [v.organizationId, v.huntId]) if (id != null && !isUuid(id)) return null;
  return { country, region, city, organizationId: (v.organizationId as string) ?? null, huntId: (v.huntId as string) ?? null };
}

/** Organizers may scope only to their own organization and Hunts they organize there. */
async function checkScope(client: PoolClient, actor: PrizeActor, owner: string | null, scope: Scope) {
  if (scope.huntId) {
    const { rows } = await client.query('SELECT organization_id FROM hunts WHERE id=$1', [scope.huntId]);
    if (!rows[0]) fail(400, 'invalid_scope');
    if (!actor.admin) {
      const role = await client.query(`SELECT 1 FROM hunt_roles WHERE hunt_id=$1 AND user_id=$2 AND role='organizer'`, [scope.huntId, actor.id]);
      if (!role.rowCount || rows[0].organization_id !== owner) fail(403, 'forbidden_scope');
    }
  }
  if (scope.organizationId) {
    const { rowCount } = await client.query('SELECT 1 FROM organizations WHERE id=$1', [scope.organizationId]);
    if (!rowCount) fail(400, 'invalid_scope');
    if (!actor.admin && scope.organizationId !== owner) fail(403, 'forbidden_scope');
  }
}

export const Prize = {
  /** Admin: everything. Organizer: General pool (not blocked) and Dedicated prizes of, or scoped to, their organizations. */
  async list(actor: PrizeActor, filter: { huntId?: string; pool?: string; status?: string } = {}) {
    const orgs = await managedOrganizations(pool, actor.id);
    let hunt: any = null;
    if (filter.huntId) {
      hunt = (await pool.query(`SELECT ${huntPlaceSql()} FROM hunts h WHERE h.id=$1`, [filter.huntId])).rows[0];
      if (!hunt) fail(404, 'not_found');
      if (!actor.admin) {
        const role = await pool.query(`SELECT 1 FROM hunt_roles WHERE hunt_id=$1 AND user_id=$2 AND role='organizer'`, [hunt.id, actor.id]);
        if (!role.rowCount) fail(403, 'forbidden');
      }
    }
    const { rows } = await pool.query(`${SELECT}
      WHERE ($1::boolean OR (p.pool='general' AND p.status<>'blocked') OR p.owner_organization_id = ANY($2::uuid[])
        OR (p.owner_organization_id IS NULL AND p.pool='dedicated' AND p.status<>'blocked'
          AND (p.scope_organization_id IS NULL OR p.scope_organization_id = ANY($2::uuid[]))
          AND (p.scope_hunt_id IS NULL OR EXISTS (SELECT 1 FROM hunt_roles r WHERE r.hunt_id=p.scope_hunt_id AND r.user_id=$3))))
        AND ($4::text IS NULL OR p.pool=$4) AND ($5::text IS NULL OR p.status=$5)
      ORDER BY p.pool, p.status='blocked', lower(p.name), p.id`,
    [actor.admin, orgs, actor.id, filter.pool ?? null, filter.status ?? null]);
    const visible = hunt ? rows.filter(row => prizeFitsHunt(toScope(row), {
      id: hunt.id, organizationId: hunt.organization_id, country: hunt.country, region: hunt.region, city: hunt.city })) : rows;
    return Promise.all(visible.map(row => dto(pool, row, actor, orgs)));
  },

  async get(actor: PrizeActor, id: string) {
    const prizes = await Prize.list(actor);
    return prizes.find(p => p.id === id) ?? fail(404, 'not_found');
  },

  async create(actor: PrizeActor, input: PrizeInput) {
    const poolKey = input.pool ?? (actor.admin ? 'general' : 'dedicated');
    const name = text(input.name, 120), description = text(input.description, 500);
    const scope = parseScope(input.scope);
    if (!isPrizePool(poolKey) || !name || description === undefined || !scope || !['physical', 'virtual'].includes(input.kind as string)
      || !Number.isInteger(input.quantityTotal) || (input.quantityTotal as number) < 1 || (input.quantityTotal as number) > 100000) fail(400, 'invalid_input');
    return inTransaction(async client => {
      const orgs = await managedOrganizations(client, actor.id);
      let owner: string | null = null;
      if (!actor.admin) {
        // Organizers create Dedicated prizes for an organization they manage; the General pool is Admin's.
        if (poolKey !== 'dedicated') fail(403, 'general_pool_admin_only');
        owner = isUuid(input.ownerOrganizationId) ? input.ownerOrganizationId : orgs.length === 1 ? orgs[0] : null;
        if (!owner || !orgs.includes(owner)) fail(403, 'forbidden_organization');
        if (!scope!.organizationId && !scope!.huntId) scope!.organizationId = owner;
      } else if (input.ownerOrganizationId != null) fail(400, 'invalid_input');
      if (poolKey === 'general' && Object.values(scope!).some(Boolean)) fail(400, 'general_prize_has_no_scope');
      if (poolKey === 'dedicated' && !Object.values(scope!).some(Boolean)) fail(400, 'dedicated_prize_needs_scope');
      await checkScope(client, actor, owner, scope!);
      const { rows } = await client.query(`INSERT INTO prizes (pool,name,description,kind,quantity_total,scope_country,scope_region,scope_city,
          scope_organization_id,scope_hunt_id,owner_organization_id,created_by_user_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [poolKey, name, description, input.kind, input.quantityTotal, scope!.country, scope!.region, scope!.city,
        scope!.organizationId, scope!.huntId, owner, actor.id]);
      const row = (await client.query(`${SELECT} WHERE p.id=$1`, [rows[0].id])).rows[0];
      return dto(client, row, actor, orgs);
    });
  },

  /** Name, description, kind and stock can change; stock never below committed units, scope only while unused. */
  async update(actor: PrizeActor, id: string, input: PrizeInput) {
    if (input.pool !== undefined || input.ownerOrganizationId !== undefined) fail(400, 'invalid_input');
    return inTransaction(async client => {
      const orgs = await managedOrganizations(client, actor.id);
      const current = (await client.query('SELECT * FROM prizes WHERE id=$1 FOR UPDATE', [id])).rows[0] ?? fail(404, 'not_found');
      if (!actor.admin && !(current.owner_organization_id && orgs.includes(current.owner_organization_id))) fail(403, 'forbidden');
      if (!actor.admin && current.status === 'blocked') fail(409, 'prize_blocked');
      const used = (await client.query(usedUnitsSql, [id, null])).rows[0].used as number;
      const name = input.name === undefined ? current.name : text(input.name, 120);
      const description = input.description === undefined ? current.description : text(input.description, 500);
      const kind = input.kind === undefined ? current.kind : input.kind;
      const quantity = input.quantityTotal === undefined ? current.quantity_total : input.quantityTotal;
      if (!name || description === undefined || !['physical', 'virtual'].includes(kind as string)
        || !Number.isInteger(quantity) || (quantity as number) < 1 || (quantity as number) > 100000) fail(400, 'invalid_input');
      if ((quantity as number) < used) fail(409, 'quantity_below_committed');
      let scope: Scope = { country: current.scope_country, region: current.scope_region, city: current.scope_city,
        organizationId: current.scope_organization_id, huntId: current.scope_hunt_id };
      if (input.scope !== undefined) {
        const next = parseScope(input.scope) ?? fail(400, 'invalid_input');
        if (used > 0) fail(409, 'prize_in_use');
        if (current.pool === 'general' && Object.values(next).some(Boolean)) fail(400, 'general_prize_has_no_scope');
        if (current.pool === 'dedicated' && !Object.values(next).some(Boolean)) fail(400, 'dedicated_prize_needs_scope');
        await checkScope(client, actor, current.owner_organization_id, next);
        scope = next;
      }
      await client.query(`UPDATE prizes SET name=$2, description=$3, kind=$4, quantity_total=$5, scope_country=$6, scope_region=$7,
        scope_city=$8, scope_organization_id=$9, scope_hunt_id=$10, updated_at=now() WHERE id=$1`,
      [id, name, description, kind, quantity, scope.country, scope.region, scope.city, scope.organizationId, scope.huntId]);
      return dto(client, (await client.query(`${SELECT} WHERE p.id=$1`, [id])).rows[0], actor, orgs);
    });
  },

  /**
   * lock/unlock: the prize's owner or Admin stops (or resumes) new Hunt configurations. block/unblock: Admin only, for
   * inappropriate prizes. Existing configurations are kept, but a Hunt cannot be published with a prize that is not
   * active, and a prize that is not active at close is withheld rather than awarded.
   */
  async setStatus(actor: PrizeActor, id: string, action: unknown, reason: unknown) {
    const transitions: Record<string, { from: PrizeStatus[]; to: PrizeStatus; adminOnly: boolean }> = {
      lock: { from: ['active'], to: 'locked', adminOnly: false },
      unlock: { from: ['locked'], to: 'active', adminOnly: false },
      block: { from: ['active', 'locked'], to: 'blocked', adminOnly: true },
      unblock: { from: ['blocked'], to: 'active', adminOnly: true },
    };
    const rule = typeof action === 'string' ? transitions[action] : undefined;
    const why = text(reason, 500);
    if (!rule || why === undefined || (action === 'block' && !why)) fail(400, 'invalid_input');
    return inTransaction(async client => {
      const orgs = await managedOrganizations(client, actor.id);
      const current = (await client.query('SELECT * FROM prizes WHERE id=$1 FOR UPDATE', [id])).rows[0] ?? fail(404, 'not_found');
      if (rule!.adminOnly && !actor.admin) fail(403, 'forbidden');
      if (!actor.admin && !(current.owner_organization_id && orgs.includes(current.owner_organization_id))) fail(403, 'forbidden');
      if (!rule!.from.includes(current.status)) fail(409, 'invalid_prize_state');
      await client.query(`UPDATE prizes SET status=$2, status_reason=$3, status_changed_by_user_id=$4, status_changed_at=now(), updated_at=now()
        WHERE id=$1`, [id, rule!.to, rule!.to === 'active' ? null : why, actor.id]);
      return dto(client, (await client.query(`${SELECT} WHERE p.id=$1`, [id])).rows[0], actor, orgs);
    });
  },

  /** Organizations a prize can be scoped to: all for Admin, the user's own for Organizers. */
  async scopeOptions(actor: PrizeActor) {
    const orgs = await managedOrganizations(pool, actor.id);
    const { rows } = await pool.query(`SELECT id, name FROM organizations WHERE ($1::boolean AND independent IS NOT TRUE) OR id = ANY($2::uuid[])
      ORDER BY lower(name), id LIMIT 500`, [actor.admin, orgs]);
    return { organizations: rows.map(r => ({ id: r.id, name: r.name })) };
  },
};
