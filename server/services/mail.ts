import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import type pg from 'pg';
import { withTransaction } from '../db/pool.ts';
import { sealSecret, unsealSecret } from '../config.ts';
import { recomputeConnectorAttributionStats } from './pipeline.ts';

export class MailError extends Error {
  constructor(message: string, readonly status = 422) { super(message); }
}

export interface MailboxInput {
  sender_name: string;
  sender_email: string;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: boolean;
  smtp_user: string;
  smtp_pass?: string;
  imap_host?: string;
  imap_port?: number;
  imap_secure?: boolean;
  daily_send_limit?: number;
}

export async function saveAndVerifyMailbox(
  pool: pg.Pool,
  workspaceId: string,
  userId: string,
  input: MailboxInput,
): Promise<{ id: string; status: string; error?: string }> {
  const existing = (
    await pool.query<{ user_id: string | null; smtp_pass_enc: string; smtp_host: string; smtp_user: string; imap_host: string }>(
      'SELECT user_id, smtp_pass_enc, smtp_host, smtp_user, imap_host FROM mail_accounts WHERE workspace_id = $1 AND sender_email = $2',
      [workspaceId, input.sender_email.trim().toLowerCase()],
    )
  ).rows[0];

  const reclaim = existing?.user_id === null;
  if (reclaim) {
    const owner = await pool.query(
      "SELECT 1 FROM users WHERE id = $1 AND workspace_id = $2 AND role = 'OWNER' AND status = 'ACTIVE'",
      [userId, workspaceId],
    );
    if (!owner.rowCount) throw new MailError('请由工作区负责人重新绑定无主邮箱', 403);
    if (!input.smtp_pass?.trim()) throw new MailError('重新绑定邮箱必须提供新的授权码');
  } else if (existing && existing.user_id !== userId) {
    throw new MailError('该邮箱已绑定其他成员', 409);
  }
  if (existing && !input.smtp_pass?.trim() && (existing.smtp_host !== input.smtp_host.trim() ||
      existing.smtp_user !== input.smtp_user.trim() || existing.imap_host !== (input.imap_host || '').trim())) {
    throw new MailError('更改邮箱服务器或账号时请重新填写授权码');
  }
  const passPlain = input.smtp_pass?.trim() || (existing ? unsealSecret(existing.smtp_pass_enc) : '');
  if (!passPlain) {
    throw new MailError('请填写邮箱授权码 / SMTP 密码');
  }

  let verifyStatus = 'VERIFIED';
  let verifyError = '';
  try {
    const transporter = nodemailer.createTransport({
      host: input.smtp_host.trim(),
      port: Number(input.smtp_port) || 465,
      secure: input.smtp_secure !== false,
      auth: { user: input.smtp_user.trim(), pass: passPlain },
      connectionTimeout: 10_000,
    });
    await transporter.verify();
  } catch (err) {
    if (reclaim) throw new MailError('SMTP 验证失败，未重新绑定邮箱');
    verifyStatus = 'ERROR';
    verifyError = err instanceof Error ? err.message : String(err);
  }

  const encrypted = sealSecret(passPlain);
  const dailyLimit = Math.max(5, Math.min(200, Number(input.daily_send_limit) || 40));
  const res = await pool.query<{ id: string }>(
    `INSERT INTO mail_accounts (
      workspace_id, user_id, sender_name, sender_email, smtp_host, smtp_port, smtp_secure,
      smtp_user, smtp_pass_enc, imap_host, imap_port, imap_secure, daily_send_limit, enabled, last_checked_at, last_status, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$14,TRUE,NOW(),$13,NOW())
    ON CONFLICT (workspace_id, sender_email) DO UPDATE SET
      user_id = EXCLUDED.user_id,
      sender_name = EXCLUDED.sender_name,
      smtp_host = EXCLUDED.smtp_host,
      smtp_port = EXCLUDED.smtp_port,
      smtp_secure = EXCLUDED.smtp_secure,
      smtp_user = EXCLUDED.smtp_user,
      smtp_pass_enc = EXCLUDED.smtp_pass_enc,
      imap_host = EXCLUDED.imap_host,
      imap_port = EXCLUDED.imap_port,
      imap_secure = EXCLUDED.imap_secure,
      daily_send_limit = EXCLUDED.daily_send_limit,
      enabled = TRUE,
      last_checked_at = NOW(),
      last_status = EXCLUDED.last_status,
      updated_at = NOW()
    WHERE mail_accounts.user_id = EXCLUDED.user_id OR ($15 AND mail_accounts.user_id IS NULL)
    RETURNING id`,
    [
      workspaceId,
      userId,
      input.sender_name.replace(/[\r\n"]/g, ' ').trim(),
      input.sender_email.trim().toLowerCase(),
      input.smtp_host.trim(),
      Number(input.smtp_port) || 465,
      input.smtp_secure !== false,
      input.smtp_user.trim(),
      encrypted,
      (input.imap_host || '').trim(),
      Number(input.imap_port) || 993,
      input.imap_secure !== false,
      verifyStatus,
      dailyLimit,
      reclaim,
    ],
  );

  if (!res.rowCount) throw new MailError('该邮箱已绑定其他成员', 409);
  return { id: res.rows[0].id, status: verifyStatus, error: verifyError || undefined };
}

export async function approveAndDispatchMessage(
  pool: pg.Pool,
  workspaceId: string,
  messageId: string,
  actorName: string,
  options: { userId?: string; subject?: string; body?: string; contactId?: string; mode?: 'SMTP' | 'COPY_MARK_SENT' | 'COPY_ONLY' } = {},
): Promise<{ status: string; mode: string; messageIdHeader: string }> {
  const result = await withTransaction(pool, async client => {
    // Lock the opportunity before the message, in the same order as merge and manual replies.
    await client.query(
      `SELECT id FROM opportunities WHERE workspace_id = $1 AND id = (
         SELECT opportunity_id FROM outreach_messages WHERE workspace_id = $1 AND id = $2
       ) FOR UPDATE`, [workspaceId, messageId],
    );
    const msgRes = await client.query<{
      id: string;
      opportunity_id: string;
      step_number: number;
      sent_at: Date | null;
      contact_id: string | null;
      channel: string;
      subject: string;
      body: string;
      status: string;
      needs_review: boolean;
    }>(
      `SELECT id, opportunity_id, contact_id, channel, subject, body, status, step_number, sent_at,
              EXISTS (SELECT 1 FROM drafts_needing_review r WHERE r.id = m.id) AS needs_review
       FROM outreach_messages m WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [messageId, workspaceId],
    );
    const msg = msgRes.rows[0];
    if (!msg) throw new MailError('开发信草稿不存在');

    if (msg.needs_review) throw new MailError('草稿引用的证据已失效，请重写后再发送', 409);
    if (options.mode === 'COPY_ONLY') return { status: msg.status, mode: 'COPY_ONLY', messageIdHeader: '' };
    if (msg.sent_at || !['DRAFT', 'COPIED'].includes(msg.status)) throw new MailError('此邮件已处理，请勿重复发送', 409);
    if (options.mode !== 'COPY_MARK_SENT' && (options.mode !== 'SMTP' || msg.channel !== 'EMAIL')) {
      throw new MailError('请选择有效的发送方式');
    }
    const contactId = options.contactId || msg.contact_id;
    if (!contactId) throw new MailError('请先选择一位有效联系人');

    const contactRes = await client.query<{
      id: string;
      email: string;
      deliverability: string;
    }>(
      `SELECT c.id, c.email, c.deliverability FROM eligible_contacts c
       JOIN opportunities o ON o.brand_id = c.brand_id AND o.workspace_id = c.workspace_id
       WHERE c.id = $1 AND c.workspace_id = $2 AND o.id = $3 FOR UPDATE OF c`,
      [contactId, workspaceId, msg.opportunity_id],
    );
    const contact = contactRes.rows[0];
    if (!contact) throw new MailError('联系人不存在或已不适合联系，请重新选择');

    const nextSubject = options.subject !== undefined ? options.subject.trim() : msg.subject;
    const nextBody = options.body !== undefined ? options.body.trim() : msg.body;

    if (msg.channel === 'EMAIL') {
      if (!contact.email || contact.deliverability === 'INVALID' || contact.deliverability === 'CS_BLOCKED') {
        throw new MailError(`联系人邮箱状态为 ${contact.deliverability}，禁止发送`);
      }
      const domain = contact.email.split('@')[1]?.toLowerCase() || '';
      const supp = await client.query(
        'SELECT 1 FROM suppression_list WHERE workspace_id = $1 AND email_or_domain IN ($2, $3) LIMIT 1',
        [workspaceId, contact.email.toLowerCase(), domain],
      );
      if (supp.rows.length > 0) {
        throw new MailError(`联系人 ${contact.email} 处于组织禁联名单中，已强制拦截发送`);
      }
    }

    const mailbox = options.mode === 'SMTP' ? (
      await client.query<{
        id: string;
        sender_name: string;
        sender_email: string;
        smtp_host: string;
        smtp_port: number;
        smtp_secure: boolean;
        smtp_user: string;
        smtp_pass_enc: string;
        daily_send_limit: number;
      }>(
        `SELECT id, sender_name, sender_email, smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass_enc,
                COALESCE(daily_send_limit, 40) AS daily_send_limit
         FROM mail_accounts WHERE workspace_id = $1 AND user_id = $2 AND enabled AND last_status IN ('VERIFIED','IMAP_ERROR')
         ORDER BY updated_at DESC, id LIMIT 1 FOR UPDATE`,
        [workspaceId, options.userId],
      )
    ).rows[0] : null;

    let messageIdHeader = '';
    let dispatchMode = 'COPY_MARK_SENT';

    if (options.mode === 'SMTP') {
      if (!mailbox) throw new MailError('请先在工厂设置中绑定并验证个人发件邮箱');
      // Domain reputation guardrail: enforce per-mailbox daily send cap & same-contact 24h cooldown
      const sentToday = Number(
        (
          await client.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM outreach_messages
             WHERE workspace_id = $1 AND channel = 'EMAIL' AND status IN ('SENT','REPLIED','BOUNCED')
               AND mail_account_id = $2 AND sent_at >= NOW() - INTERVAL '24 hours'`,
            [workspaceId, mailbox.id],
          )
        ).rows[0]?.n || 0,
      );
      if (sentToday >= mailbox.daily_send_limit) {
        throw new MailError(`为保护企业邮箱域名信誉，已达 24 小时发送上限 (${sentToday}/${mailbox.daily_send_limit})，请明日再发或调高限额`);
      }

      const recentDup = await client.query<{ id: string }>(
        `SELECT id FROM outreach_messages
         WHERE workspace_id = $1 AND contact_id = $2 AND channel = 'EMAIL'
           AND sent_at >= NOW() - INTERVAL '24 hours'
         LIMIT 1`,
        [workspaceId, contact.id],
      );
      if (recentDup.rows.length > 0) {
        throw new MailError(`近 24 小时内已向 ${contact.email} 发送过开发信，已自动防重拦截`);
      }

      const safeSenderName = mailbox.sender_name.replace(/[\r\n"<>]/g, ' ').trim() || 'LANCCO';
      const pass = unsealSecret(mailbox.smtp_pass_enc);
      const transporter = nodemailer.createTransport({
        host: mailbox.smtp_host,
        connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000,
        port: mailbox.smtp_port,
        secure: mailbox.smtp_secure,
        auth: { user: mailbox.smtp_user, pass },
      });
      const info = await transporter.sendMail({
        from: `"${safeSenderName}" <${mailbox.sender_email}>`,
        to: contact.email,
        subject: nextSubject,
        text: nextBody,
      });
      messageIdHeader = String(info.messageId || '');
      dispatchMode = 'SMTP_SENT';
    }

    await client.query(
      `UPDATE outreach_messages
       SET contact_id = $2, subject = $3, body = $4, status = 'SENT',
           smtp_message_id = $5, approved_by = $6, mail_account_id = $7, recipient_email = $8,
           sent_at = clock_timestamp(), updated_at = NOW()
       WHERE id = $1`,
      [msg.id, contact.id, nextSubject, nextBody, messageIdHeader, actorName, mailbox?.id ?? null, msg.channel === 'EMAIL' ? contact.email.toLowerCase() : ''],
    );

    await client.query(
      `UPDATE opportunities
       SET status = CASE WHEN status IN ('READY_FOR_BATTLE','HIGH_FIT_NEEDS_CONTACT','WATCHLIST','FOLLOW_UP_DUE') THEN 'SENT' ELSE status END,
           assigned_to = COALESCE(NULLIF(assigned_to,''), $2),
           next_followup_at = CASE WHEN $3::int < 3 THEN NOW() + INTERVAL '4 days' END,
           updated_at = NOW()
       WHERE id = $1`,
      [msg.opportunity_id, actorName, msg.step_number],
    );

    return { status: 'SENT', mode: dispatchMode, messageIdHeader };
  });
  if (result.mode !== 'COPY_ONLY') {
    await recomputeConnectorAttributionStats(pool, workspaceId).catch(err => console.error('[mail] attribution', err));
  }
  return result;
}

export function classifyInboundReply(subject: string, bodyText: string): {
  isBounce: boolean;
  isAutoReply: boolean;
  sentiment: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'BOUNCED';
  isUnsubscribe: boolean;
} {
  const full = `${subject}\n${bodyText}`.toLowerCase();
  if (/(delivery status notification|undeliverable|address rejected|550 5\.1\.1|550-5\.1\.1|mailbox unavailable|user unknown|returned mail|mail delivery failed|recipient address rejected)/i.test(full)) {
    return { isBounce: true, isAutoReply: false, sentiment: 'BOUNCED', isUnsubscribe: false };
  }
  if (
    /auto-submitted:\s*auto-(?:replied|generated)|x-auto-response-suppress:|precedence:\s*(?:bulk|auto_reply|junk)/i.test(full) ||
    /(out of office|automatic reply|auto-?reply|i am currently out of the office|away from the office|vacation responder|on parental leave|on pto)/i.test(subject + '\n' + bodyText.slice(0, 1200))
  ) {
    return { isBounce: false, isAutoReply: true, sentiment: 'NEUTRAL', isUnsubscribe: false };
  }
  if (/(unsubscribe|opt out|stop emailing|remove me|do not contact|not interested|no thank|take me off)/i.test(full)) {
    return {
      isBounce: false,
      isAutoReply: false,
      sentiment: 'NEGATIVE',
      isUnsubscribe: /unsubscribe|opt out|stop emailing|remove me|do not contact|take me off/i.test(full),
    };
  }
  if (/(sample|spec|quote|pricing|moq|catalog|call|meeting|schedule|send more|interested|let's talk|sounds good|happy to chat|send over)/i.test(full)) {
    return { isBounce: false, isAutoReply: false, sentiment: 'POSITIVE', isUnsubscribe: false };
  }
  return { isBounce: false, isAutoReply: false, sentiment: 'NEUTRAL', isUnsubscribe: false };
}

export async function pollImapRepliesAndBounces(
  pool: pg.Pool,
  workspaceId: string,
  userId?: string,
): Promise<{ checkedMailboxes: number; bouncesDetected: number; repliesDetected: number }> {
  const mailboxes = await pool.query<{
    id: string;
    imap_host: string;
    imap_port: number;
    imap_secure: boolean;
    smtp_user: string;
    smtp_pass_enc: string;
  }>(
    `SELECT id, imap_host, imap_port, imap_secure, smtp_user, smtp_pass_enc
     FROM mail_accounts WHERE workspace_id = $1 AND enabled AND last_status IN ('VERIFIED','IMAP_ERROR')
       AND user_id IS NOT NULL AND imap_host <> '' AND ($2::uuid IS NULL OR user_id = $2)`,
    [workspaceId, userId],
  );

  let checkedMailboxes = 0;
  let bouncesDetected = 0;
  let repliesDetected = 0;

  const sentMsgs = await pool.query<{
    id: string;
    opportunity_id: string;
    contact_id: string | null;
    smtp_message_id: string;
    contact_email: string;
    sent_at: Date;
    mail_account_id: string | null;
    status: string;
  }>(
    `SELECT m.id, m.opportunity_id, m.contact_id, m.smtp_message_id, m.mail_account_id, m.status, m.sent_at,
            COALESCE(NULLIF(m.recipient_email,''), c.email) AS contact_email
     FROM outreach_messages m
     LEFT JOIN contacts c ON c.id = m.contact_id
     WHERE m.workspace_id = $1 AND m.status IN ('SENT','REPLIED') AND m.channel = 'EMAIL'
       AND m.sent_at IS NOT NULL AND m.smtp_message_id <> '' ORDER BY m.sent_at DESC`,
    [workspaceId],
  );

  for (const mb of mailboxes.rows) {
    const candidates = sentMsgs.rows.filter(m => !m.mail_account_id || m.mail_account_id === mb.id);
    if (!candidates.length) {
      await pool.query('UPDATE mail_accounts SET last_checked_at = NOW() WHERE id = $1', [mb.id]);
      continue;
    }
    checkedMailboxes++;
    const client = new ImapFlow({
      host: mb.imap_host,
      port: mb.imap_port || 993,
      secure: mb.imap_secure !== false,
      auth: { user: mb.smtp_user, pass: unsealSecret(mb.smtp_pass_enc) },
      logger: false,
    });
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX');
      try {
        const since = new Date(Date.now() - 14 * 86_400_000);
        const validity = client.mailbox && client.mailbox.uidValidity;
        for await (const msg of client.fetch({ since }, { uid: true, envelope: true, internalDate: true, source: true })) {
          const fromAddr = msg.envelope?.from?.[0]?.address?.toLowerCase() || '';
          const subj = msg.envelope?.subject || '';
          const inReplyTo = msg.envelope?.inReplyTo || '';
          const rawStr = msg.source ? msg.source.toString('utf8').slice(0, 8000) : '';
          const rawLower = rawStr.toLowerCase();
          const cls = classifyInboundReply(subj, rawStr);
          const isBounceSender = cls.isBounce || /mailer-daemon|postmaster/i.test(fromAddr);

          // Skip automated Out-of-Office responses so they never pollute reply conversion stats
          if (!isBounceSender && cls.isAutoReply) continue;

          const headers = rawStr.split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, ' ');
          const references = headers.match(/^references:\s*(.*)$/im)?.[1] || '';
          const parent = inReplyTo || headers.match(/^in-reply-to:\s*(.*)$/im)?.[1] || '';
          const ids = [...parent.split(/\s+/), ...references.split(/\s+/).reverse()].filter(Boolean);
          const arrived = new Date(msg.internalDate || 0).getTime();
          const sentByCustomer = msg.envelope?.date?.getTime() ?? arrived;
          // Exact threading uses server time (IMAP precision is seconds), not the sender's clock.
          let matched = ids.map(id => candidates.find(m => m.smtp_message_id === id &&
            (!arrived || arrived + 999 >= m.sent_at.getTime()))).find(Boolean);
          if (!matched && arrived && (!ids.length || isBounceSender)) {
            matched = candidates.find(m => m.mail_account_id === mb.id && m.contact_email &&
              arrived >= m.sent_at.getTime() && sentByCustomer >= m.sent_at.getTime() &&
              (isBounceSender ? rawLower.includes(m.contact_email.toLowerCase()) : fromAddr === m.contact_email.toLowerCase()));
          }
          if (!matched) continue;
          const target = matched;
          const key = msg.envelope?.messageId || `${validity}:${msg.uid}`;
          if (target.status !== 'SENT' && !cls.isUnsubscribe && !isBounceSender) continue;
          const outcome = await withTransaction(pool, async db => {
            const claim = await db.query(
              `INSERT INTO processed_inbound_mail (mail_account_id, message_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
              [mb.id, key],
            );
            if (!claim.rowCount) return;
            if ((isBounceSender || cls.isUnsubscribe) && target.contact_email) {
              await db.query(
                `INSERT INTO suppression_list (workspace_id, email_or_domain, reason, source)
                 VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
                [workspaceId, target.contact_email.toLowerCase(), isBounceSender ? 'SMTP 硬退信自动熔断' : '客户回复要求退订',
                 isBounceSender ? 'IMAP_BOUNCE' : 'IMAP_UNSUBSCRIBE'],
              );
            }
            if (isBounceSender && target.contact_id) {
              await db.query("UPDATE contacts SET deliverability = 'INVALID' WHERE id = $1 AND lower(email) = lower($2)",
                [target.contact_id, target.contact_email]);
            }
            if (target.status !== 'SENT') return;
            await db.query('SELECT id FROM opportunities WHERE id = $1 FOR UPDATE', [target.opportunity_id]);
            const status = isBounceSender ? 'BOUNCED' : 'REPLIED';
            const updated = await db.query(
              `UPDATE outreach_messages SET status = $2, reply_sentiment = $3, reply_snippet = $4,
                 replied_at = CASE WHEN $2 = 'REPLIED' THEN $5::timestamptz ELSE NULL END, updated_at = NOW()
               WHERE id = $1 AND status = 'SENT'`,
              [target.id, status, isBounceSender ? 'BOUNCED' : cls.sentiment,
               (isBounceSender ? `${subj} (${fromAddr})` : subj).slice(0, 280), new Date(arrived || Date.now())],
            );
            if (!updated.rowCount) return;
            if (!isBounceSender) {
              await db.query(
                `UPDATE opportunities SET status = 'REPLIED', next_followup_at = NULL, updated_at = NOW()
                 WHERE id = $1 AND status IN ('SENT','FOLLOW_UP_DUE')`, [target.opportunity_id],
              );
            }
            return status;
          });
          if (outcome) {
            target.status = outcome;
            if (outcome === 'BOUNCED') bouncesDetected++;
            else repliesDetected++;
          }
        }
      } finally {
        lock.release();
      }
      await pool.query("UPDATE mail_accounts SET last_checked_at = NOW(), last_status = 'VERIFIED' WHERE id = $1 AND last_status IN ('VERIFIED','IMAP_ERROR')", [mb.id]);
    } catch (error) {
      console.error('[mail] IMAP scan failed', error instanceof Error ? error.message : String(error));
      await pool.query("UPDATE mail_accounts SET last_checked_at = NOW(), last_status = 'IMAP_ERROR' WHERE id = $1 AND last_status IN ('VERIFIED','IMAP_ERROR')", [mb.id]);
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  if (bouncesDetected > 0 || repliesDetected > 0) {
    await recomputeConnectorAttributionStats(pool, workspaceId);
  }
  return { checkedMailboxes, bouncesDetected, repliesDetected };
}
