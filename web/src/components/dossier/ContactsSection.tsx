import { memo, useState } from 'react';
import { ArrowSquareOut } from '@phosphor-icons/react/ArrowSquareOut';
import { Check } from '@phosphor-icons/react/Check';
import { Copy } from '@phosphor-icons/react/Copy';
import { LinkedinLogo } from '@phosphor-icons/react/LinkedinLogo';
import { MapPin } from '@phosphor-icons/react/MapPin';
import { Phone } from '@phosphor-icons/react/Phone';
import { Plus } from '@phosphor-icons/react/Plus';
import { ShieldCheck } from '@phosphor-icons/react/ShieldCheck';
import { X } from '@phosphor-icons/react/X';
import type { BattlecardDetail } from '../../api';

interface ContactsSectionProps {
  brand: BattlecardDetail['brand'];
  contacts: BattlecardDetail['contacts'];
  selectedContactId: string;
  busyAction: string;
  onSelectContact: (contact: BattlecardDetail['contacts'][number]) => void;
  onVerifyContacts: () => void;
  onAddContact: (payload: { full_name: string; job_title: string; email: string; linkedin_url: string }) => Promise<boolean>;
  onRejectContact: (contact: BattlecardDetail['contacts'][number]) => void;
  onCopyText: (text: string, toastMsg: string) => Promise<boolean>;
  onCopyShippingLabel: () => Promise<boolean>;
}

function formatProviderTag(raw: string): string {
  if (!raw) return '';
  return raw
    .split('+')
    .map((p) => {
      if (p === 'SEC_EDGAR_FORM_D') return 'SEC Form D';
      if (p === 'UK_COMPANIES_HOUSE') return 'UK Companies House';
      if (p === 'LEGAL_IMPRESSUM_TEAM') return '法律/团队页';
      if (p === 'EXTERNAL_PR_SOCIAL') return '站外PR/社媒';
      if (p === 'AISA_WORK_EMAIL_TASK') return 'AIsa 寻址';
      if (p === 'AISA_FULLENRICH') return 'AIsa FullEnrich';
      if (p === 'AISA_FINDYMAIL') return 'AIsa Findymail';
      if (p === 'AISA_APOLLO_WATERFALL' || p === 'AISA_APOLLO_PEOPLE') return 'AIsa Apollo';
      if (p === 'AISA_HUNTER_DOMAIN') return 'AIsa Hunter';
      if (p === 'AISA_TRADE_CONTACTS') return 'AIsa 贸易库';
      if (p === 'EMAIL_PERMUTATOR_AISA') return 'AIsa 推演实测';
      if (p === 'EMAIL_PERMUTATOR_MV') return 'MV推演实测';
      if (p === 'EMAIL_PERMUTATOR_BB') return 'BounceBan实测';
      if (p === 'EMAIL_PERMUTATOR_SMTP') return 'SMTP推演实测';
      if (p === 'ICYPEAS_API') return 'Icypeas';
      if (p === 'FULLENRICH_API') return 'FullEnrich';
      if (p === 'PROSPEO_API') return 'Prospeo';
      if (p === 'HUNTER_API') return 'Hunter';
      if (p === 'APOLLO_API') return 'Apollo';
      if (p === 'LINKEDIN_PUBLIC_INDEX') return 'LinkedIn';
      if (p === 'SHOPIFY_STOREFRONT_PROBE') return '官网公开';
      if (p === 'MANUAL_ENTRY') return '人工录入';
      return p;
    })
    .join(' · ');
}

function deliverableLabel(status: string) {
  if (status === 'CS_BLOCKED') return '客服号已拦截';
  if (status === 'DELIVERABLE') return '实测绿标';
  if (status === 'MX_VALID') return '仅域名 MX';
  if (status === 'UNCHECKED') return '已记名录';
  if (status === 'CATCH_ALL') return 'Catch-all';
  if (status === 'LINKEDIN_ONLY') return '仅 LinkedIn';
  return status;
}

function deliverableTone(status: string) {
  if (status === 'DELIVERABLE' || status === 'MX_VALID') return 'tag-pine';
  if (status === 'CATCH_ALL' || status === 'UNCHECKED' || status === 'LINKEDIN_ONLY') return 'tag-ochre';
  return 'tag-vermilion';
}

