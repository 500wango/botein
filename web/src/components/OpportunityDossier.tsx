import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowClockwise,
  ArrowSquareOut,
  LinkedinLogo,
  PaperPlaneTilt,
  PencilSimple,
  Phone,
  Sparkle,
} from '@phosphor-icons/react';
import {
  api,
  COUNTRY_META,
  SEGMENT_BADGE,
  type BattlecardDetail,
  type OpportunityListItem,
} from '../api';
import { fetchCached, getCached, invalidateCache, prefetchCached } from '../lib/cache';
import { ContactsSection } from './dossier/ContactsSection';
import { EvidenceSection } from './dossier/EvidenceSection';
import { OutreachComposer } from './dossier/OutreachComposer';
import { QueueSidebar, type QueueSort } from './dossier/QueueSidebar';

interface OpportunityDossierProps {
  selectedOppId: string | null;
  onSelectOpp: (id: string | null) => void;
  refreshSignal: number;
  onToast: (msg: string, isErr?: boolean) => void;
  onJumpSources: () => void;
  onItemsLoaded?: (items: OpportunityListItem[]) => void;
}

interface OppListResponse {
  items: OpportunityListItem[];
  counts: Record<string, number>;
  country_counts?: Record<string, number>;
}

const isDeliverableStatus = (status?: string | null) =>
  Boolean(status && ['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(status));

function DossierSkeleton() {
  return (
    <div className="sk-dossier" aria-busy="true" aria-label="正在加载客户档案">
      <div className="sk-row-flex">
        <div className="sk" style={{ width: 260, height: 14 }} />
        <div className="sk" style={{ width: 88, height: 28, borderRadius: 7 }} />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 240px', gap: 28, paddingTop: 10 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="sk" style={{ width: 180, height: 22 }} />
          <div className="sk" style={{ width: '62%', height: 42, borderRadius: 8 }} />
          <div className="sk" style={{ width: '88%', height: 18 }} />
          <div className="sk" style={{ width: '74%', height: 18 }} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, borderLeft: '1px solid var(--rule)', paddingLeft: 24 }}>
          <div className="sk" style={{ width: 90, height: 54, borderRadius: 8 }} />
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="sk" style={{ width: '100%', height: 12 }} />
          ))}
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 14 }}>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="sk" style={{ height: 56, borderRadius: 7 }} />
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 370px', gap: 32, marginTop: 8 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {[0, 1, 2].map((i) => (
            <div key={i} className="sk" style={{ height: 108, borderRadius: 8 }} />
          ))}
        </div>
        <div className="sk" style={{ height: 420, borderRadius: 10 }} />
      </div>
    </div>
  );
}

