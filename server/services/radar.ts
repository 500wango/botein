import type pg from 'pg';
import { getConfig } from '../config.ts';
import { generateOpportunityPitch } from '../lib/pitch.ts';
import { pollImapRepliesAndBounces } from './mail.ts';
import { runConnectorSync } from './pipeline.ts';

export async function processDueFollowups(pool: pg.Pool): Promise<number> {
  const dueOpps = await pool.query<{ id: string; workspace_id: string; next_step: 2 | 3 }>(
    `UPDATE opportunities
     SET status = 'FOLLOW_UP_DUE', updated_at = NOW()
     WHERE status = 'SENT' AND next_followup_at <= NOW()
       AND NOT EXISTS (SELECT 1 FROM outreach_messages m WHERE m.opportunity_id = opportunities.id
                       AND m.step_number >= 3 AND m.sent_at IS NOT NULL)
     RETURNING id, workspace_id, CASE WHEN EXISTS (
       SELECT 1 FROM outreach_messages m WHERE m.opportunity_id = opportunities.id AND m.step_number = 2 AND m.sent_at IS NOT NULL
     ) THEN 3 ELSE 2 END AS next_step`,
  );
  for (const opp of dueOpps.rows) {
    await generateOpportunityPitch(pool, opp.workspace_id, opp.id, { stepNumber: opp.next_step }).catch(() => null);
  }
  return dueOpps.rows.length;
}

const RADAR_ADVISORY_LOCK_KEY = 84291042;

export function startRadarScheduler(pool: pg.Pool): () => void {
  if (!getConfig().enableRadarScheduler) {
    return () => {};
  }

  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    let lockClient: pg.PoolClient | null = null;
    let lockAcquired = false;
    try {
      // Distributed PostgreSQL advisory lock prevents duplicate ticks across multi-instance deployments
      lockClient = await pool.connect();
      const lockRes = await lockClient.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [RADAR_ADVISORY_LOCK_KEY],
      );
      lockAcquired = Boolean(lockRes.rows[0]?.acquired);
      if (!lockAcquired) return;

      // 1. Optional automated source sync (OFF by default to prevent unattended API spend; trigger manually in UI or enable via ENABLE_AUTO_SOURCE_SYNC=true)
      if (getConfig().enableAutoSourceSync) {
        const due = await pool.query<{ workspace_id: string; connector_type: string }>(
          `SELECT workspace_id, connector_type
           FROM source_connectors
           WHERE enabled = TRUE
             AND (
               last_sync_at IS NULL
               OR last_sync_at + (schedule_minutes || ' minutes')::interval <= NOW()
             )
           ORDER BY last_sync_at ASC NULLS FIRST
           LIMIT 1`,
        );
        for (const row of due.rows) {
          await runConnectorSync(pool, row.workspace_id, row.connector_type, 'RADAR');
        }
      }

      // 2. Poll IMAP mailboxes every 10 minutes for replies/bounces
      const mailboxesDue = await pool.query<{ workspace_id: string }>(
        `SELECT DISTINCT workspace_id FROM mail_accounts
         WHERE user_id IS NOT NULL AND enabled AND last_status IN ('VERIFIED','IMAP_ERROR') AND imap_host <> ''
           AND (last_checked_at IS NULL OR last_checked_at + INTERVAL '10 minutes' <= NOW())`,
      );
      for (const ws of mailboxesDue.rows) {
        await pollImapRepliesAndBounces(pool, ws.workspace_id);
      }

      // 3. Transition overdue SENT opportunities to FOLLOW_UP_DUE and pre-generate Step 2/3 follow-up drafts
      await processDueFollowups(pool);
    } catch (err) {
      console.error('[radar] tick error:', err instanceof Error ? err.message : String(err));
    } finally {
      if (lockClient) {
        if (lockAcquired) {
          await lockClient.query('SELECT pg_advisory_unlock($1)', [RADAR_ADVISORY_LOCK_KEY]).catch(() => undefined);
        }
        lockClient.release();
      }
      running = false;
    }
  };

  const timer = setInterval(tick, 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