function suggestEmailFormats(
  fullName: string,
  domain: string | null,
  learnedPattern?: string | null,
): Array<{ email: string; matchedPattern: boolean }> {
  if (!domain) return [];
  const cleanDom = domain.replace(/^www\./i, '').toLowerCase();
  const parts = fullName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .map((p) => p.toLowerCase())
    .filter((p) => p.length >= 2);
  if (parts.length < 2) return [];
  const [first, last] = [parts[0], parts[parts.length - 1]];
  const byPattern: Record<string, string> = {
    first: `${first}@${cleanDom}`,
    'first.last': `${first}.${last}@${cleanDom}`,
    'f.last': `${first[0]}.${last}@${cleanDom}`,
    flast: `${first[0]}${last}@${cleanDom}`,
    firstl: `${first}${last[0]}@${cleanDom}`,
    last: `${last}@${cleanDom}`,
  };
  const primary = learnedPattern && byPattern[learnedPattern] ? byPattern[learnedPattern] : '';
  const defaults = [`${first}@${cleanDom}`, `${first}.${last}@${cleanDom}`];
  const list = primary ? [primary, ...defaults.filter((e) => e !== primary)] : defaults;
  return list.slice(0, 2).map((email, idx) => ({ email, matchedPattern: Boolean(primary && idx === 0) }));
}

