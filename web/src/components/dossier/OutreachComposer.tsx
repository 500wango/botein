import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowClockwise } from '@phosphor-icons/react/ArrowClockwise';
import { Check } from '@phosphor-icons/react/Check';
import { CheckCircle } from '@phosphor-icons/react/CheckCircle';
import { Copy } from '@phosphor-icons/react/Copy';
import { EnvelopeSimple } from '@phosphor-icons/react/EnvelopeSimple';
import { Factory } from '@phosphor-icons/react/Factory';
import { LinkedinLogo } from '@phosphor-icons/react/LinkedinLogo';
import { PaperPlaneTilt } from '@phosphor-icons/react/PaperPlaneTilt';
import { Prohibit } from '@phosphor-icons/react/Prohibit';
import { COUNTRY_META, type BattlecardDetail } from '../../api';

interface OutreachComposerProps {
  detail: BattlecardDetail;
  channelTab: 'EMAIL' | 'LINKEDIN';
  stepTab: number;
  selectedContact: BattlecardDetail['contacts'][number] | null;
  greetingSyncNonce: number;
  busyAction: string;
  onSwitchChannel: (ch: 'EMAIL' | 'LINKEDIN') => void;
  onSwitchStep: (step: number) => void;
  onSwapSolutionCard: (cardId: string) => void;
  onGenerateFollowup: (step: 2 | 3) => void;
  onRegeneratePitch: (language: 'en' | 'local') => void;
  onDispatch: (mode: 'SMTP' | 'COPY_MARK_SENT' | 'COPY_ONLY', subject: string, body: string) => Promise<boolean>;
  onExclude: (category: string, train: boolean) => void;
  onJumpCitation: (cit: { kind: string; id: string; label: string; excerpt: string }) => void;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const latinWords = trimmed.match(/[A-Za-z0-9'-]+/g)?.length || 0;
  const cjkChars = trimmed.match(/[\u4e00-\u9fff]/g)?.length || 0;
  return latinWords + Math.round(cjkChars / 2);
}

export const OutreachComposer = memo(function OutreachComposer({
  detail,
  channelTab,
  stepTab,
  selectedContact,
  greetingSyncNonce,
  busyAction,
  onSwitchChannel,
  onSwitchStep,
  onSwapSolutionCard,
  onGenerateFollowup,
  onRegeneratePitch,
  onDispatch,
  onExclude,
  onJumpCitation,
}: OutreachComposerProps) {
  const activeMsg = useMemo(
    () => detail.messages.find((m) => m.channel === channelTab && m.step_number === stepTab),
    [detail.messages, channelTab, stepTab],
  );
  const emailStepMsg = useMemo(
    () => detail.messages.find((m) => m.channel === 'EMAIL' && m.step_number === stepTab),
    [detail.messages, stepTab],
  );
  const availableSteps = useMemo(
    () => [...new Set(detail.messages.map((m) => m.step_number))].sort((a, b) => a - b),
    [detail.messages],
  );

  const originalSubject = emailStepMsg?.subject || '';
  const originalBody = activeMsg?.body || '';

  const [draftSubject, setDraftSubject] = useState(originalSubject);
  const [draftBody, setDraftBody] = useState(originalBody);
  const [copiedMorph, setCopiedMorph] = useState(false);
  const [bodyFlash, setBodyFlash] = useState(false);

  const [showExcludeBox, setShowExcludeBox] = useState(false);
  const [excludeCategory, setExcludeCategory] = useState('SELF_MANUFACTURER');
  const [excludeTrain, setExcludeTrain] = useState(true);
  const excludeRef = useRef<HTMLDivElement>(null);

  // Sync draft when opportunity, channel, step, or generated message changes
  const msgKey = `${detail.opportunity.id}|${channelTab}|${stepTab}|${activeMsg?.id || ''}|${originalSubject}|${originalBody}`;
  const prevMsgKeyRef = useRef(msgKey);
  useEffect(() => {
    if (prevMsgKeyRef.current !== msgKey) {
      prevMsgKeyRef.current = msgKey;
      setDraftSubject(originalSubject);
      setDraftBody(originalBody);
      setShowExcludeBox(false);
    }
  }, [msgKey, originalSubject, originalBody]);

  // Sync opening greeting when user explicitly clicks a different contact
  const prevSyncNonceRef = useRef(greetingSyncNonce);
  useEffect(() => {
    if (greetingSyncNonce === prevSyncNonceRef.current) return;
    prevSyncNonceRef.current = greetingSyncNonce;
    if (!selectedContact) return;

    const nameClean = (selectedContact.full_name || '').trim();
    const isRealPerson =
      nameClean.split(/\s+/).length >= 2 &&
      !/^(Decision Maker|Business Contact|Wholesale|Storefront|Founder Inbox|General|Operations|Named Corporate)/i.test(nameClean);
    const firstName = isRealPerson ? nameClean.split(/\s+/)[0].replace(/[^A-Za-z'-]/g, '') : '';
    const shortBrand = detail.brand.canonical_name
      .replace(/^[\s‡†*•·]+/, '')
      .replace(/(?:[,.\-\s]+\b(?:inc|llc|ltd|corp|pbc|lp)\b\.?)+$/gi, '')
      .trim();
    const nextGreeting = firstName && /^[A-Z][a-z]/.test(firstName) ? `Hi ${firstName}` : `Hi ${shortBrand} team`;
    setDraftBody((prev) => {
      const next = prev.replace(/^(Hi\s+[^\n,—–]+?)([,—–])/i, `${nextGreeting}$2`);
      if (next !== prev) {
        setBodyFlash(true);
        setTimeout(() => setBodyFlash(false), 900);
      }
      return next;
    });
  }, [greetingSyncNonce, selectedContact, detail.brand.canonical_name]);

  // Close exclude popover on outside click or Escape
  useEffect(() => {
    if (!showExcludeBox) return;
    const onPointerDown = (e: MouseEvent) => {
      if (excludeRef.current && !excludeRef.current.contains(e.target as Node)) {
        setShowExcludeBox(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowExcludeBox(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [showExcludeBox]);

  // Global keyboard shortcuts when not typing: C to copy, E/L for channel
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'e' || e.key === 'E') {
        onSwitchChannel('EMAIL');
      } else if (e.key === 'l' || e.key === 'L') {
        onSwitchChannel('LINKEDIN');
      } else if ((e.key === 'c' || e.key === 'C') && activeMsg) {
        void handleCopyOnly();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const canSend = Boolean(activeMsg && !activeMsg.needs_review && !activeMsg.sent_at && ['DRAFT', 'COPIED'].includes(activeMsg.status));
  const isDirty = draftBody !== originalBody || (channelTab === 'EMAIL' && draftSubject !== originalSubject);
  const words = useMemo(() => countWords(draftBody), [draftBody]);
  const wordTone =
    channelTab === 'LINKEDIN'
      ? words <= 65
        ? 'tag-pine'
        : 'tag-ochre'
      : words >= 45 && words <= 140
        ? 'tag-pine'
        : words > 165
          ? 'tag-ochre'
          : '';

  async function handleCopyOnly() {
    if (!activeMsg || activeMsg.needs_review) return;
    const ok = await onDispatch('COPY_ONLY', draftSubject, draftBody);
    if (ok) {
      setCopiedMorph(true);
      setTimeout(() => setCopiedMorph(false), 1600);
    }
  }

  function handleComposerKeyDown(e: React.KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && activeMsg && !busyAction) {
      e.preventDefault();
      if (channelTab === 'EMAIL' && canSend) {
        void onDispatch(detail.sender_email ? 'SMTP' : 'COPY_ONLY', draftSubject, draftBody);
      } else if (canSend) {
        void onDispatch('COPY_MARK_SENT', draftSubject, draftBody);
      }
    }
  }

  const cCode = (detail.market_rankings?.[0]?.country_code || detail.brand.hq_country || 'US').toUpperCase();
  const localCountryMeta = COUNTRY_META[cCode];

  return (
    <section id="dossier-composer" className="composer" aria-label="开发信">
      <div className="composer-head">
        <div className="c-title">
          <h3>开发信</h3>
          <span>STEP {stepTab}</span>
          {isDirty && <span className="tag tag-ochre" style={{ height: 18, fontSize: 10 }}>已编辑</span>}
        </div>
        <div className="c-tabs" role="tablist" aria-label="发送渠道">
          <button
            type="button"
            role="tab"
            aria-selected={channelTab === 'EMAIL'}
            onClick={() => onSwitchChannel('EMAIL')}
            className={`c-tab${channelTab === 'EMAIL' ? ' active' : ''}`}
          >
            <EnvelopeSimple size={12} /> Email
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={channelTab === 'LINKEDIN'}
            onClick={() => onSwitchChannel('LINKEDIN')}
            className={`c-tab${channelTab === 'LINKEDIN' ? ' active' : ''}`}
          >
            <LinkedinLogo size={12} /> LinkedIn
          </button>
        </div>
      </div>

      <div className="composer-block">
        <span className="c-label">匹配工厂方案卡</span>
        <div className="c-row">
          <Factory size={14} style={{ color: 'var(--pine-text)', flex: '0 0 auto' }} />
          <select
            value={detail.opportunity.matched_solution_card_id || ''}
            onChange={(e) => onSwapSolutionCard(e.target.value)}
            disabled={busyAction === 'SWAP_CARD'}
            className="c-select"
            style={{ flex: 1, minWidth: 0 }}
            aria-label="匹配工厂方案卡"
          >
            {detail.all_solution_cards.map((card) => (
              <option key={card.id} value={card.id}>
                {card.title}（MOQ {card.moq_quantity.toLocaleString()} {card.moq_unit} · {card.lead_time_days}）
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="composer-block">
        <span className="c-label">发信轮次与生成</span>
        <div className="c-steps">
          {availableSteps.map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => onSwitchStep(st)}
              className={`c-step${stepTab === st ? ' active' : ''}`}
            >
              {st === 1 ? 'Step 1 · 首次破冰' : st === 2 ? 'Step 2 · Day 4 跟进' : 'Step 3 · 最后跟进'}
            </button>
          ))}
          {!availableSteps.includes(2) && (
            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => onGenerateFollowup(2)}
              className="c-step dashed"
            >
              + 第 2 轮跟进
            </button>
          )}
          {availableSteps.includes(2) && !availableSteps.includes(3) && (
            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => onGenerateFollowup(3)}
              className="c-step dashed"
            >
              + 第 3 轮收尾
            </button>
          )}
        </div>
        <div className="c-row">
          <div className="c-telemetry">
            {activeMsg?.persona_angle && (
              <span className="tag">
                {activeMsg.persona_angle === 'FOUNDER_GROWTH'
                  ? '视角: 创始人扩品'
                  : activeMsg.persona_angle === 'RETAIL_BUYER'
                    ? '视角: 渠道/商超采购'
                    : '视角: 运营与供应链'}
              </span>
            )}
            {activeMsg && (
              <span
                title={activeMsg.generation_error || undefined}
                className={`tag ${activeMsg.generation_mode === 'AI' ? 'tag-pine' : 'tag-ochre'}`}
              >
                {activeMsg.generation_mode === 'AI' ? 'AI 个性化生成' : '结构化模板兜底'}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => onRegeneratePitch('en')}
              disabled={Boolean(busyAction)}
              className="btn-outline btn-xs"
            >
              <ArrowClockwise size={12} className={busyAction === 'REGEN' ? 'spinning' : ''} /> 英文重写
            </button>
            {localCountryMeta && localCountryMeta.langCode !== 'en' && (
              <button
                type="button"
                onClick={() => onRegeneratePitch('local')}
                disabled={Boolean(busyAction)}
                className="btn-soft btn-xs"
              >
                <ArrowClockwise size={12} className={busyAction === 'REGEN_LOCAL' ? 'spinning' : ''} /> {localCountryMeta.langZh}生成
              </button>
            )}
          </div>
        </div>
        {activeMsg?.generation_error && (
          <p className="alert alert-ochre" style={{ margin: 0 }}>模型回退原因: {activeMsg.generation_error}</p>
        )}
      </div>

      <div className="composer-block">
        <span className="c-label">收件人</span>
        <span className="c-to">
          {selectedContact
            ? `${selectedContact.full_name}${selectedContact.email ? ` <${selectedContact.email}>` : '（无邮箱）'}`
            : '待补全联系人'}
          {selectedContact?.tenure_status === 'UNCONFIRMED' && !['WHOLESALE_CHANNEL', 'GENERIC_FALLBACK'].includes(selectedContact.seniority_role) && (
            <span className="tag tag-ochre">任职待核实</span>
          )}
        </span>
      </div>

      {channelTab === 'EMAIL' && (
        <div className="composer-block">
          <label className="c-label" htmlFor="draft-subject">主题</label>
          <input
            id="draft-subject"
            type="text"
            value={draftSubject}
            onChange={(e) => setDraftSubject(e.target.value)}
            onKeyDown={handleComposerKeyDown}
            placeholder="Email Subject"
            className="c-subject"
          />
        </div>
      )}

      <div className={`c-body${bodyFlash ? ' flash' : ''}`}>
        <div className="c-label-row">
          <label className="c-label" htmlFor="draft-body" style={{ marginBottom: 0 }}>正文</label>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {words > 0 && (
              <span className={`tag tag-mono ${wordTone}`} style={{ height: 19, fontSize: 10 }} title="冷邮件最佳篇幅通常在 60–130 词之间">
                {words} 词
              </span>
            )}
            {isDirty && (
              <button
                type="button"
                onClick={() => {
                  setDraftSubject(originalSubject);
                  setDraftBody(originalBody);
                }}
                className="btn-ghost btn-xs"
                style={{ height: 20, fontSize: 10.5, padding: '0 5px' }}
              >
                恢复原稿
              </button>
            )}
          </div>
        </div>
        <textarea
          id="draft-body"
          rows={channelTab === 'EMAIL' ? 9 : 4}
          value={draftBody}
          onChange={(e) => setDraftBody(e.target.value)}
          onKeyDown={handleComposerKeyDown}
          className="c-textarea"
        />
      </div>

      <div className="composer-foot">
        {activeMsg?.fact_citations && activeMsg.fact_citations.length > 0 && (
          <div className="cites">
            <span className="cites-label">草稿引用</span>
            {activeMsg.fact_citations.map((cit, i) => {
              const sigIdx = cit.kind === 'SIGNAL' ? detail.signals.findIndex((s) => s.id === cit.id) : -1;
              const prefix = cit.kind === 'SIGNAL' && sigIdx >= 0 ? `[${sigIdx + 1}]` : cit.kind === 'SKU' ? '[SKU]' : `[${cit.label}]`;
              return (
                <button
                  key={i}
                  type="button"
                  className="cite"
                  title={cit.excerpt}
                  onClick={() => onJumpCitation(cit)}
                >
                  {prefix} {cit.excerpt.slice(0, 34)}{cit.excerpt.length > 34 ? '…' : ''}
                </button>
              );
            })}
          </div>
        )}

        {activeMsg?.needs_review ? (
          <p className="alert alert-ochre">引用的证据已变更或失效。请先重写草稿，再核对收件人与内容。</p>
        ) : activeMsg?.validation_passed && (
          <div className="factcheck"><i className="dot" />草稿已生成，请在发送前核对收件人与引用内容</div>
        )}

        <div className="send-row">
          {channelTab === 'EMAIL' && (
            <button
              type="button"
              disabled={Boolean(busyAction) || !canSend}
              onClick={() => void onDispatch(detail.sender_email ? 'SMTP' : 'COPY_ONLY', draftSubject, draftBody)}
              className="btn-send"
              title={detail.sender_email ? `发件人：${detail.sender_email} (⌘↵)` : '尚未绑定可用邮箱，仅复制全文 (⌘↵)'}
            >
              <PaperPlaneTilt size={14} weight="bold" />
              {busyAction === 'SMTP' ? '正在发送…' : detail.sender_email ? '批准并发送' : '批准并复制全文'}
            </button>
          )}
          <button
            type="button"
            disabled={Boolean(busyAction) || !canSend}
            onClick={() => void onDispatch('COPY_MARK_SENT', draftSubject, draftBody)}
            className="btn-ink"
          >
            <CheckCircle size={14} /> 复制并记为已发送
          </button>
          <button
            type="button"
            disabled={Boolean(busyAction) || !activeMsg || activeMsg.needs_review}
            onClick={() => void handleCopyOnly()}
            className="icon-btn"
            title="仅复制 (C)"
            aria-label="仅复制"
          >
            <span className={`icon-morph${copiedMorph ? ' is-done' : ''}`}>
              <span className="im-default"><Copy size={15} /></span>
              <span className="im-done"><Check size={15} weight="bold" /></span>
            </span>
          </button>
        </div>

        <div className="send-note">
          <span>人工拍板发送 · 4 天未回自动提醒 · <kbd className="kbd" style={{ height: 17, minWidth: 17, fontSize: 9.5 }}>⌘↵</kbd></span>
          <div className="exclude-wrap" ref={excludeRef}>
            <button
              type="button"
              onClick={() => setShowExcludeBox((v) => !v)}
              className="btn-danger btn-xs"
              aria-expanded={showExcludeBox}
            >
              <Prohibit size={12} /> 排除并训练系统
            </button>
            {showExcludeBox && (
              <div className="exclude-pop">
                <h4>选择排除原因</h4>
                <select
                  value={excludeCategory}
                  onChange={(e) => setExcludeCategory(e.target.value)}
                  className="field-select"
                  style={{ height: 32, padding: '0 8px' }}
                >
                  <option value="SELF_MANUFACTURER">品牌自有工厂 / 同业代工厂</option>
                  <option value="BELOW_MOQ">体量太小 / 低于 MOQ</option>
                  <option value="EXCLUDED_GIANT">跨国日化巨头</option>
                  <option value="REJECTED">品类不符 / 已深度绑厂</option>
                </select>
                <label className="exclude-check">
                  <input
                    type="checkbox"
                    checked={excludeTrain}
                    onChange={(e) => setExcludeTrain(e.target.checked)}
                  />
                  记住该品牌规则，后续不再推荐
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setShowExcludeBox(false);
                    onExclude(excludeCategory, excludeTrain);
                  }}
                  className="btn-send btn-sm"
                  style={{ width: '100%' }}
                >
                  确认排除
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
});