export function OpportunityDossier({
  selectedOppId,
  onSelectOpp,
  refreshSignal,
  onToast,
  onJumpSources,
  onItemsLoaded,
}: OpportunityDossierProps) {
  const [statusFilter, setStatusFilter] = useState('ACTIVE_BATTLE');
  const [segmentFilter, setSegmentFilter] = useState('ALL');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [signalFilter, setSignalFilter] = useState('ALL');
  const [countryFilter, setCountryFilter] = useState('ALL');
  const [emailFilter, setEmailFilter] = useState<'' | 'true' | 'dm_verified'>('');
  const [sortBy, setSortBy] = useState<QueueSort>('score');
  const [searchQ, setSearchQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [showFilters, setShowFilters] = useState(false);

  const listCacheKey = `opp-list:${statusFilter}|${segmentFilter}|${categoryFilter}|${signalFilter}|${countryFilter}|${emailFilter}|${sortBy}|${debouncedQ}`;
  const cachedList = getCached<OppListResponse>(listCacheKey);

  const [items, setItems] = useState<OpportunityListItem[]>(cachedList?.items || []);
  const [counts, setCounts] = useState<Record<string, number>>(cachedList?.counts || {});
  const [countryCounts, setCountryCounts] = useState<Record<string, number>>(cachedList?.country_counts || {});
  const [loadingList, setLoadingList] = useState(!cachedList);

  const [editingDomain, setEditingDomain] = useState(false);
  const [domainInput, setDomainInput] = useState('');

  const [loadedDetail, setDetail] = useState<BattlecardDetail | null>(() =>
    selectedOppId ? getCached<BattlecardDetail>(`opp-detail:${selectedOppId}`) || null : null,
  );
  const detail = loadedDetail?.opportunity.id === selectedOppId ? loadedDetail : null;
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [isCrumbStuck, setIsCrumbStuck] = useState(false);

  const [channelTab, setChannelTab] = useState<'EMAIL' | 'LINKEDIN'>('EMAIL');
  const [stepTab, setStepTab] = useState<number>(1);
  const [selectedContactId, setSelectedContactId] = useState('');
  const [greetingSyncNonce, setGreetingSyncNonce] = useState(0);
  const [busyAction, setBusyAction] = useState('');
  const [exportingFmt, setExportingFmt] = useState<'xlsx' | 'csv' | ''>('');

  const copyDialog = useRef<HTMLDialogElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const dossierPanelRef = useRef<HTMLElement>(null);
  const stickySentinelRef = useRef<HTMLDivElement>(null);

  const selectedOppIdRef = useRef<string | null>(selectedOppId);
  selectedOppIdRef.current = selectedOppId;
  const channelTabRef = useRef<'EMAIL' | 'LINKEDIN'>(channelTab);
  channelTabRef.current = channelTab;
  const listReqSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailReqSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const prevFilterKeyRef = useRef<string | null>(null);

  // Debounce search query (180ms) so fast typing never hammers PostgreSQL
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(searchQ), searchQ === '' ? 0 : 180);
    return () => clearTimeout(t);
  }, [searchQ]);

  const applyDetailState = useCallback((res: BattlecardDetail, preferredStep?: number) => {
    setDetail(res);
    const stepsAvailable = [...new Set(res.messages.map((m) => m.step_number))].sort((a, b) => a - b);
    const targetStep =
      preferredStep && stepsAvailable.includes(preferredStep)
        ? preferredStep
        : res.opportunity.status === 'FOLLOW_UP_DUE'
          ? res.messages.find((m) => m.channel === 'EMAIL' && !m.sent_at && m.step_number > 1)?.step_number ?? stepsAvailable.at(-1) ?? 1
          : stepsAvailable[0] || 1;
    setStepTab(targetStep);
    const activeMsg = res.messages.find((m) => m.channel === channelTabRef.current && m.step_number === targetStep);
    const usableContact =
      res.contacts.find((c) => !['INVALID', 'CS_BLOCKED'].includes(c.deliverability) && c.seniority_role !== 'OTHER_IRRELEVANT') ||
      res.contacts[0];
    setSelectedContactId(activeMsg?.contact_id || usableContact?.id || '');
    setEditingDomain(false);
  }, []);

  const loadList = useCallback(
    async (opts?: { syncSelection?: boolean; force?: boolean }) => {
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;
      const reqSeq = ++listReqSeqRef.current;

      const hit = !opts?.force ? getCached<OppListResponse>(listCacheKey) : undefined;
      if (hit) {
        setItems(hit.items);
        setCounts(hit.counts);
        if (hit.country_counts) setCountryCounts(hit.country_counts);
        onItemsLoaded?.(hit.items);
        setLoadingList(false);
      } else {
        setLoadingList(true);
      }

      try {
        const qs = new URLSearchParams({
          status: statusFilter,
          segment: segmentFilter,
          category: categoryFilter,
          signal: signalFilter,
          country: countryFilter,
          has_email: emailFilter,
          sort: sortBy,
          q: debouncedQ,
        });
        const res = await fetchCached<OppListResponse>(
          listCacheKey,
          () => api<OppListResponse>(`/opportunities?${qs}`, { signal: controller.signal }),
          { force: opts?.force, staleTimeMs: 12_000 },
        );
        if (reqSeq !== listReqSeqRef.current) return;
        setItems(res.items);
        setCounts(res.counts);
        if (res.country_counts) setCountryCounts(res.country_counts);
        onItemsLoaded?.(res.items);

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
        if (reqSeq === listReqSeqRef.current) setLoadingList(false);
      }
    },
    [
      listCacheKey,
      statusFilter,
      segmentFilter,
      categoryFilter,
      signalFilter,
      countryFilter,
      emailFilter,
      sortBy,
      debouncedQ,
      onSelectOpp,
      onToast,
      onItemsLoaded,
    ],
  );

  const loadDetail = useCallback(
    async (id: string, opts?: { preferredStep?: number; force?: boolean }) => {
      // A mutation on a previous dossier may finish after the user has moved on.
      if (id !== selectedOppIdRef.current) return;
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      const reqSeq = ++detailReqSeqRef.current;
      const cacheKey = `opp-detail:${id}`;

      const hit = !opts?.force ? getCached<BattlecardDetail>(cacheKey) : undefined;
      if (hit) {
        applyDetailState(hit, opts?.preferredStep);
        setLoadingDetail(false);
      } else {
        setLoadingDetail(true);
      }

      try {
        const res = await fetchCached<BattlecardDetail>(
          cacheKey,
          () => api<BattlecardDetail>(`/opportunities/${id}`, { signal: controller.signal }),
          { force: opts?.force, staleTimeMs: 15_000 },
        );
        if (reqSeq !== detailReqSeqRef.current || id !== selectedOppIdRef.current) return;
        applyDetailState(res, opts?.preferredStep);
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return;
        if (reqSeq !== detailReqSeqRef.current) return;
        onToast(err instanceof Error ? err.message : '加载客户档案失败', true);
      } finally {
        if (reqSeq === detailReqSeqRef.current) setLoadingDetail(false);
      }
    },
    [applyDetailState, onToast],
  );

  const handlePrefetchOpp = useCallback((id: string) => {
    prefetchCached(`opp-detail:${id}`, () => api<BattlecardDetail>(`/opportunities/${id}`), 45_000);
  }, []);

  useEffect(() => {
    const isFilterChange = prevFilterKeyRef.current !== null && prevFilterKeyRef.current !== listCacheKey;
    prevFilterKeyRef.current = listCacheKey;
    void loadList({ syncSelection: isFilterChange, force: refreshSignal > 0 && !isFilterChange });
  }, [loadList, listCacheKey, refreshSignal]);

  useEffect(() => {
    if (selectedOppId) {
      dossierPanelRef.current?.scrollTo({ top: 0 });
      setIsCrumbStuck(false);
      void loadDetail(selectedOppId);
    } else {
      detailAbortRef.current?.abort();
      detailReqSeqRef.current++;
      setDetail(null);
      setLoadingDetail(false);
    }
  }, [selectedOppId, loadDetail, refreshSignal]);

  // Prefetch adjacent items (J / K next & prev) for 0ms keyboard triage
  useEffect(() => {
    if (!selectedOppId || items.length < 2) return;
    const idx = items.findIndex((x) => x.id === selectedOppId);
    if (idx === -1) return;
    const next = items[idx + 1];
    const prev = items[idx - 1];
    if (next) handlePrefetchOpp(next.id);
    if (prev) handlePrefetchOpp(prev.id);
  }, [selectedOppId, items, handlePrefetchOpp]);

  // Observe sticky header sentinel via IntersectionObserver (zero scroll handler jank!)
  useEffect(() => {
    const sentinel = stickySentinelRef.current;
    const root = dossierPanelRef.current;
    if (!sentinel || !root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setIsCrumbStuck(!entries[0]?.isIntersecting);
      },
      { root, threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [detail?.opportunity.id]);

  useEffect(() => {
    return () => {
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  // Keyboard J / K navigation & '/' search focus
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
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

  const copyText = useCallback(async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const dialog = copyDialog.current;
      if (!dialog) return false;
      const field = dialog.querySelector('textarea');
      if (field) field.value = text;
      dialog.showModal();
      field?.select();
      return false;
    }
  }, []);

  const handleCopyWithToast = useCallback(
    async (text: string, msg: string) => {
      const ok = await copyText(text);
      if (ok) onToast(msg);
      return ok;
    },
    [copyText, onToast],
  );

  const handleClearAllFilters = useCallback(() => {
    setCountryFilter('ALL');
    setSegmentFilter('ALL');
    setCategoryFilter('ALL');
    setSignalFilter('ALL');
    setEmailFilter('');
  }, []);

  const handleToggleFilters = useCallback(() => setShowFilters((v) => !v), []);

  const handleSwitchChannel = useCallback(
    (next: 'EMAIL' | 'LINKEDIN') => {
      setChannelTab(next);
      if (!detail) return;
      const msg = detail.messages.find((m) => m.channel === next && m.step_number === stepTab);
      if (msg?.contact_id) setSelectedContactId(msg.contact_id);
    },
    [detail, stepTab],
  );

  const handleSwitchStep = useCallback(
    (nextStep: number) => {
      setStepTab(nextStep);
      if (!detail) return;
      const msg = detail.messages.find((m) => m.channel === channelTab && m.step_number === nextStep);
      if (msg?.contact_id) setSelectedContactId(msg.contact_id);
    },
    [detail, channelTab],
  );

  const handleSwapSolutionCard = useCallback(
    async (cardId: string) => {
      if (!detail) return;
      setBusyAction('SWAP_CARD');
      try {
        await api(`/opportunities/${detail.opportunity.id}/solution-card`, {
          method: 'POST',
          body: JSON.stringify({ solution_card_id: cardId }),
        });
        invalidateCache(`opp-detail:${detail.opportunity.id}`);
        await loadDetail(detail.opportunity.id, { preferredStep: stepTab, force: true });
        onToast('已切换对治方案卡并刷新破冰草稿');
      } catch (err) {
        onToast(err instanceof Error ? err.message : '切换失败', true);
      } finally {
        setBusyAction('');
      }
    },
    [detail, stepTab, loadDetail, onToast],
  );

  const handleRegeneratePitch = useCallback(
    async (language: 'en' | 'local' = 'en') => {
      if (!detail) return;
      setBusyAction(language === 'local' ? 'REGEN_LOCAL' : 'REGEN');
      try {
        await api(`/opportunities/${detail.opportunity.id}/regenerate-pitch`, {
          method: 'POST',
          body: JSON.stringify({
            contact_id: selectedContactId || undefined,
            step_number: stepTab,
            language,
          }),
        });
        invalidateCache(`opp-detail:${detail.opportunity.id}`);
        await loadDetail(detail.opportunity.id, { preferredStep: stepTab, force: true });
        onToast(language === 'local' ? '已按目标国当地语言重新生成开发信' : '已结合所选联系人职能与目标国合规卖点重写英文草稿');
      } catch (err) {
        onToast(err instanceof Error ? err.message : '生成失败', true);
      } finally {
        setBusyAction('');
      }
    },
    [detail, selectedContactId, stepTab, loadDetail, onToast],
  );

  const handleGenerateFollowup = useCallback(
    async (stepNumber: 2 | 3) => {
      if (!detail) return;
      setBusyAction('FOLLOWUP');
      try {
        await api(`/opportunities/${detail.opportunity.id}/followup-draft`, {
          method: 'POST',
          body: JSON.stringify({ step_number: stepNumber, contact_id: selectedContactId || undefined }),
        });
        invalidateCache(`opp-detail:${detail.opportunity.id}`);
        await loadDetail(detail.opportunity.id, { preferredStep: stepNumber, force: true });
        onToast(`已生成第 ${stepNumber} 轮跟进草稿`);
      } catch (err) {
        onToast(err instanceof Error ? err.message : '生成跟进草稿失败', true);
      } finally {
        setBusyAction('');
      }
    },
    [detail, selectedContactId, loadDetail, onToast],
  );

  const handleRefreshBattlecard = useCallback(async () => {
    if (!detail) return;
    setBusyAction('REFRESH');
    try {
      const res = await api<{ brandName: string; totalScore: number; steps: string[] }>(
        `/opportunities/${detail.opportunity.id}/refresh`,
        { method: 'POST' },
      );
      invalidateCache();
      await Promise.all([
        loadList({ force: true }),
        loadDetail(detail.opportunity.id, { preferredStep: stepTab, force: true }),
      ]);
      onToast(`${res.brandName} 重挖完成 (新评分 ${res.totalScore}/100)`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '重挖失败', true);
    } finally {
      setBusyAction('');
    }
  }, [detail, stepTab, loadList, loadDetail, onToast]);

  const handleVerifyContacts = useCallback(async () => {
    if (!detail) return;
    setBusyAction('VERIFY_CONTACTS');
    try {
      const res = await api<{
        summaryText: string;
        inferredEmails: number;
        deliverable: number;
        invalid: number;
      }>(`/opportunities/${detail.opportunity.id}/verify-contacts`, { method: 'POST' });
      invalidateCache();
      await Promise.all([
        loadList({ force: true }),
        loadDetail(detail.opportunity.id, { preferredStep: stepTab, force: true }),
      ]);
      onToast(res.summaryText || '联系方式核验完成');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '核验联系方式失败', true);
    } finally {
      setBusyAction('');
    }
  }, [detail, stepTab, loadList, loadDetail, onToast]);

  const handleDispatch = useCallback(
    async (mode: 'SMTP' | 'COPY_MARK_SENT' | 'COPY_ONLY', subject: string, body: string): Promise<boolean> => {
      if (!detail || detail.opportunity.id !== selectedOppIdRef.current) return false;
      const msg = detail.messages.find((m) => m.channel === channelTab && m.step_number === stepTab);
      if (!msg) return false;
      setBusyAction(mode);
      try {
        const fullCopy = channelTab === 'EMAIL' ? `Subject: ${subject}\n\n${body}` : body;
        if (mode !== 'SMTP') {
          if (!(await copyText(fullCopy))) return false;
          if (mode === 'COPY_ONLY') {
            onToast('已复制到剪贴板');
            return true;
          }
        }
        if (detail.opportunity.id !== selectedOppIdRef.current) return false;
        if (!detail.contacts.some((contact) => contact.id === selectedContactId)) {
          onToast('请先选择当前商机的有效联系人', true);
          return false;
        }
        const res = await api<{ status: string; mode: string }>(`/messages/${msg.id}/dispatch`, {
          method: 'POST',
          body: JSON.stringify({ subject, body, contact_id: selectedContactId, mode }),
        });
        invalidateCache();
        await Promise.all([
          loadList({ force: true }),
          loadDetail(detail.opportunity.id, { preferredStep: stepTab, force: true }),
        ]);
        const action = res.mode === 'SMTP_SENT' ? '已通过企业邮箱发送' : '已复制全文并记录为已触达';
        onToast(stepTab < 3 ? `${action}，4 天未回将提醒跟进` : `${action}，本轮跟进已结束`);
        return true;
      } catch (err) {
        onToast(err instanceof Error ? err.message : '操作失败', true);
        return false;
      } finally {
        setBusyAction('');
      }
    },
    [detail, channelTab, stepTab, selectedContactId, copyText, loadList, loadDetail, onToast],
  );

  const handleExclude = useCallback(
    async (category: string, train: boolean) => {
      if (!detail) return;
      setBusyAction('EXCLUDE');
      try {
        await api(`/opportunities/${detail.opportunity.id}/disqualify`, {
          method: 'POST',
          body: JSON.stringify({
            category,
            reason:
              category === 'SELF_MANUFACTURER'
                ? '品牌自有工厂 / 同业代工厂'
                : category === 'EXCLUDED_GIANT'
                  ? '跨国日化巨头'
                  : category === 'BELOW_MOQ'
                    ? '体量低于工厂起订量'
                    : '品类不匹配/已有深度绑厂',
            train_filter: train,
          }),
        });
        invalidateCache();
        onToast('已排除该商机' + (train ? '并写入工作区过滤规则' : ''));
        await loadList({ syncSelection: true, force: true });
      } catch (err) {
        onToast(err instanceof Error ? err.message : '排除失败', true);
      } finally {
        setBusyAction('');
      }
    },
    [detail, loadList, onToast],
  );

  const handleAddContact = useCallback(
    async (payload: { full_name: string; job_title: string; email: string; linkedin_url: string }): Promise<boolean> => {
      if (!detail || !payload.full_name.trim()) return false;
      setBusyAction('ADD_CONTACT');
      try {
        const res = await api<{ deliverability: string }>(`/opportunities/${detail.opportunity.id}/contacts`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        invalidateCache();
        await Promise.all([
          loadList({ force: true }),
          loadDetail(detail.opportunity.id, { force: true }),
        ]);
        onToast(`联系人已保存，邮箱实时核验状态：${res.deliverability}`);
        return true;
      } catch (err) {
        onToast(err instanceof Error ? err.message : '保存联系人失败', true);
        return false;
      } finally {
        setBusyAction('');
      }
    },
    [detail, loadList, loadDetail, onToast],
  );

  const handleRejectContact = useCallback(
    async (contact: BattlecardDetail['contacts'][number]) => {
      if (!detail) return;
      try {
        await api(`/contacts/${contact.id}/reject`, {
          method: 'POST',
          body: JSON.stringify({ reason: '人工纠错：不属于该公司或非决策人' }),
        });
        invalidateCache();
        await Promise.all([
          loadDetail(detail.opportunity.id, { force: true }),
          loadList({ force: true }),
        ]);
        onToast(`已屏蔽错误联系人「${contact.full_name}」并重算评分`);
      } catch (err) {
        onToast(err instanceof Error ? err.message : '屏蔽联系人失败', true);
      }
    },
    [detail, loadDetail, loadList, onToast],
  );

  const handleMerge = useCallback(
    async (sourceBrandId: string) => {
      if (!detail) return;
      setBusyAction('MERGE');
      try {
        const merged = await api<{ refresh_pending: boolean }>(`/opportunities/${detail.opportunity.id}/merge`, {
          method: 'POST',
          body: JSON.stringify({ source_brand_id: sourceBrandId }),
        });
        invalidateCache();
        await Promise.all([
          loadList({ force: true }),
          loadDetail(detail.opportunity.id, { force: true }),
        ]);
        onToast(merged.refresh_pending ? '品牌已合并，草稿或归因尚需刷新' : '已完成同品牌实体合并并重算评分');
      } catch (err) {
        onToast(err instanceof Error ? err.message : '合并失败', true);
      } finally {
        setBusyAction('');
      }
    },
    [detail, loadList, loadDetail, onToast],
  );

  const handleSelectContact = useCallback((contact: BattlecardDetail['contacts'][number]) => {
    setSelectedContactId(contact.id);
    setGreetingSyncNonce((n) => n + 1);
  }, []);

  const handleCopyShippingLabel = useCallback(async (): Promise<boolean> => {
    if (!detail) return false;
    const meta = (detail.brand.metadata || {}) as Record<string, unknown>;
    const addr = typeof meta.hq_address === 'string' ? meta.hq_address : '';
    const phone = typeof meta.hq_phone === 'string' ? meta.hq_phone : '';
    const entity = typeof meta.sec_entity_name === 'string' ? meta.sec_entity_name : detail.brand.canonical_name;
    const selected = detail.contacts.find((c) => c.id === selectedContactId) || detail.contacts[0];
    const attn = selected
      ? `${selected.full_name}${selected.job_title ? ` (${selected.job_title})` : ''}`
      : 'Head of Supply Chain / Operations';
    const label = [
      `Company: ${entity}`,
      `Attn: ${attn}`,
      addr ? `Address: ${addr}` : '',
      phone ? `Tel: ${phone}` : '',
      'Contents: LANCCO 20-Pod Sample Evaluation Kit (No Commercial Value)',
    ]
      .filter(Boolean)
      .join('\n');
    const ok = await copyText(label);
    if (ok) onToast('已复制实体寄样面单（含收件高管与直拨电话）');
    return ok;
  }, [detail, selectedContactId, copyText, onToast]);

  const handleExportOpportunities = useCallback(
    async (format: 'xlsx' | 'csv') => {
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
          q: debouncedQ.trim(),
        });
        const res = await fetch(`/api/v2/opportunities/export?${qs.toString()}`, { credentials: 'include' });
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
    },
    [statusFilter, segmentFilter, categoryFilter, signalFilter, countryFilter, emailFilter, debouncedQ, onToast],
  );

  const jumpToCitation = useCallback((cit: { kind: string; id: string; label: string; excerpt: string }) => {
    const id = cit.kind === 'SIGNAL' ? `sig-${cit.id}` : cit.kind === 'SKU' ? `sku-${cit.id}` : '';
    if (!id) return;
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1350);
  }, []);

  const selectedContact = useMemo(
    () => detail?.contacts.find((c) => c.id === selectedContactId) || null,
    [detail?.contacts, selectedContactId],
  );

  const hasDeliverableContact = useMemo(
    () =>
      Boolean(
        detail?.contacts.some(
          (c) => isDeliverableStatus(c.deliverability) && c.seniority_role !== 'OTHER_IRRELEVANT',
        ),
      ),
    [detail?.contacts],
  );

  const verdict = useMemo(() => {
    if (!detail) return { label: '继续观察', tone: 'watch' };
    if (detail.opportunity.total_score >= 70) {
      return hasDeliverableContact
        ? { label: '建议本周联系', tone: 'urgent' }
        : { label: '先补全联系人', tone: 'urgent' };
    }
    return { label: '继续观察', tone: 'watch' };
  }, [detail, hasDeliverableContact]);

  return (
    <div className="desk-grid">
      <dialog ref={copyDialog} className="editorial-dialog" aria-labelledby="manual-copy-title">
        <form method="dialog">
          <p id="manual-copy-title">自动复制被浏览器拦截，请手动复制下方内容（尚未记录发送）。</p>
          <textarea aria-label="待复制内容" readOnly rows={10} />
          <div className="dialog-foot">
            <button className="btn-ink btn-sm">关闭</button>
          </div>
        </form>
      </dialog>

      <QueueSidebar
        items={items}
        counts={counts}
        countryCounts={countryCounts}
        loadingList={loadingList}
        selectedOppId={selectedOppId}
        statusFilter={statusFilter}
        segmentFilter={segmentFilter}
        categoryFilter={categoryFilter}
        signalFilter={signalFilter}
        countryFilter={countryFilter}
        emailFilter={emailFilter}
        sortBy={sortBy}
        searchQ={searchQ}
        showFilters={showFilters}
        exportingFmt={exportingFmt}
        searchInputRef={searchInputRef}
        onSelectOpp={onSelectOpp}
        onPrefetchOpp={handlePrefetchOpp}
        onStatusFilter={setStatusFilter}
        onSegmentFilter={setSegmentFilter}
        onCategoryFilter={setCategoryFilter}
        onSignalFilter={setSignalFilter}
        onCountryFilter={setCountryFilter}
        onEmailFilter={setEmailFilter}
        onSortBy={setSortBy}
        onSearchQ={setSearchQ}
        onToggleFilters={handleToggleFilters}
        onClearAllFilters={handleClearAllFilters}
        onExport={handleExportOpportunities}
        onJumpSources={onJumpSources}
      />

      <section ref={dossierPanelRef} className="dossier-panel" aria-live="polite">
        {loadingDetail && !detail ? (
          <DossierSkeleton />
        ) : !detail ? (
          <div className="empty-state" style={{ padding: '96px 32px' }}>
            <Sparkle size={26} weight="regular" style={{ color: 'var(--vermilion-text)' }} />
            <h3>选择左侧任意品牌查看商机档案</h3>
            <p>货架 SKU 定价、90 天痛点差评、海运提单、关键决策人与开发信全在一份卷宗里。</p>
          </div>
        ) : (
          <div className="dossier-inner">
            <div ref={stickySentinelRef} style={{ height: 1, marginBottom: -1 }} aria-hidden="true" />

            <div className={`d-crumb${isCrumbStuck ? ' is-stuck' : ''}`}>
              <div className="crumb-left">
                <div className="crumb-path">
                  商机档案 / <b>{detail.brand.hq_country || 'US'} · {detail.brand.canonical_name}</b> / {detail.opportunity.primary_source_attribution}
                </div>
                <span className="crumb-sticky-badge">
                  <span>{detail.brand.canonical_name}</span>
                  <span style={{ color: 'var(--vermilion-bright)' }}>{detail.opportunity.total_score}</span>
                </span>
              </div>
              <div className="d-actions">
                <button
                  type="button"
                  onClick={() => document.getElementById('dossier-composer')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                  className="ghost-btn"
                  title="定位到右侧开发信"
                >
                  <PaperPlaneTilt size={13} /> 开发信
                </button>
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

            {detail.near_matches.length > 0 && (
              <div
                className="alert alert-ochre"
                style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginTop: 14 }}
              >
                <span>
                  发现疑似同集团/别名实体：
                  {detail.near_matches.map((m) => ` ${m.canonical_name}${m.normalized_domain ? ` (${m.normalized_domain})` : ''}`).join('、')}
                </span>
                <button type="button" onClick={() => handleMerge(detail.near_matches[0].id)} className="btn-ink btn-xs">
                  合并至当前品牌
                </button>
              </div>
            )}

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
                    <span className="hero-place tabular">月销估算 ~{detail.brand.estimated_monthly_units.toLocaleString()} 件</span>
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
                          invalidateCache();
                          await Promise.all([
                            loadDetail(detail.opportunity.id, { force: true }),
                            loadList({ force: true }),
                          ]);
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
                        autoFocus
                        value={domainInput}
                        onChange={(e) => setDomainInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setEditingDomain(false);
                        }}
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
              <EvidenceSection
                signals={detail.signals}
                skus={detail.skus}
                shipments={detail.shipments}
              />

              <aside className="side-col">
                <ContactsSection
                  brand={detail.brand}
                  contacts={detail.contacts}
                  selectedContactId={selectedContactId}
                  busyAction={busyAction}
                  onSelectContact={handleSelectContact}
                  onVerifyContacts={handleVerifyContacts}
                  onAddContact={handleAddContact}
                  onRejectContact={handleRejectContact}
                  onCopyText={handleCopyWithToast}
                  onCopyShippingLabel={handleCopyShippingLabel}
                />

                <OutreachComposer
                  key={detail.opportunity.id}
                  detail={detail}
                  channelTab={channelTab}
                  stepTab={stepTab}
                  selectedContact={selectedContact}
                  greetingSyncNonce={greetingSyncNonce}
                  busyAction={busyAction}
                  onSwitchChannel={handleSwitchChannel}
                  onSwitchStep={handleSwitchStep}
                  onSwapSolutionCard={handleSwapSolutionCard}
                  onGenerateFollowup={handleGenerateFollowup}
                  onRegeneratePitch={handleRegeneratePitch}
                  onDispatch={handleDispatch}
                  onExclude={handleExclude}
                  onJumpCitation={jumpToCitation}
                />
              </aside>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
export default OpportunityDossier;