export const ContactsSection = memo(function ContactsSection({
  brand,
  contacts,
  selectedContactId,
  busyAction,
  onSelectContact,
  onVerifyContacts,
  onAddContact,
  onRejectContact,
  onCopyText,
  onCopyShippingLabel,
}: ContactsSectionProps) {
  const [showAddContact, setShowAddContact] = useState(false);
  const [newContact, setNewContact] = useState({ full_name: '', job_title: '', email: '', linkedin_url: '' });
  const [copiedId, setCopiedId] = useState<string>('');

  function flashCopied(id: string) {
    setCopiedId(id);
    setTimeout(() => {
      setCopiedId((cur) => (cur === id ? '' : cur));
    }, 1600);
  }

  async function submitNewContact() {
    if (!newContact.full_name.trim()) return;
    const ok = await onAddContact(newContact);
    if (ok) {
      setNewContact({ full_name: '', job_title: '', email: '', linkedin_url: '' });
      setShowAddContact(false);
    }
  }

  return (
    <section>
      <div className="sec-head">
        <h2 className="sec-title">决策人</h2>
        <div className="sec-actions">
          <button
            type="button"
            onClick={onVerifyContacts}
            disabled={busyAction === 'VERIFY_CONTACTS'}
            title="通过直连 SMTP/Catch-All、MillionVerifier、电话类型识别与高管在职反查一键核验联系方式"
            className="btn-soft btn-xs"
          >
            <ShieldCheck size={12} className={busyAction === 'VERIFY_CONTACTS' ? 'spinning' : ''} />
            {busyAction === 'VERIFY_CONTACTS' ? '核验中…' : '一键核验'}
          </button>
          <button
            type="button"
            onClick={() => setShowAddContact((v) => !v)}
            className="btn-ghost btn-xs"
            aria-expanded={showAddContact}
          >
            <Plus size={12} /> 补充联系人
          </button>
        </div>
      </div>

      {typeof brand.metadata?.contact_verification_summary === 'string' &&
        brand.metadata.contact_verification_summary && (
          <div className="alert alert-pine" style={{ marginTop: 10, display: 'flex', gap: 6 }}>
            <ShieldCheck size={13} style={{ flex: '0 0 auto', marginTop: 2 }} />
            <span>{brand.metadata.contact_verification_summary}</span>
          </div>
        )}

      {showAddContact && (
        <div className="inline-form">
          <div className="grid-2">
            <input
              placeholder="姓名 / 职能称呼 *"
              value={newContact.full_name}
              onChange={(e) => setNewContact((c) => ({ ...c, full_name: e.target.value }))}
              className="field-input"
            />
            <input
              placeholder="职位 (如 VP Operations)"
              value={newContact.job_title}
              onChange={(e) => setNewContact((c) => ({ ...c, job_title: e.target.value }))}
              className="field-input"
            />
            <input
              placeholder="商务邮箱"
              value={newContact.email}
              onChange={(e) => setNewContact((c) => ({ ...c, email: e.target.value }))}
              className="field-input"
            />
            <input
              placeholder="LinkedIn 链接"
              value={newContact.linkedin_url}
              onChange={(e) => setNewContact((c) => ({ ...c, linkedin_url: e.target.value }))}
              className="field-input"
            />
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              onClick={submitNewContact}
              disabled={busyAction === 'ADD_CONTACT' || !newContact.full_name.trim()}
              className="btn-ink btn-sm"
            >
              保存并实时 MX 核验
            </button>
            <button type="button" onClick={() => setShowAddContact(false)} className="btn-outline btn-sm">
              取消
            </button>
          </div>
        </div>
      )}

      {contacts.length === 0 ? (
        <div className="alert alert-ochre" style={{ marginTop: 10 }}>
          <strong style={{ display: 'block', marginBottom: 2 }}>尚未找到有效决策人</strong>
          可通过「数据源」使用 AIsa 统一主通道自动深挖决策人，或点击右上角「补充联系人」。
        </div>
      ) : (
        <div className="contact-list">
          {contacts.map((c) => {
            const isIrrelevant = c.seniority_role === 'OTHER_IRRELEVANT';
            const blocked = !c.eligible;
            const selected = c.id === selectedContactId;
            const providerTag = formatProviderTag(c.source_provider);
            const checks = brand.metadata?.contact_tenure_checks as
              | Record<string, { status?: string; evidence?: string }>
              | undefined;
            const chk = checks?.[c.id];
            const isEmailCopied = copiedId === `email-${c.id}`;
            return (
              <label
                key={c.id}
                className={`contact-item${blocked ? ' is-blocked' : ''}${selected ? ' is-selected' : ''}`}
              >
                <input
                  type="radio"
                  name="battle-contact"
                  disabled={blocked}
                  checked={selected}
                  onChange={() => onSelectContact(c)}
                  className="sr-only"
                />
                <span className="contact-radio" aria-hidden="true" />
                <span className="contact-main">
                  <span className="contact-name-line">
                    <span className="contact-name">{c.full_name}</span>
                    {c.job_title && <span className="contact-title">{c.job_title}</span>}
                    {isIrrelevant && <span className="tag tag-ochre">非采购职能</span>}
                    {c.tenure_status === 'ACTIVE_CONFIRMED' && (
                      <span
                        title={chk?.evidence || c.verification_notes || '公开履历核验在职'}
                        className="tag tag-pine"
                      >
                        在职已核验
                      </span>
                    )}
                    {c.tenure_status === 'LIKELY_DEPARTED' && (
                      <span
                        title={chk?.evidence || c.verification_notes || '公开履历疑似已离职'}
                        className="tag tag-ochre"
                      >
                        疑似已离职
                      </span>
                    )}
                    {typeof c.confidence_score === 'number' && c.confidence_score > 0 && (
                      <span
                        title={c.verification_notes || `联系人综合置信度 ${c.confidence_score}%`}
                        className={`tag tag-mono${c.confidence_score >= 85 ? ' tag-pine' : ''}`}
                      >
                        {c.confidence_score}%
                      </span>
                    )}
                  </span>
                  <span className="contact-email-row">
                    <span className="contact-email">
                      {c.email ||
                        (c.source_provider.includes('SEC_EDGAR')
                          ? 'SEC 备案高管（任职需核实）'
                          : c.linkedin_url
                            ? '仅 LinkedIn 通道'
                            : '待补全邮箱')}
                    </span>
                    {c.email && !blocked && (
                      <button
                        type="button"
                        className="copy-mini-btn"
                        title="复制邮箱"
                        aria-label={`复制 ${c.full_name} 的邮箱`}
                        onClick={async (e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (await onCopyText(c.email, `已复制邮箱 ${c.email}`)) {
                            flashCopied(`email-${c.id}`);
                          }
                        }}
                      >
                        <span className={`icon-morph${isEmailCopied ? ' is-done' : ''}`}>
                          <span className="im-default"><Copy size={12} /></span>
                          <span className="im-done"><Check size={12} weight="bold" /></span>
                        </span>
                      </button>
                    )}
                  </span>
                  {!c.email && !blocked && brand.normalized_domain && (() => {
                    const learnedPat =
                      typeof brand.metadata?.learned_email_pattern === 'string'
                        ? brand.metadata.learned_email_pattern
                        : null;
                    const guesses = suggestEmailFormats(c.full_name, brand.normalized_domain, learnedPat);
                    if (!guesses.length) return null;
                    return (
                      <span className="guess-row">
                        <span>{learnedPat ? `已学得规律(${learnedPat}):` : '推测格式(未核验):'}</span>
                        {guesses.map((g) => (
                          <button
                            key={g.email}
                            type="button"
                            onClick={async (e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              await onCopyText(
                                g.email,
                                `已复制邮箱 ${g.email}${g.matchedPattern ? '（匹配同域名规律，建议核验后发送）' : '（请核验后再发）'}`,
                              );
                            }}
                            className={`guess-chip${g.matchedPattern ? ' match' : ''}`}
                          >
                            {g.email}
                          </button>
                        ))}
                      </span>
                    );
                  })()}
                  <span className="contact-badges">
                    {providerTag && <span className="tag">{providerTag}</span>}
                    <span className={`tag ${deliverableTone(c.deliverability)}`}>
                      {deliverableLabel(c.deliverability)}
                    </span>
                  </span>
                </span>
                <span className="contact-side">
                  {c.source_url && c.source_url !== c.linkedin_url && (
                    <a
                      href={c.source_url}
                      target="_blank"
                      rel="noreferrer"
                      title="查看联系人出处原文"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <ArrowSquareOut size={13} />
                    </a>
                  )}
                  {c.linkedin_url && (
                    <a
                      href={c.linkedin_url}
                      target="_blank"
                      rel="noreferrer"
                      className="li"
                      onClick={(e) => e.stopPropagation()}
                      title="LinkedIn 主页"
                    >
                      <LinkedinLogo size={14} weight="fill" />
                    </a>
                  )}
                  <button
                    type="button"
                    title="标记此联系人错误/不属于该公司（永久屏蔽，后续同步不再恢复）"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onRejectContact(c);
                    }}
                    className="reject-btn"
                    aria-label={`屏蔽错误联系人 ${c.full_name}`}
                  >
                    <X size={13} />
                  </button>
                </span>
              </label>
            );
          })}
        </div>
      )}

      {Boolean(brand.metadata?.hq_address || brand.metadata?.hq_phone) && (
        <div className="shipping-box">
          <div className="shipping-top">
            <b>
              <MapPin size={12} />
              实体寄样与直拨通道
              {typeof brand.metadata?.sec_entity_name === 'string' && (
                <span style={{ fontWeight: 400, color: 'var(--muted)' }}>({brand.metadata.sec_entity_name})</span>
              )}
            </b>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {typeof brand.metadata?.sec_filing_url === 'string' && brand.metadata.sec_filing_url && (
                <a href={brand.metadata.sec_filing_url} target="_blank" rel="noreferrer" className="link-pine">
                  SEC 原件 <ArrowSquareOut size={10} />
                </a>
              )}
              {typeof brand.metadata?.usaspending_url === 'string' && brand.metadata.usaspending_url && (
                <a href={brand.metadata.usaspending_url} target="_blank" rel="noreferrer" className="link-pine">
                  中标 PO 档案 <ArrowSquareOut size={10} />
                </a>
              )}
              <button
                type="button"
                onClick={async () => {
                  if (await onCopyShippingLabel()) flashCopied('shipping');
                }}
                className="btn-soft btn-xs"
              >
                <span className={`icon-morph${copiedId === 'shipping' ? ' is-done' : ''}`}>
                  <span className="im-default"><Copy size={11} /></span>
                  <span className="im-done"><Check size={11} weight="bold" /></span>
                </span>
                {copiedId === 'shipping' ? '已复制面单' : '复制寄样面单'}
              </button>
            </div>
          </div>
          {typeof brand.metadata?.hq_address === 'string' && brand.metadata.hq_address && (
            <div className="shipping-address">{brand.metadata.hq_address}</div>
          )}
          {typeof brand.metadata?.hq_phone === 'string' && brand.metadata.hq_phone && (
            <div className="shipping-phone">
              <Phone size={11} /> 直拨: {brand.metadata.hq_phone}
            </div>
          )}
        </div>
      )}
    </section>
  );
});
