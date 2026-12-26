import { createHash } from 'node:crypto';
import type pg from 'pg';
import { mapWithConcurrency } from './concurrency.ts';
import { BrandIdentityConflict, normalizeCompanyName } from './entity-gate.ts';

export interface DiscoveryBatch {
  brandIds: string[];
  createdIds: string[];
  skipped: number;
  filtered: number;
  failed: number;
  deferred: number;
}

/** Checkpoint source records, not offsets: upstream lists can reorder between runs. */
export async function scanCandidates<T>(
  pool: pg.Pool,
  workspaceId: string,
  source: string,
  items: T[],
  limit: number,
  errors: string[],
  identify: (item: T) => { key: string; name: string; evidence?: unknown },
  visit: (item: T) => Promise<{ id: string; created: boolean } | undefined>,
): Promise<DiscoveryBatch> {
  const result: DiscoveryBatch = { brandIds: [], createdIds: [], skipped: 0, filtered: 0, failed: 0, deferred: 0 };
  if (!items.length) return result;
  const records = items.map(item => {
    const { key, name, evidence = item } = identify(item);
    const signature = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
    return { item, key: createHash('sha256').update(key).digest('hex'), name, norm: normalizeCompanyName(name), signature };
  });
  const previous = await pool.query<{ candidate_key: string; signature: string; brand_id: string | null; retry: boolean; checked_at: Date }>(
    `SELECT candidate_key, signature, brand_id, checked_at, checked_at < NOW() - INTERVAL '7 days' AS retry
       FROM source_candidates WHERE workspace_id = $1 AND connector_type = $2 AND candidate_key = ANY($3::text[])`,
    [workspaceId, source, records.map(r => r.key)],
  );
  const prior = new Map(previous.rows.map(r => [r.candidate_key, r]));
  // Names only affect priority. Never attach evidence or discard a namesake on name alone.
  const existing = await pool.query<{ normalized_name: string }>(
    'SELECT normalized_name FROM brands WHERE workspace_id = $1 AND normalized_name = ANY($2::text[])',
    [workspaceId, records.map(r => r.norm)],
  );
  const known = new Set(existing.rows.map(r => r.normalized_name));
  const seen = new Set<string>();
  const queue = records.filter(r => {
    const old = prior.get(r.key);
    if (seen.has(r.key) || (old?.signature === r.signature && (old.brand_id || !old.retry))) {
      result.skipped++;
      return false;
    }
    seen.add(r.key);
    return true;
  });
  // Unseen names first, then cross-source hits, then changed records (oldest check first).
  const priority = (r: typeof queue[number]) => prior.get(r.key)?.checked_at.getTime() ?? (known.has(r.norm) ? 1 : 0);
  queue.sort((a, b) => priority(a) - priority(b));

  // Old brands and rejects don't fill new-brand slots. Bound the extra work even on a noisy source.
  let cursor = 0;
  const cap = Math.min(queue.length, limit * 2);
  while (cursor < cap && result.createdIds.length < limit) {
    const size = Math.min(4, limit - result.createdIds.length, cap - cursor);
    await mapWithConcurrency(queue.slice(cursor, cursor + size), size, async r => {
      try {
        const brand = await visit(r.item).catch(err => {
          if (err instanceof BrandIdentityConflict) return undefined;
          throw err;
        });
        await pool.query(
          `INSERT INTO source_candidates (workspace_id, connector_type, candidate_key, signature, brand_id, needs_scoring)
           VALUES ($1,$2,$3,$4,$5,$5::uuid IS NOT NULL) ON CONFLICT (workspace_id, connector_type, candidate_key)
           DO UPDATE SET signature = EXCLUDED.signature, brand_id = EXCLUDED.brand_id,
                         needs_scoring = EXCLUDED.needs_scoring, checked_at = NOW()`,
          [workspaceId, source, r.key, r.signature, brand?.id ?? null],
        );
        if (brand) {
          result.brandIds.push(brand.id);
          if (brand.created) result.createdIds.push(brand.id);
        } else result.filtered++;
      } catch (err) {
        // Never advance the signature on failure. Move retries behind unvisited records.
        await pool.query(
          `INSERT INTO source_candidates (workspace_id, connector_type, candidate_key, signature)
           VALUES ($1,$2,$3,'') ON CONFLICT (workspace_id, connector_type, candidate_key)
           DO UPDATE SET signature = '', checked_at = NOW()`, [workspaceId, source, r.key],
        );
        result.failed++;
        errors.push(`${r.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    cursor += size;
  }
  result.deferred = queue.length - cursor;
  return result;
}
