import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Anchor,
  ArrowClockwise,
  ArrowSquareOut,
  CheckCircle,
  Copy,
  DownloadSimple,
  EnvelopeSimple,
  Factory,
  LinkedinLogo,
  MagnifyingGlass,
  MapPin,
  PaperPlaneTilt,
  Phone,
  PencilSimple,
  Plus,
  Prohibit,
  ShieldCheck,
  SlidersHorizontal,
  Sparkle,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import {
  api,
  CATEGORY_ZH,
  COUNTRY_META,
  SEGMENT_BADGE,
  SIGNAL_ZH,
  type BattlecardDetail,
  type OpportunityListItem,
} from '../api';

interface OpportunityDossierProps {
  selectedOppId: string | null;
  onSelectOpp: (id: string | null) => void;
  refreshSignal: number;
  onToast: (msg: string, isErr?: boolean) => void;
  onJumpSources: () => void;
}

export function OpportunityDossier({
  selectedOppId,
  onSelectOpp,
  refreshSignal,
  onToast,
  onJumpSources,
}: OpportunityDossierProps) {
  const [items, setItems] = useState<OpportunityListItem[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [countryCounts, setCountryCounts] = useState<Record<string, number>>({});
  const [loadingList, setLoadingList] = useState(true);
  const [statusFilter, setStatusFilter] = useState('ACTIVE_BATTLE');
  const [segmentFilter, setSegmentFilter] = useState('ALL');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [signalFilter, setSignalFilter] = useState('ALL');
  const [countryFilter, setCountryFilter] = useState('ALL');
  const [emailFilter, setEmailFilter] = useState<'' | 'true' | 'dm_verified'>('');
  const [searchQ, setSearchQ] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [editingDomain, setEditingDomain] = useState(false);
  const [domainInput, setDomainInput] = useState('');

  const [detail, setDetail] = useState<BattlecardDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [channelTab, setChannelTab] = useState<'EMAIL' | 'LINKEDIN'>('EMAIL');
  const [stepTab, setStepTab] = useState<number>(1);
  const [selectedContactId, setSelectedContactId] = useState('');
  const [draftSubject, setDraftSubject] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const copyDialog = useRef<HTMLDialogElement>(null);
  const [busyAction, setBusyAction] = useState('');
  const [exportingFmt, setExportingFmt] = useState<'xlsx' | 'csv' | ''>('');

  const [showAddContact, setShowAddContact] = useState(false);
  const [newContact, setNewContact] = useState({ full_name: '', job_title: '', email: '', linkedin_url: '' });
  const [showExcludeBox, setShowExcludeBox] = useState(false);
  const [excludeCategory, setExcludeCategory] = useState('SELF_MANUFACTURER');
  const [excludeTrain, setExcludeTrain] = useState(true);

  const selectedOppIdRef = useRef<string | null>(selectedOppId);
  selectedOppIdRef.current = selectedOppId;
  const channelTabRef = useRef<'EMAIL' | 'LINKEDIN'>(channelTab);
  channelTabRef.current = channelTab;
  const listReqSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailReqSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const dossierPanelRef = useRef<HTMLElement | null>(null);
  const prevFilterKeyRef = useRef<string | null>(null);

  const filterKey = `${statusFilter}|${segmentFilter}|${categoryFilter}|${signalFilter}|${countryFilter}|${emailFilter}|${searchQ}`;

  const loadList = useCallback(async (opts?: { syncSelection?: boolean }) => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    const reqSeq = ++listReqSeqRef.current;

    setLoadingList(true);
    try {
      const qs = new URLSearchParams({
        status: statusFilter,
        segment: segmentFilter,
        category: categoryFilter,
        signal: signalFilter,
        country: countryFilter,
        has_email: emailFilter,
        q: searchQ,
      });
      const res = await api<{ items: OpportunityListItem[]; counts: Record<string, number>; country_counts?: Record<string, number> }>(
        `/opportunities?${qs}`,
        { signal: controller.signal },
      );
      if (reqSeq !== listReqSeqRef.current) return;
      setItems(res.items);
      setCounts(res.counts);
      if (res.country_counts) setCountryCounts(res.country_counts);

      const curSelected = selectedOppIdRef.current;
      if (res.items.length === 0) {
        if (opts?.syncSelection || !curSelected) onSelectOpp(null);
      } else if (!curSelected) {
        onSelectOpp(res.items[0].id);
      } else if (opts?.syncSelection && !res.items.some((i) => i.id === curSelected)) {
        onSelectOpp(res.items[0].id);
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      if (reqSeq !== listReqSeqRef.current) return;
      onToast(err instanceof Error ? err.message : '加载商机失败', true);
    } finally {
      if (reqSeq === listReqSeqRef.current) {
        setLoadingList(false);
      }
    }
  }, [statusFilter, segmentFilter, categoryFilter, signalFilter, countryFilter, emailFilter, searchQ, onSelectOpp, onToast]);

  const loadDetail = useCallback(async (id: string, preferredStep?: number) => {
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const reqSeq = ++detailReqSeqRef.current;

    setLoadingDetail(true);
    try {
      const res = await api<BattlecardDetail>(`/opportunities/${id}`, { signal: controller.signal });
      if (reqSeq !== detailReqSeqRef.current) return;
      setDetail(res);
      const stepsAvailable = [...new Set(res.messages.map((m) => m.step_number))].sort((a, b) => a - b);
      const targetStep = preferredStep && stepsAvailable.includes(preferredStep)
        ? preferredStep
        : res.opportunity.status === 'FOLLOW_UP_DUE'
          ? res.messages.find(m => m.channel === 'EMAIL' && !m.sent_at && m.step_number > 1)?.step_number ?? stepsAvailable.at(-1) ?? 1
          : stepsAvailable[0] || 1;
      setStepTab(targetStep);
      const emailMsg = res.messages.find((m) => m.channel === 'EMAIL' && m.step_number === targetStep);
      const liMsg = res.messages.find((m) => m.channel === 'LINKEDIN' && m.step_number === targetStep);
      const activeMsg = channelTabRef.current === 'EMAIL' ? emailMsg : liMsg;
      setDraftSubject(emailMsg?.subject || '');
      setDraftBody(activeMsg?.body || '');
      const usableContact =
        res.contacts.find((c) => !['INVALID', 'CS_BLOCKED'].includes(c.deliverability) && c.seniority_role !== 'OTHER_IRRELEVANT') ||
        res.contacts[0];
      setSelectedContactId(activeMsg?.contact_id || usableContact?.id || '');
      setShowExcludeBox(false);
      setShowAddContact(false);
      setEditingDomain(false);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      if (reqSeq !== detailReqSeqRef.current) return;
      onToast(err instanceof Error ? err.message : '加载客户档案失败', true);
    } finally {
      if (reqSeq === detailReqSeqRef.current) {
        setLoadingDetail(false);
      }
    }
  }, [onToast]);

  useEffect(() => {
    const isFilterChange = prevFilterKeyRef.current !== null && prevFilterKeyRef.current !== filterKey;
    prevFilterKeyRef.current = filterKey;
    loadList({ syncSelection: isFilterChange });
  }, [loadList, filterKey, refreshSignal]);

  useEffect(() => {
    if (selectedOppId) {
      dossierPanelRef.current?.scrollTo({ top: 0 });
      loadDetail(selectedOppId);
    } else {
      detailAbortRef.current?.abort();
      detailReqSeqRef.current++;
      setDetail(null);
      setLoadingDetail(false);
    }
  }, [selectedOppId, loadDetail]);

  useEffect(() => {
    return () => {
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  // Keyboard J / K quick battlecard navigation
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (!items.length) return;
      const idx = items.findIndex((x) => x.id === selectedOppId);
      if (e.key === 'j' || e.key === 'J') {
        const next = items[Math.min(items.length - 1, idx + 1)];
        if (next) onSelectOpp(next.id);
      } else if (e.key === 'k' || e.key === 'K') {
        const prev = items[Math.max(0, idx - 1)];
        if (prev) onSelectOpp(prev.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [items, selectedOppId, onSelectOpp]);

  function handleSwitchChannel(next: 'EMAIL' | 'LINKEDIN') {
    setChannelTab(next);
    if (!detail) return;
    const msg = detail.messages.find((m) => m.channel === next && m.step_number === stepTab);
    setDraftBody(msg?.body || '');
    if (msg) {
      if (msg.contact_id) setSelectedContactId(msg.contact_id);
      if (next === 'EMAIL') setDraftSubject(msg.subject);
    }
  }

  function handleSwitchStep(nextStep: number) {
    setStepTab(nextStep);
    if (!detail) return;
    const msg = detail.messages.find((m) => m.channel === channelTab && m.step_number === nextStep);
    const emailMsg = detail.messages.find((m) => m.channel === 'EMAIL' && m.step_number === nextStep);
    if (emailMsg) setDraftSubject(emailMsg.subject);
    setDraftBody(msg?.body || '');
    if (msg?.contact_id) setSelectedContactId(msg.contact_id);
  }

  async function handleSwapSolutionCard(cardId: string) {
    if (!detail) return;
    setBusyAction('SWAP_CARD');
    try {
      await api(`/opportunities/${detail.opportunity.id}/solution-card`, {
        method: 'POST',
        body: JSON.stringify({ solution_card_id: cardId }),
      });
      await loadDetail(detail.opportunity.id, stepTab);
      onToast('已切换对治方案卡并刷新破冰草稿');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '切换失败', true);
    } finally {
      setBusyAction('');
    }
  }

  async function handleRegeneratePitch(overrideContactId?: string, overrideStep?: number, language: 'en' | 'local' = 'en') {
    if (!detail) return;
    const targetStep = overrideStep || stepTab;
    setBusyAction(language === 'local' ? 'REGEN_LOCAL' : 'REGEN');
    try {
      await api(`/opportunities/${detail.opportunity.id}/regenerate-pitch`, {
        method: 'POST',
        body: JSON.stringify({
          contact_id: overrideContactId || selectedContactId || undefined,
          step_number: targetStep,
          language,
        }),
      });
      await loadDetail(detail.opportunity.id, targetStep);
      onToast(language === 'local' ? '已按目标国当地语言重新生成开发信' : '已结合所选联系人职能与目标国合规卖点重写英文草稿');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '生成失败', true);
    } finally {
      setBusyAction('');
    }
  }

  async function handleGenerateFollowup(stepNumber: 2 | 3) {
    if (!detail) return;
    setBusyAction('FOLLOWUP');
    try {
      await api(`/opportunities/${detail.opportunity.id}/followup-draft`, {
        method: 'POST',
        body: JSON.stringify({ step_number: stepNumber, contact_id: selectedContactId || undefined }),
      });
      await loadDetail(detail.opportunity.id, stepNumber);
      onToast(`已生成第 ${stepNumber} 轮跟进草稿`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '生成跟进草稿失败', true);
    } finally {
      setBusyAction('');
    }
  }

  async function handleRefreshBattlecard() {
    if (!detail) return;
    setBusyAction('REFRESH');
    try {
      const res = await api<{ brandName: string; totalScore: number; steps: string[] }>(`/opportunities/${detail.opportunity.id}/refresh`, {
        method: 'POST',
      });
      await loadList();
      await loadDetail(detail.opportunity.id, stepTab);
      onToast(`${res.brandName} 重挖完成 (新评分 ${res.totalScore}/100)`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '重挖失败', true);
    } finally {
      setBusyAction('');
    }
  }

  async function handleVerifyContacts() {
    if (!detail) return;
    setBusyAction('VERIFY_CONTACTS');
    try {
      const res = await api<{
        summaryText: string;
        inferredEmails: number;
        deliverable: number;
        invalid: number;
      }>(`/opportunities/${detail.opportunity.id}/verify-contacts`, {
        method: 'POST',
      });
      await loadList();
      await loadDetail(detail.opportunity.id, stepTab);
      onToast(res.summaryText || '联系方式核验完成');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '核验联系方式失败', true);
    } finally {
      setBusyAction('');
    }
  }

  async function copyText(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const dialog = copyDialog.current!;
      const field = dialog.querySelector('textarea')!;
      field.value = text;
      dialog.showModal();
      field.select();
      return false;
    }
  }

  async function handleDispatch(mode: 'SMTP' | 'COPY_MARK_SENT' | 'COPY_ONLY') {
    if (!detail) return;
    const msg = activeMsg;
    if (!msg) return;
    setBusyAction(mode);
    try {
      const fullCopy = channelTab === 'EMAIL' ? `Subject: ${draftSubject}\n\n${draftBody}` : draftBody;
      if (mode !== 'SMTP') {
        if (!await copyText(fullCopy)) return;
        if (mode === 'COPY_ONLY') {
          onToast('已复制到剪贴板');
          return;
        }
      }
      const res = await api<{ status: string; mode: string }>(`/messages/${msg.id}/dispatch`, {
        method: 'POST',
        body: JSON.stringify({
          subject: draftSubject,
          body: draftBody,
          contact_id: selectedContactId,
          mode,
        }),
      });
      await loadList();
      await loadDetail(detail.opportunity.id, stepTab);
      const action = res.mode === 'SMTP_SENT' ? '已通过企业邮箱发送' : '已复制全文并记录为已触达';
      onToast(stepTab < 3 ? `${action}，4 天未回将提醒跟进` : `${action}，本轮跟进已结束`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '操作失败', true);
    } finally {
      setBusyAction('');
    }
  }

  async function handleExclude() {
    if (!detail) return;
    setBusyAction('EXCLUDE');
    try {
      await api(`/opportunities/${detail.opportunity.id}/disqualify`, {
        method: 'POST',
        body: JSON.stringify({
          category: excludeCategory,
          reason:
            excludeCategory === 'SELF_MANUFACTURER'
              ? '品牌自有工厂 / 同业代工厂'
              : excludeCategory === 'EXCLUDED_GIANT'
                ? '跨国日化巨头'
                : excludeCategory === 'BELOW_MOQ'
                  ? '体量低于工厂起订量'
                  : '品类不匹配/已有深度绑厂',
          train_filter: excludeTrain,
        }),
      });
      onToast('已排除该商机' + (excludeTrain ? '并写入工作区过滤规则' : ''));
      await loadList({ syncSelection: true });
    } catch (err) {
      onToast(err instanceof Error ? err.message : '排除失败', true);
    } finally {
      setBusyAction('');
    }
  }

  async function handleAddContact() {
    if (!detail || !newContact.full_name) return;
    setBusyAction('ADD_CONTACT');
    try {
      const res = await api<{ deliverability: string }>(`/opportunities/${detail.opportunity.id}/contacts`, {
        method: 'POST',
        body: JSON.stringify(newContact),
      });
      setNewContact({ full_name: '', job_title: '', email: '', linkedin_url: '' });
      setShowAddContact(false);
      await loadList();
      await loadDetail(detail.opportunity.id);
      onToast(`联系人已保存，邮箱实时核验状态：${res.deliverability}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存联系人失败', true);
    } finally {
      setBusyAction('');
    }
  }

  async function handleMerge(sourceBrandId: string) {
    if (!detail) return;
    setBusyAction('MERGE');
    try {
      const merged = await api<{ refresh_pending: boolean }>(`/opportunities/${detail.opportunity.id}/merge`, {
        method: 'POST',
        body: JSON.stringify({ source_brand_id: sourceBrandId }),
      });
      await loadList();
      await loadDetail(detail.opportunity.id);
      onToast(merged.refresh_pending ? '品牌已合并，草稿或归因尚需刷新' : '已完成同品牌实体合并并重算评分');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '合并失败', true);
    } finally {
      setBusyAction('');
    }
  }

  const handleSelectContact = (contact: BattlecardDetail['contacts'][number]) => {
    setSelectedContactId(contact.id);
    if (!detail || !draftBody) return;
    // Immediately synchronize the opening greeting line with the newly selected contact
    const nameClean = (contact.full_name || '').trim();
    const isRealPerson =
      nameClean.split(/\s+/).length >= 2 &&
      !/^(Decision Maker|Business Contact|Wholesale|Storefront|Founder Inbox|General|Operations|Named Corporate)/i.test(nameClean);
    const firstName = isRealPerson ? nameClean.split(/\s+/)[0].replace(/[^A-Za-z'-]/g, '') : '';
    const shortBrand = detail.brand.canonical_name
      .replace(/^[\s‡†*•·]+/, '')
      .replace(/(?:[,.\-\s]+\b(?:inc|llc|ltd|corp|pbc|lp)\b\.?)+$/gi, '')
      .trim();
    const nextGreeting = firstName && /^[A-Z][a-z]/.test(firstName) ? `Hi ${firstName}` : `Hi ${shortBrand} team`;
    setDraftBody((prev) =>
      prev.replace(/^(Hi\s+[^\n,—–]+?)([,—–])/i, `${nextGreeting}$2`),
    );
  };

  const suggestEmailFormats = (
    fullName: string,
    domain: string | null,
    learnedPattern?: string | null,
  ): Array<{ email: string; matchedPattern: boolean }> => {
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
  };

  const activeMsg =
    detail?.messages.find((m) => m.channel === channelTab && m.step_number === stepTab);
  const canSend = activeMsg && !activeMsg.sent_at && ['DRAFT','COPIED'].includes(activeMsg.status);
  const availableSteps = detail ? [...new Set(detail.messages.map((m) => m.step_number))].sort((a, b) => a - b) : [1];

  const formatProviderTag = (raw: string): string => {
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
  };

  async function handleCopyShippingLabel() {
    if (!detail) return;
    const meta = (detail.brand.metadata || {}) as Record<string, unknown>;
    const addr = typeof meta.hq_address === 'string' ? meta.hq_address : '';
    const phone = typeof meta.hq_phone === 'string' ? meta.hq_phone : '';
    const entity = typeof meta.sec_entity_name === 'string' ? meta.sec_entity_name : detail.brand.canonical_name;
    const selected = detail.contacts.find((c) => c.id === selectedContactId) || detail.contacts[0];
    const attn = selected ? `${selected.full_name}${selected.job_title ? ` (${selected.job_title})` : ''}` : 'Head of Supply Chain / Operations';
    const label = [
      `Company: ${entity}`,
      `Attn: ${attn}`,
      addr ? `Address: ${addr}` : '',
      phone ? `Tel: ${phone}` : '',
      `Contents: LANCCO 20-Pod Sample Evaluation Kit (No Commercial Value)`,
    ]
      .filter(Boolean)
      .join('\n');
    if (!await copyText(label)) return;
    onToast('已复制实体寄样面单（含收件高管与直拨电话）');
  }

  async function handleExportOpportunities(format: 'xlsx' | 'csv') {
    setExportingFmt(format);
    try {
      const qs = new URLSearchParams({
        format,
        status: statusFilter,
        segment: segmentFilter,
        category: categoryFilter,
        signal: signalFilter,
        country: countryFilter,
        has_email: emailFilter,
        q: searchQ.trim(),
      });
      const res = await fetch(`/api/v2/opportunities/export?${qs.toString()}`, {
        credentials: 'include',
      });
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || `导出失败 (${res.status})`);
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const fnMatch = cd.match(/filename="([^"]+)"/i);
      const filename = fnMatch?.[1] || `lancco-botein-opportunities.${format}`;

      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(blobUrl);
      onToast(`已导出含联系人、证据原文与开发信的${format === 'xlsx' ? '多工作表 Excel' : ' CSV'}：${filename}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '导出失败', true);
    } finally {
      setExportingFmt('');
    }
  }

  const activeFilterCount = [
    countryFilter !== 'ALL',
    segmentFilter !== 'ALL',
    categoryFilter !== 'ALL',
    signalFilter !== 'ALL',
    emailFilter !== '',
  ].filter(Boolean).length;

  const isDeliverableStatus = (status?: string | null) =>
    Boolean(status && ['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(status));

  const queueStatus = (item: OpportunityListItem): { label: string; tone: string } => {
    if (['APPROVED_SENT', 'CONTACTED'].includes(item.status)) return { label: '已触达', tone: 'muted' };
    if (item.status === 'FOLLOW_UP_DUE') return { label: '待跟进', tone: 'ochre' };
    if (isDeliverableStatus(item.best_contact_status) && item.status !== 'WATCHLIST') return { label: '可发信', tone: 'pine' };
    if (item.status === 'READY_FOR_BATTLE' || item.status === 'HIGH_FIT_NEEDS_CONTACT') return { label: '待补联系人', tone: 'ochre' };
    return { label: '观察中', tone: 'muted' };
  };

  const selectedContact = detail?.contacts.find((c) => c.id === selectedContactId) || detail?.contacts[0] || null;
  const hasDeliverableContact = Boolean(
    detail?.contacts.some(
      (c) => isDeliverableStatus(c.deliverability) && c.seniority_role !== 'OTHER_IRRELEVANT',
    ),
  );

  function jumpToCitation(cit: { kind: string; id: string; label: string; excerpt: string }) {
    const id = cit.kind === 'SIGNAL' ? `sig-${cit.id}` : cit.kind === 'SKU' ? `sku-${cit.id}` : '';
    if (!id) return;
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1300);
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

  const verdict = (() => {
    if (!detail) return { label: '继续观察', tone: 'watch' };
    if (detail.opportunity.total_score >= 70) {
      return hasDeliverableContact
        ? { label: '建议本周联系', tone: 'urgent' }
        : { label: '先补全联系人', tone: 'urgent' };
    }
    return { label: '继续观察', tone: 'watch' };
  })();

  return (
    <div className="desk-grid">
      <dialog ref={copyDialog} aria-labelledby="manual-copy-title">
        <form method="dialog">
          <p id="manual-copy-title">自动复制失败，请手动复制。未记录发送。</p>
          <textarea aria-label="待复制内容" readOnly rows={10} style={{ width: 'min(70vw, 480px)' }} />
          <div><button className="btn-ink">关闭</button></div>
        </form>
      </dialog>
      <aside className="queue-panel" aria-label="商机队列">
        <div className="queue-head">
          <div className="q-title-row">
            <h1>商机队列 <span className="q-sub" style={{ fontWeight: 400 }}>J / K 切换</span></h1>
            <span className="q-count">{String(items.length).padStart(2, '0')} 条</span>
          </div>

          <div className="q-tabs" role="tablist" aria-label="商机状态筛选">
            {[
              { id: 'ACTIVE_BATTLE', label: '重点', n: (counts.READY_FOR_BATTLE || 0) + (counts.HIGH_FIT_NEEDS_CONTACT || 0) },
              { id: 'READY_FOR_BATTLE', label: '可直发', n: counts.READY_FOR_BATTLE || 0 },
              { id: 'HIGH_FIT_NEEDS_CONTACT', label: '待补联', n: counts.HIGH_FIT_NEEDS_CONTACT || 0 },
              { id: 'WATCHLIST', label: '观察', n: counts.WATCHLIST || 0 },
              {
                id: 'ALL',
                label: '全部',
                n: Object.entries(counts)
                  .filter(([k]) => k !== 'DISQUALIFIED')
                  .reduce((sum, [, v]) => sum + v, 0),
              },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={statusFilter === tab.id}
                onClick={() => setStatusFilter(tab.id)}
                className={`qtab${statusFilter === tab.id ? ' active' : ''}`}
              >
                {tab.label}<span className="n">{tab.n}</span>
              </button>
            ))}
          </div>

          <div className="queue-tools">
            <div className="q-search">
              <MagnifyingGlass size={14} weight="light" aria-hidden="true" />
              <input
                type="search"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                placeholder="筛选品牌、域名或切入点"
                aria-label="筛选商机"
              />
            </div>
            <button
              type="button"
              onClick={() => setShowFilters((v) => !v)}
              className={`ghost-btn filter-btn${activeFilterCount > 0 ? ' has-active' : ''}`}
              aria-expanded={showFilters}
            >
              <SlidersHorizontal size={13} /> 筛选{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
            </button>
          </div>

          {showFilters && (
            <div className="queue-filters">
              <div className="filter-grid">
                <select value={countryFilter} onChange={(e) => setCountryFilter(e.target.value)} aria-label="按国家筛选">
                  <option value="ALL">全部国家</option>
                  {Object.entries(COUNTRY_META).map(([code, meta]) => {
                    const n = countryCounts[code] || 0;
                    return (
                      <option key={code} value={code}>
                        {meta.nameZh} {code}{n > 0 ? ` (${n})` : ''}
                      </option>
                    );
                  })}
                </select>
                <select value={segmentFilter} onChange={(e) => setSegmentFilter(e.target.value)} aria-label="按画像筛选">
                  <option value="ALL">全部画像</option>
                  <option value="A1_NATIVE">A1 原生在售</option>
                  <option value="A2_ADJACENT">A2 跨界扩品</option>
                  <option value="B_DISTRIBUTOR">B 进口分销</option>
                </select>
                <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} aria-label="按品类筛选">
                  <option value="ALL">全部品类</option>
                  <option value="LAUNDRY_PODS">洗衣凝珠</option>
                  <option value="DISHWASHER_TABLETS">洗碗凝珠/块</option>
                  <option value="SCENT_BOOSTERS">留香珠</option>
                  <option value="LAUNDRY_SHEETS">洗衣片</option>
                </select>
                <select value={signalFilter} onChange={(e) => setSignalFilter(e.target.value)} aria-label="按信号筛选">
                  <option value="ALL">全部商机信号</option>
                  <option value="LOCAL_MARKET_TOP_50">本国凝珠榜 Top 10–50</option>
                  <option value="ANY_REVIEW_PAIN">任意质量差评痛点</option>
                  <option value="COMPLIANCE_RECALL_WINDOW">CPSC 召回/童锁合规</option>
                  <option value="HIRING_SUPPLY_CHAIN">在招供应链/包装岗</option>
                  <option value="AD_SCALING_MOMENTUM">Meta 广告放量中</option>
                  <option value="AMAZON_NEW_RELEASE_SURGE">Amazon 新品榜飙升</option>
                  <option value="TRADE_SHOW_BUYER">PLMA/ISSA 展会买方</option>
                  <option value="STOCKOUT_DELAY">独立站主力 SKU 缺货</option>
                  <option value="TRADING_CO_IMPORTER">提单外贸中间商替换</option>
                  <option value="TRADEMARK_FILING">USPTO 003 新商标</option>
                  <option value="FUNDING_EXPANSION">融资/新品扩张动态</option>
                  <option value="CATEGORY_GAP">洗衣片扩凝珠缺口</option>
                  <option value="ADJACENT_EXPANSION">跨界香氛/家居扩品</option>
                </select>
                <select
                  value={emailFilter}
                  onChange={(e) => setEmailFilter(e.target.value as '' | 'true' | 'dm_verified')}
                  aria-label="按联系人筛选"
                >
                  <option value="">全部联系人</option>
                  <option value="dm_verified">仅看实名高管邮箱</option>
                  <option value="true">任意有效邮箱</option>
                </select>
              </div>
              <div className="filter-foot">
                <span>导出当前筛选结果</span>
                <div style={{ display: 'flex', gap: 5 }}>
                  <button
                    type="button"
                    disabled={Boolean(exportingFmt)}
                    onClick={() => handleExportOpportunities('xlsx')}
                    title="按当前筛选条件导出 3 表合集 Excel（客户总表 / 决策人与寄样地址 / 证据原文）"
                    className="btn-outline btn-xs"
                  >
                    <DownloadSimple size={11} /> {exportingFmt === 'xlsx' ? '导出中…' : 'Excel'}
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(exportingFmt)}
                    onClick={() => handleExportOpportunities('csv')}
                    title="按当前筛选条件导出 UTF-8 CSV"
                    className="btn-outline btn-xs"
                  >
                    {exportingFmt === 'csv' ? '…' : 'CSV'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="queue-list">
          {loadingList ? (
            <div className="empty-state">正在装载商机…</div>
          ) : items.length === 0 ? (
            <div className="empty-state">
              <h3>当前筛选下没有商机</h3>
              <p>可在顶部直接输入品牌域名 60 秒深挖，或前往数据源同步真实数据。</p>
              <button type="button" onClick={onJumpSources} className="btn-ink btn-sm" style={{ marginTop: 12 }}>
                前往数据源
              </button>
            </div>
          ) : (
            items.map((item) => {
              const active = item.id === selectedOppId;
              const st = queueStatus(item);
              const cCode = (item.ranked_country || item.hq_country || 'US').toUpperCase();
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectOpp(item.id)}
                  aria-pressed={active}
                  className={`queue-row${active ? ' is-active' : ''}`}
                >
                  <div className="q-row-top">
                    <div className="q-brandline">
                      <span className="q-brand">{item.brand_name}</span>
                      <span className="q-code">{cCode}</span>
                      {item.local_market_rank && <span className="q-rank">#{item.local_market_rank}</span>}
                      {item.shipment_count > 0 && (
                        <span title="命中海运提单" style={{ display: 'inline-flex' }}>
                          <Anchor size={12} weight="bold" />
                        </span>
                      )}
                    </div>
                    <span className="q-score">{item.total_score}</span>
                  </div>
                  <p className="q-why">{item.why_now_summary}</p>
                  <div className="q-meta">
                    {item.top_signal_type && (
                      <span className="q-chip">{SIGNAL_ZH[item.top_signal_type] || item.top_signal_type}</span>
                    )}
                    <span className={`q-status tone-${st.tone}`}><i className="dot" />{st.label}</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section ref={dossierPanelRef} className="dossier-panel" aria-live="polite">
        {loadingDetail && (!detail || detail.opportunity.id !== selectedOppId) ? (
          <div className="empty-state" style={{ padding: '90px 32px' }}>正在汇总多源情报与评分明细…</div>
        ) : !detail ? (
          <div className="empty-state" style={{ padding: '90px 32px' }}>
            <Sparkle size={26} weight="light" style={{ color: 'var(--vermilion-text)' }} />
            <h3>选择左侧任意品牌查看商机档案</h3>
            <p>货架 SKU 定价、90 天痛点差评、海运提单、关键决策人与开发信全在一份卷宗里。</p>
          </div>
        ) : (
          <div className="dossier-inner">
            {detail.near_matches.length > 0 && (
              <div className="alert alert-ochre" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 14 }}>
                <span>
                  发现疑似同集团/别名实体：
                  {detail.near_matches.map((m) => ` ${m.canonical_name}${m.normalized_domain ? ` (${m.normalized_domain})` : ''}`).join('、')}
                </span>
                <button type="button" onClick={() => handleMerge(detail.near_matches[0].id)} className="btn-ink btn-xs">
                  合并至当前品牌
                </button>
              </div>
            )}

            <div className="d-crumb">
              <div className="crumb-path">
                商机档案 / <b>{detail.brand.hq_country || 'US'} · {detail.brand.canonical_name}</b> / {detail.opportunity.primary_source_attribution}
              </div>
              <div className="d-actions">
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={handleRefreshBattlecard}
                  title="重新抓取官网货架、公开评价痛点与决策人并重算评分"
                  className="ghost-btn"
                >
                  <ArrowClockwise size={13} className={busyAction === 'REFRESH' ? 'spinning' : ''} />
                  {busyAction === 'REFRESH' ? '重挖中…' : '重挖刷新'}
                </button>
              </div>
            </div>

            <div className="hero">
              <div className="hero-main">
                <div className="hero-tags">
                  <span className="seg">
                    {(SEGMENT_BADGE[detail.brand.icp_segment] || SEGMENT_BADGE.A1_NATIVE).label}
                  </span>
                  {(() => {
                    const cCode = (detail.market_rankings?.[0]?.country_code || detail.brand.hq_country || 'US').toUpperCase();
                    const cm = COUNTRY_META[cCode];
                    const r0 = detail.market_rankings?.[0];
                    return (
                      <span className="hero-place">
                        {cm ? `${cm.nameZh} ${cCode}` : cCode}
                        {r0 ? ` · 凝珠榜 #${r0.raw_rank}（本土第 ${r0.challenger_rank}）` : ''}
                      </span>
                    );
                  })()}
                  <span className="hero-place">平台: {detail.brand.storefront_platform}</span>
                  {detail.brand.estimated_monthly_units && (
                    <span className="hero-place">月销估算 ~{detail.brand.estimated_monthly_units.toLocaleString()} 件</span>
                  )}
                </div>

                <h1 className="brand-name">{detail.brand.canonical_name}</h1>

                <div className="hero-links">
                  {editingDomain ? (
                    <form
                      className="domain-form"
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!detail || !domainInput.trim()) return;
                        setBusyAction('LOCK_DOMAIN');
                        try {
                          const r = await api<{ domain: string }>(`/opportunities/${detail.opportunity.id}/domain`, {
                            method: 'PATCH',
                            body: JSON.stringify({ domain: domainInput.trim() }),
                          });
                          setEditingDomain(false);
                          await Promise.all([loadDetail(detail.opportunity.id), loadList()]);
                          onToast(`已锁定官网域名 ${r.domain}（自动审计不再覆盖）`);
                        } catch (err) {
                          onToast(err instanceof Error ? err.message : '更新域名失败', true);
                        } finally {
                          setBusyAction('');
                        }
                      }}
                    >
                      <input
                        type="text"
                        value={domainInput}
                        onChange={(e) => setDomainInput(e.target.value)}
                        placeholder="输入官网域名如 brand.com"
                        className="field-input"
                      />
                      <button type="submit" disabled={busyAction === 'LOCK_DOMAIN'} className="btn-ink btn-xs">锁定</button>
                      <button type="button" onClick={() => setEditingDomain(false)} className="btn-outline btn-xs">取消</button>
                    </form>
                  ) : (
                    <>
                      {detail.brand.website ? (
                        <a href={detail.brand.website} target="_blank" rel="noreferrer" className="link-pine">
                          {detail.brand.normalized_domain || detail.brand.website}
                          <ArrowSquareOut size={12} />
                        </a>
                      ) : (
                        <span style={{ color: 'var(--ochre)', fontSize: 11.5 }}>暂无核验官网</span>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setDomainInput(detail.brand.normalized_domain || '');
                          setEditingDomain(true);
                        }}
                        title="手动修正并锁定品牌官网域名"
                        className="hero-link-btn"
                      >
                        <PencilSimple size={11} />
                        {detail.brand.normalized_domain ? '改域名' : '补官网'}
                      </button>
                    </>
                  )}

                  {detail.brand.website && Boolean(detail.brand.metadata?.website_verified) && (
                    <span
                      title={String(detail.brand.metadata?.website_verification_reason || '官网实测核验通过')}
                      className="verified tone-pine"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5 }}
                    >
                      <i className="dot" />
                      {detail.brand.metadata?.domain_locked ? '官网已锁定' : '官网已核验'}
                    </span>
                  )}
                  {detail.brand.metadata?.factory_audit_status === 'CLEAR_NO_OWN_FACTORY' && (
                    <span
                      title={String(detail.brand.metadata?.factory_audit_evidence || '未检出自有工厂')}
                      className="tag"
                    >
                      无自有工厂已核验
                    </span>
                  )}
                  {detail.brand.amazon_store_url && (
                    <a href={detail.brand.amazon_store_url} target="_blank" rel="noreferrer" className="hero-link-btn">
                      Amazon 货架 <ArrowSquareOut size={12} />
                    </a>
                  )}
                  {typeof detail.brand.metadata?.hq_phone === 'string' && detail.brand.metadata.hq_phone && (
                    <span
                      title={String(detail.brand.metadata?.hq_phone_label || '公开联系电话')}
                      className={`hero-phone${detail.brand.metadata?.hq_phone_type === 'TOLL_FREE_CS' ? ' warn' : ''}`}
                    >
                      <Phone size={11} />
                      {detail.brand.metadata.hq_phone}
                      {typeof detail.brand.metadata?.hq_phone_label === 'string' && (
                        <span style={{ opacity: 0.8 }}>· {detail.brand.metadata.hq_phone_label}</span>
                      )}
                    </span>
                  )}
                  {detail.brand.linkedin_url && (
                    <a href={detail.brand.linkedin_url} target="_blank" rel="noreferrer" className="hero-link-btn">
                      <LinkedinLogo size={13} /> 公司主页
                    </a>
                  )}
                </div>

                <div className="thesis">
                  <div className="thesis-label">为什么是现在</div>
                  <p className="thesis-text">{detail.opportunity.why_now_summary}</p>
                </div>
              </div>

              <div className="score-col">
                <div className="score-label">买方匹配分</div>
                <div className="score-line">
                  <span className="score-num">{detail.opportunity.total_score}</span>
                  <span className="score-den">/ 100</span>
                </div>
                <div className={`verdict ${verdict.tone}`}><i className="dot" />{verdict.label}</div>
                <div className="dims">
                  {[
                    { label: '体量匹配', val: detail.opportunity.icp_fit_score, max: 30 },
                    { label: '外包开放', val: detail.opportunity.supply_openness_score, max: 25 },
                    { label: '痛点时机', val: detail.opportunity.timing_signal_score, max: 25 },
                    { label: '触达质量', val: detail.opportunity.reachability_score, max: 20 },
                  ].map((d) => (
                    <div className="dim" key={d.label}>
                      <span className="dim-label">{d.label}</span>
                      <span className="dim-track">
                        <span className="dim-fill" style={{ width: `${Math.max(0, Math.min(100, Math.round((d.val / d.max) * 100)))}%` }} />
                      </span>
                      <span className="dim-val">{d.val}/{d.max}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="fact-strip">
              <div className="fact">
                <div className="fact-label">匹配方案</div>
                <div className="fact-val">{detail.opportunity.solution_title || '未匹配方案卡'}</div>
              </div>
              <div className="fact">
                <div className="fact-label">起订量</div>
                <div className="fact-val">
                  {detail.opportunity.moq_quantity ? `${detail.opportunity.moq_quantity.toLocaleString()} ${detail.opportunity.moq_unit || '粒'}` : '—'}
                </div>
              </div>
              <div className="fact">
                <div className="fact-label">量产交期</div>
                <div className="fact-val">{detail.opportunity.lead_time_days || '—'}</div>
              </div>
              <div className="fact">
                <div className="fact-label">货架 SKU</div>
                <div className="fact-val">
                  {detail.skus.length} 款{detail.skus.some((s) => !s.in_stock) ? ` · ${detail.skus.filter((s) => !s.in_stock).length} 款缺货` : ''}
                </div>
              </div>
            </div>

            {(detail.opportunity.score_breakdown?.factors || []).length > 0 && (
              <div className="factor-line">
                {(detail.opportunity.score_breakdown?.factors || []).map((f, idx) => (
                  <span key={idx} className="factor-pill"><b>+{f.points}</b>{f.label}</span>
                ))}
              </div>
            )}

            <div className="d-grid">
              <div className="evidence-col">
                <div className="sec-head">
                  <h2 className="sec-title">证据链</h2>
                  <span className="sec-meta">{detail.signals.length} 条信号 · 均可回到原文</span>
                </div>

                {detail.signals.length === 0 ? (
                  <p className="supply-muted">暂无结构化信号。可点击「重挖刷新」重新抓取，或前往数据源同步新数据。</p>
                ) : (
                  detail.signals.map((sig, idx) => {
                    const isFact = sig.trust_tier === 'STRUCTURED_FACT';
                    return (
                      <article key={sig.id} id={`sig-${sig.id}`} className="sig">
                        <div className="sig-top">
                          <span className="exhibit">{idx + 1}</span>
                          <span className="sig-type" style={{ fontSize: 11, fontWeight: 600, color: 'var(--ink-2)' }}>
                            {SIGNAL_ZH[sig.signal_type] || sig.signal_type}
                          </span>
                          <span className={`trust ${isFact ? 'fact' : 'agg'}`}>
                            <i className="dot" />
                            {isFact ? '结构化事实' : `聚合信号 · 抽样 ${sig.sample_size} 条`}
                          </span>
                          <span className="sig-date">
                            {new Date(sig.observed_at).toLocaleDateString('zh-CN')}
                          </span>
                        </div>
                        <h3>{sig.headline}</h3>
                        <p>{sig.summary}</p>
                        {sig.verbatim_quotes?.length > 0 && (
                          <div>
                            {sig.verbatim_quotes.slice(0, 3).map((q, qi) => (
                              <blockquote key={qi} className="quote">
                                {q.quote && <p className="quote-text">“{q.quote}”</p>}
                                <div className="quote-meta">
                                  {typeof q.rating === 'number' && q.rating > 0 && (
                                    <span>{'★'.repeat(Math.round(q.rating))}{'☆'.repeat(Math.max(0, 5 - Math.round(q.rating)))}</span>
                                  )}
                                  {q.date && <span>{q.date}</span>}
                                  {q.url && q.url !== sig.source_url && (
                                    <a href={q.url} target="_blank" rel="noreferrer" className="link-pine">
                                      查看该条原文 <ArrowSquareOut size={10} />
                                    </a>
                                  )}
                                </div>
                              </blockquote>
                            ))}
                          </div>
                        )}
                        {sig.source_url && (
                          <a href={sig.source_url} target="_blank" rel="noreferrer" className="src-link">
                            精确定位出处原文 <ArrowSquareOut size={11} />
                          </a>
                        )}
                      </article>
                    );
                  })
                )}

                <section className="skus">
                  <div className="sec-head">
                    <h2 className="sec-title">货架实测</h2>
                    <span className="sec-meta">{detail.skus.length} 个 SKU · 结构化抓取</span>
                  </div>
                  {detail.skus.length === 0 ? (
                    <p className="supply-muted">暂无结构化货架 SKU，可通过独立站探针重新抓取。</p>
                  ) : (
                    <div className="table-scroll">
                      <table className="ledger-table sku-table">
                        <thead>
                          <tr>
                            <th>商品</th>
                            <th>渠道</th>
                            <th>规格</th>
                            <th>价格</th>
                            <th>单粒 / 片</th>
                            <th>库存</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.skus.map((sku) => (
                            <tr key={sku.id} id={`sku-${sku.id}`}>
                              <td>
                                <div className="sku-title">{sku.title}</div>
                                <div className="sku-sub">
                                  {CATEGORY_ZH[sku.category] || sku.category}
                                  {sku.monthly_bought_badge ? ` · ${sku.monthly_bought_badge}` : ''}
                                </div>
                              </td>
                              <td className="mono" style={{ whiteSpace: 'nowrap' }}>{sku.channel}</td>
                              <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                                {sku.pack_count ? `${sku.pack_count} 粒/片` : '—'}
                              </td>
                              <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                                {sku.price_usd ? `$${Number(sku.price_usd).toFixed(2)}` : '—'}
                              </td>
                              <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                                {sku.price_per_unit ? `$${Number(sku.price_per_unit).toFixed(2)}` : '—'}
                              </td>
                              <td>
                                <span className={`stock ${sku.in_stock ? 'in' : 'out'}`}>
                                  <i className="dot" />
                                  {sku.in_stock ? '有货' : '缺货'}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                <section className="supply-block">
                  <div className="sec-head">
                    <h2 className="sec-title">供应链与合规背景核验</h2>
                    <span className="sec-meta">
                      {detail.shipments.length > 0 ? `${detail.shipments.length} 票海运记录` : '已自动核验'}
                    </span>
                  </div>
                  {detail.shipments.length === 0 ? (
                    <p className="supply-muted">
                      已通过全自动零售货架与官网 /pages/faq · /about 无自建工厂深度核验（纯品牌/渠道采购方，无需人工补充海关表）。
                    </p>
                  ) : (
                    <div className="ship-list">
                      {detail.shipments.slice(0, 8).map((sh) => (
                        <div key={sh.id} className="ship-row">
                          <div className="ship-top">
                            <span>{sh.shipper_raw}</span>
                            <span className={`tag ${sh.shipper_type === 'TRADING_CO' ? 'tag-ochre' : ''}`}>
                              {sh.shipper_type === 'TRADING_CO' ? '外贸中间商' : sh.shipper_type === 'FACTORY' ? '生产工厂' : '海外供方'}
                            </span>
                          </div>
                          <div className="ship-meta">
                            <span>HS {sh.hs_code || '3402'} · {Number(sh.teu_count).toFixed(1)} TEU</span>
                            <span>{sh.arrival_date || '近期'}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>

              <aside className="side-col">
                <section>
                  <div className="sec-head">
                    <h2 className="sec-title">决策人</h2>
                    <div className="sec-actions">
                      <button
                        type="button"
                        onClick={handleVerifyContacts}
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
                      >
                        <Plus size={12} /> 补充联系人
                      </button>
                    </div>
                  </div>

                  {typeof detail.brand.metadata?.contact_verification_summary === 'string' &&
                    detail.brand.metadata.contact_verification_summary && (
                      <div className="alert alert-pine" style={{ marginTop: 10, display: 'flex', gap: 6 }}>
                        <ShieldCheck size={13} style={{ flex: '0 0 auto', marginTop: 2 }} />
                        <span>{detail.brand.metadata.contact_verification_summary}</span>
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
                      <div>
                        <button
                          type="button"
                          onClick={handleAddContact}
                          disabled={busyAction === 'ADD_CONTACT'}
                          className="btn-ink btn-sm"
                        >
                          保存并实时 MX 核验
                        </button>
                      </div>
                    </div>
                  )}

                  {detail.contacts.length === 0 ? (
                    <div className="alert alert-ochre" style={{ marginTop: 10 }}>
                      <strong style={{ display: 'block', marginBottom: 2 }}>尚未找到有效决策人</strong>
                      可通过「数据源」使用 AIsa 统一主通道自动深挖决策人，或点击右上角「补充联系人」。
                    </div>
                  ) : (
                    <div className="contact-list">
                      {detail.contacts.map((c) => {
                        const isIrrelevant = c.seniority_role === 'OTHER_IRRELEVANT';
                        const blocked = c.deliverability === 'CS_BLOCKED' || c.deliverability === 'INVALID';
                        const selected = c.id === selectedContactId;
                        const providerTag = formatProviderTag(c.source_provider);
                        const checks = detail.brand.metadata?.contact_tenure_checks as
                          | Record<string, { status?: string; evidence?: string }>
                          | undefined;
                        const chk = checks?.[c.id];
                        const effTenure = c.tenure_status && c.tenure_status !== 'UNCONFIRMED' ? c.tenure_status : chk?.status;
                        return (
                          <label
                            key={c.id}
                            className={`contact-item${blocked || isIrrelevant ? ' is-blocked' : ''}${selected ? ' is-selected' : ''}`}
                          >
                            <input
                              type="radio"
                              name="battle-contact"
                              disabled={blocked}
                              checked={selected}
                              onChange={() => handleSelectContact(c)}
                              className="sr-only"
                            />
                            <span className="contact-radio" aria-hidden="true" />
                            <span className="contact-main">
                              <span className="contact-name-line">
                                <span className="contact-name">{c.full_name}</span>
                                {c.job_title && <span className="contact-title">{c.job_title}</span>}
                                {isIrrelevant && <span className="tag tag-ochre">非采购职能</span>}
                                {effTenure === 'ACTIVE_CONFIRMED' && (
                                  <span
                                    title={chk?.evidence || c.verification_notes || '公开履历核验在职'}
                                    className="tag tag-pine"
                                  >
                                    在职已核验
                                  </span>
                                )}
                                {effTenure === 'LIKELY_DEPARTED' && (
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
                              <span className="contact-email">
                                {c.email ||
                                  (c.source_provider.includes('SEC_EDGAR')
                                    ? 'SEC 官方备案高管（可作为寄样收件人）'
                                    : c.linkedin_url
                                      ? '仅 LinkedIn 通道'
                                      : '待补全邮箱')}
                              </span>
                              {!c.email && !isIrrelevant && detail.brand.normalized_domain && (() => {
                                const learnedPat =
                                  typeof detail.brand.metadata?.learned_email_pattern === 'string'
                                    ? detail.brand.metadata.learned_email_pattern
                                    : null;
                                const guesses = suggestEmailFormats(c.full_name, detail.brand.normalized_domain, learnedPat);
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
                                          if (!await copyText(g.email)) return;
                                          onToast(`已复制邮箱 ${g.email}${g.matchedPattern ? '（匹配同域名规律，建议核验后发送）' : '（请核验后再发）'}`);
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
                                  <ArrowSquareOut size={12} />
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
                                onClick={async (e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  if (!detail) return;
                                  try {
                                    await api(`/contacts/${c.id}/reject`, {
                                      method: 'POST',
                                      body: JSON.stringify({ reason: '人工纠错：不属于该公司或非决策人' }),
                                    });
                                    await Promise.all([loadDetail(detail.opportunity.id), loadList()]);
                                    onToast(`已屏蔽错误联系人「${c.full_name}」并重算评分`);
                                  } catch (err) {
                                    onToast(err instanceof Error ? err.message : '屏蔽联系人失败', true);
                                  }
                                }}
                                className="reject-btn"
                                aria-label="屏蔽错误联系人"
                              >
                                <X size={12} />
                              </button>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}

                  {Boolean(detail.brand.metadata?.hq_address || detail.brand.metadata?.hq_phone) && (
                    <div className="shipping-box">
                      <div className="shipping-top">
                        <b>
                          <MapPin size={12} />
                          实体寄样与直拨通道
                          {typeof detail.brand.metadata?.sec_entity_name === 'string' && (
                            <span style={{ fontWeight: 400, color: 'var(--muted)' }}>({detail.brand.metadata.sec_entity_name})</span>
                          )}
                        </b>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          {typeof detail.brand.metadata?.sec_filing_url === 'string' && detail.brand.metadata.sec_filing_url && (
                            <a href={detail.brand.metadata.sec_filing_url} target="_blank" rel="noreferrer" className="link-pine">
                              SEC 原件 <ArrowSquareOut size={10} />
                            </a>
                          )}
                          {typeof detail.brand.metadata?.usaspending_url === 'string' && detail.brand.metadata.usaspending_url && (
                            <a href={detail.brand.metadata.usaspending_url} target="_blank" rel="noreferrer" className="link-pine">
                              中标 PO 档案 <ArrowSquareOut size={10} />
                            </a>
                          )}
                          <button type="button" onClick={handleCopyShippingLabel} className="btn-soft btn-xs">
                            <Copy size={10} /> 复制寄样面单
                          </button>
                        </div>
                      </div>
                      {typeof detail.brand.metadata?.hq_address === 'string' && detail.brand.metadata.hq_address && (
                        <div className="shipping-address">{detail.brand.metadata.hq_address}</div>
                      )}
                      {typeof detail.brand.metadata?.hq_phone === 'string' && detail.brand.metadata.hq_phone && (
                        <div className="shipping-phone">
                          <Phone size={11} /> 直拨: {detail.brand.metadata.hq_phone}
                        </div>
                      )}
                    </div>
                  )}
                </section>

                <section className="composer" aria-label="开发信">
                  <div className="composer-head">
                    <div className="c-title">
                      <h3>开发信</h3>
                      <span>STEP {stepTab}</span>
                    </div>
                    <div className="c-tabs" role="tablist" aria-label="发送渠道">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={channelTab === 'EMAIL'}
                        onClick={() => handleSwitchChannel('EMAIL')}
                        className={`c-tab${channelTab === 'EMAIL' ? ' active' : ''}`}
                      >
                        <EnvelopeSimple size={12} /> Email
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={channelTab === 'LINKEDIN'}
                        onClick={() => handleSwitchChannel('LINKEDIN')}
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
                        onChange={(e) => handleSwapSolutionCard(e.target.value)}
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
                          onClick={() => handleSwitchStep(st)}
                          className={`c-step${stepTab === st ? ' active' : ''}`}
                        >
                          {st === 1 ? 'Step 1 · 首次破冰' : st === 2 ? 'Step 2 · Day 4 跟进' : 'Step 3 · 最后跟进'}
                        </button>
                      ))}
                      {!availableSteps.includes(2) && (
                        <button
                          type="button"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleGenerateFollowup(2)}
                          className="c-step dashed"
                        >
                          + 第 2 轮跟进
                        </button>
                      )}
                      {availableSteps.includes(2) && !availableSteps.includes(3) && (
                        <button
                          type="button"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleGenerateFollowup(3)}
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
                          onClick={() => handleRegeneratePitch(undefined, undefined, 'en')}
                          disabled={Boolean(busyAction)}
                          className="btn-outline btn-xs"
                        >
                          <ArrowClockwise size={12} className={busyAction === 'REGEN' ? 'spinning' : ''} /> 英文重写
                        </button>
                        {(() => {
                          const cCode = (detail.market_rankings?.[0]?.country_code || detail.brand.hq_country || 'US').toUpperCase();
                          const cm = COUNTRY_META[cCode];
                          if (!cm || cm.langCode === 'en') return null;
                          return (
                            <button
                              type="button"
                              onClick={() => handleRegeneratePitch(undefined, undefined, 'local')}
                              disabled={Boolean(busyAction)}
                              className="btn-soft btn-xs"
                            >
                              <ArrowClockwise size={12} className={busyAction === 'REGEN_LOCAL' ? 'spinning' : ''} /> {cm.langZh}生成
                            </button>
                          );
                        })()}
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
                        placeholder="Email Subject"
                        className="c-subject"
                      />
                    </div>
                  )}

                  <div className="c-body">
                    <label className="c-label" htmlFor="draft-body">正文</label>
                    <textarea
                      id="draft-body"
                      rows={channelTab === 'EMAIL' ? 9 : 3}
                      value={draftBody}
                      onChange={(e) => setDraftBody(e.target.value)}
                      className="c-textarea"
                    />
                  </div>

                  <div className="composer-foot">
                    {activeMsg?.fact_citations && activeMsg.fact_citations.length > 0 && (
                      <div className="cites">
                        <span className="cites-label">事实引用护栏已验证</span>
                        {activeMsg.fact_citations.map((cit, i) => {
                          const sigIdx = cit.kind === 'SIGNAL' ? detail.signals.findIndex((s) => s.id === cit.id) : -1;
                          const prefix = cit.kind === 'SIGNAL' && sigIdx >= 0 ? `[${sigIdx + 1}]` : cit.kind === 'SKU' ? '[SKU]' : `[${cit.label}]`;
                          return (
                            <button
                              key={i}
                              type="button"
                              className="cite"
                              title={cit.excerpt}
                              onClick={() => jumpToCitation(cit)}
                            >
                              {prefix} {cit.excerpt.slice(0, 34)}{cit.excerpt.length > 34 ? '…' : ''}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {activeMsg?.validation_passed && (
                      <div className="factcheck"><i className="dot" />事实引用已核对原文，未使用未经证实的数据</div>
                    )}

                    <div className="send-row">
                      {channelTab === 'EMAIL' && (
                        <button
                          type="button"
                          disabled={Boolean(busyAction) || !canSend}
                          onClick={() => handleDispatch(detail.sender_email ? 'SMTP' : 'COPY_ONLY')}
                          className="btn-send"
                          title={detail.sender_email ? `发件人：${detail.sender_email}` : '尚未绑定可用邮箱，仅复制全文'}
                        >
                          <PaperPlaneTilt size={14} weight="bold" />
                          {busyAction === 'SMTP' ? '正在发送…' : detail.sender_email ? '批准并发送' : '批准并复制全文'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={Boolean(busyAction) || !canSend}
                        onClick={() => handleDispatch('COPY_MARK_SENT')}
                        className="btn-ink"
                      >
                        <CheckCircle size={14} /> 复制并记为已发送
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(busyAction) || !activeMsg}
                        onClick={() => handleDispatch('COPY_ONLY')}
                        className="icon-btn"
                        title="仅复制"
                        aria-label="仅复制"
                      >
                        <Copy size={14} />
                      </button>
                    </div>

                    <div className="send-note">
                      <span>发送前由你人工拍板 · 4 天未回自动提醒跟进</span>
                      <div className="exclude-wrap">
                        <button
                          type="button"
                          onClick={() => setShowExcludeBox((v) => !v)}
                          className="btn-danger btn-xs"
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
                              style={{ height: 30 }}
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
                              onClick={handleExclude}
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
              </aside>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
