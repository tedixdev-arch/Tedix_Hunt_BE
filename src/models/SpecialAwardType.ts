import { pool } from '../lib/postgres.js';
import { fail } from '../domain/participantAccess.js';

/** Special Award types are predefined by Admin; Organizers only choose from the active ones. */
const metrics = ['team_accuracy', 'personal_accuracy'] as const;
const map = (r: any) => ({ key: r.key, name: r.name, description: r.description, scope: r.scope, metric: r.metric,
  rule: r.rule, eligibility: r.eligibility, minAttempts: r.min_attempts, active: r.active });

const text = (v: unknown, min: number, max: number) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max;

function parse(body: unknown, creating: boolean) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'invalid_input');
  const v = body as Record<string, unknown>;
  const allowed = ['key', 'name', 'description', 'scope', 'metric', 'rule', 'eligibility', 'minAttempts', 'active'];
  if (Object.keys(v).some(k => !allowed.includes(k)) || (!creating && 'key' in v)) fail(400, 'invalid_input');
  if (creating && !(typeof v.key === 'string' && /^[a-z0-9][a-z0-9-]{1,59}$/.test(v.key))) fail(400, 'invalid_input');
  if ((creating || 'name' in v) && !text(v.name, 1, 80)) fail(400, 'invalid_input');
  for (const k of ['description', 'rule', 'eligibility']) if (k in v && !text(v[k], 0, 500)) fail(400, 'invalid_input');
  if ((creating || 'scope' in v) && !['team', 'personal'].includes(v.scope as string)) fail(400, 'invalid_input');
  if ((creating || 'metric' in v) && !(metrics as readonly unknown[]).includes(v.metric)) fail(400, 'invalid_input');
  if ('minAttempts' in v && !(Number.isInteger(v.minAttempts) && (v.minAttempts as number) >= 1 && (v.minAttempts as number) <= 100)) fail(400, 'invalid_input');
  if ('active' in v && typeof v.active !== 'boolean') fail(400, 'invalid_input');
  return v;
}

export const SpecialAwardType = {
  async list(activeOnly: boolean) {
    const { rows } = await pool.query(`SELECT * FROM special_award_types WHERE $1::boolean IS FALSE OR active ORDER BY active DESC, scope, name`, [activeOnly]);
    return rows.map(map);
  },
  async isActive(key: unknown) {
    if (typeof key !== 'string') return false;
    return !!(await pool.query('SELECT 1 FROM special_award_types WHERE key=$1 AND active', [key])).rowCount;
  },
  async create(body: unknown) {
    const v = parse(body, true);
    try {
      const { rows } = await pool.query(`INSERT INTO special_award_types (key,name,description,scope,metric,rule,eligibility,min_attempts,active)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [v.key, (v.name as string).trim(), (v.description as string ?? '').trim(), v.scope,
        v.metric, (v.rule as string ?? '').trim(), (v.eligibility as string ?? '').trim(), v.minAttempts ?? 1, v.active ?? true]);
      return map(rows[0]);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') fail(409, 'award_type_exists');
      throw error;
    }
  },
  /** Edits apply to Hunts closed later; Hunts already closed keep the award name saved with their results. */
  async update(key: string, body: unknown) {
    const v = parse(body, false);
    const current = (await pool.query('SELECT * FROM special_award_types WHERE key=$1', [key])).rows[0] ?? fail(404, 'not_found');
    const next = { ...current, ...('name' in v ? { name: (v.name as string).trim() } : {}), ...('description' in v ? { description: v.description } : {}),
      ...('scope' in v ? { scope: v.scope } : {}), ...('metric' in v ? { metric: v.metric } : {}), ...('rule' in v ? { rule: v.rule } : {}),
      ...('eligibility' in v ? { eligibility: v.eligibility } : {}), ...('minAttempts' in v ? { min_attempts: v.minAttempts } : {}),
      ...('active' in v ? { active: v.active } : {}) };
    if (next.active && !next.metric) fail(409, 'award_type_needs_metric');
    const { rows } = await pool.query(`UPDATE special_award_types SET name=$2, description=$3, scope=$4, metric=$5, rule=$6, eligibility=$7,
      min_attempts=$8, active=$9, updated_at=now() WHERE key=$1 RETURNING *`,
    [key, next.name, next.description, next.scope, next.metric, next.rule, next.eligibility, next.min_attempts, next.active]);
    return map(rows[0]);
  },
};
