import { memo, useEffect, useRef, useState, type RefObject } from 'react';
import { Anchor } from '@phosphor-icons/react/Anchor';
import { DownloadSimple } from '@phosphor-icons/react/DownloadSimple';
import { MagnifyingGlass } from '@phosphor-icons/react/MagnifyingGlass';
import { SlidersHorizontal } from '@phosphor-icons/react/SlidersHorizontal';
import { X } from '@phosphor-icons/react/X';
import {
  CATEGORY_ZH,
  COUNTRY_META,
  SEGMENT_BADGE,
  SIGNAL_ZH,
  type OpportunityListItem,
} from '../../api';

export type QueueSort = 'score' | 'updated' | 'rank';

interface QueueSidebarProps {
  items: OpportunityListItem[];
  counts: Record<string, number>;
  countryCounts: Record<string, number>;
  loadingList: boolean;
  selectedOppId: string | null;
  statusFilter: string;
  segmentFilter: string;
  categoryFilter: string;
  signalFilter: string;
  countryFilter: string;
  emailFilter: '' | 'true' | 'dm_verified';
  sortBy: QueueSort;
  searchQ: string;
  showFilters: boolean;
  exportingFmt: 'xlsx' | 'csv' | '';
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSelectOpp: (id: string) => void;
  onPrefetchOpp: (id: string) => void;
  onStatusFilter: (v: string) => void;
  onPreviewStatus: (v: string) => void;
  onSegmentFilter: (v: string) => void;
  onCategoryFilter: (v: string) => void;
  onSignalFilter: (v: string) => void;
  onCountryFilter: (v: string) => void;
  onEmailFilter: (v: '' | 'true' | 'dm_verified') => void;
  onSortBy: (v: QueueSort) => void;
  onSearchQ: (v: string) => void;
  onToggleFilters: () => void;
  onClearAllFilters: () => void;
  onExport: (fmt: 'xlsx' | 'csv') => void;
  onJumpSources: () => void;
}

const isDeliverableStatus = (status?: string | null) =>
  Boolean(status && ['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(status));

function queueStatus(item: OpportunityListItem): { label: string; tone: string } {
  if (['APPROVED_SENT', 'CONTACTED', 'SENT'].includes(item.status)) return { label: '已触达', tone: 'muted' };
  if (item.status === 'FOLLOW_UP_DUE') return { label: '待跟进', tone: 'ochre' };
  if (isDeliverableStatus(item.best_contact_status) && item.status === 'READY_FOR_BATTLE') return { label: '可发信', tone: 'pine' };
  if (item.status === 'READY_FOR_BATTLE' || item.status === 'HIGH_FIT_NEEDS_CONTACT') return { label: '待补联系人', tone: 'ochre' };
  return { label: '观察中', tone: 'muted' };
}

const QueueRow = memo(function QueueRow({
  item,
  active,
  onSelect,
  onPrefetch,
}: {
  item: OpportunityListItem;
  active: boolean;
  onSelect: (id: string) => void;
  onPrefetch: (id: string) => void;
}) {
  const st = queueStatus(item);
  const cCode = (item.ranked_country || item.hq_country || 'US').toUpperCase();

  return (
    <button
      type="button"
      onClick={() => onSelect(item.id)}
      onMouseEnter={() => onPrefetch(item.id)}
      onFocus={() => onPrefetch(item.id)}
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
});

export const QueueSidebar = memo(function QueueSidebar(props: QueueSidebarProps) {
  const {
    items,
    counts,
    countryCounts,
    loadingList,
    selectedOppId,
    statusFilter,
    segmentFilter,
    categoryFilter,
    signalFilter,
    countryFilter,
    emailFilter,
    sortBy,
    searchQ,
    showFilters,
    exportingFmt,
    searchInputRef,
    onSelectOpp,
    onPrefetchOpp,
    onStatusFilter,
    onPreviewStatus,
    onSegmentFilter,
    onCategoryFilter,
    onSignalFilter,
    onCountryFilter,
    onEmailFilter,
    onSortBy,
    onSearchQ,
    onToggleFilters,
    onClearAllFilters,
    onExport,
    onJumpSources,
  } = props;

  const activeChips: Array<{ key: string; label: string; clear: () => void }> = [];
  if (countryFilter !== 'ALL') {
    const cm = COUNTRY_META[countryFilter];
    activeChips.push({
      key: 'country',
      label: `国家: ${cm ? cm.nameZh : countryFilter}`,
      clear: () => onCountryFilter('ALL'),
    });
  }
  if (segmentFilter !== 'ALL') {
    activeChips.push({
      key: 'segment',
      label: SEGMENT_BADGE[segmentFilter]?.label || segmentFilter,
      clear: () => onSegmentFilter('ALL'),
    });
  }
  if (categoryFilter !== 'ALL') {
    activeChips.push({
      key: 'category',
      label: CATEGORY_ZH[categoryFilter] || categoryFilter,
      clear: () => onCategoryFilter('ALL'),
    });
  }
  if (signalFilter !== 'ALL') {
    activeChips.push({
      key: 'signal',
      label: signalFilter === 'ANY_REVIEW_PAIN' ? '质量差评痛点' : SIGNAL_ZH[signalFilter] || signalFilter,
      clear: () => onSignalFilter('ALL'),
    });
  }
  if (emailFilter) {
    activeChips.push({
      key: 'email',
      label: emailFilter === 'dm_verified' ? '在职决策人可达邮箱' : '任意有效邮箱',
      clear: () => onEmailFilter(''),
    });
  }

  const activeIdx = selectedOppId ? items.findIndex((x) => x.id === selectedOppId) : -1;
  const listRef = useRef<HTMLDivElement>(null);
  // Defer off-screen rows only on first load. Keep the full list mounted when filtering.
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (items.length > 0) setExpanded(true);
  }, [items.length]);
  const visibleItems = expanded ? items : items.slice(0, Math.max(14, activeIdx + 1));
  useEffect(() => {
    listRef.current?.querySelector('.queue-row.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selectedOppId, activeIdx]);
  const totalNonDisq = Object.entries(counts)
    .filter(([k]) => k !== 'DISQUALIFIED')
    .reduce((sum, [, v]) => sum + v, 0);

  return (
    <aside className="queue-panel" aria-label="商机队列">
      <div className="queue-head">
        <div className="q-title-row">
          <div className="q-title-left">
            <h1>商机队列</h1>
            <span className="q-count" title="当前选中位置 / 队列总数">
              {activeIdx >= 0
                ? `${String(activeIdx + 1).padStart(2, '0')} / ${String(items.length).padStart(2, '0')}`
                : `${String(items.length).padStart(2, '0')} 条`}
            </span>
          </div>
          <select
            value={sortBy}
            onChange={(e) => onSortBy(e.target.value as QueueSort)}
            className="q-sort-select"
            aria-label="队列排序方式"
          >
            <option value="score">按评分</option>
            <option value="updated">按更新</option>
            <option value="rank">按榜单</option>
          </select>
        </div>

        <div className="q-tabs" role="tablist" aria-label="商机状态筛选">
          {[
            { id: 'ACTIVE_BATTLE', label: '重点', n: (counts.READY_FOR_BATTLE || 0) + (counts.HIGH_FIT_NEEDS_CONTACT || 0) },
            { id: 'READY_FOR_BATTLE', label: '可直发', n: counts.READY_FOR_BATTLE || 0 },
            { id: 'HIGH_FIT_NEEDS_CONTACT', label: '待补联', n: counts.HIGH_FIT_NEEDS_CONTACT || 0 },
            { id: 'WATCHLIST', label: '观察', n: counts.WATCHLIST || 0 },
            { id: 'ALL', label: '全部', n: totalNonDisq },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={statusFilter === tab.id}
              onMouseEnter={() => onPreviewStatus(tab.id)}
              onFocus={() => onPreviewStatus(tab.id)}
              onClick={() => onStatusFilter(tab.id)}
              className={`qtab${statusFilter === tab.id ? ' active' : ''}`}
            >
              {tab.label}<span className="n">{tab.n}</span>
            </button>
          ))}
        </div>

        <div className="queue-tools">
          <div className="q-search">
            <MagnifyingGlass size={14} weight="regular" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQ}
              onChange={(e) => onSearchQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  if (searchQ) onSearchQ('');
                  else (e.target as HTMLInputElement).blur();
                }
              }}
              placeholder="筛选品牌、域名或切入点 ( / )"
              aria-label="筛选商机"
            />
            {searchQ && (
              <button
                type="button"
                className="q-search-clear"
                onClick={() => onSearchQ('')}
                aria-label="清空搜索"
              >
                <X size={12} />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onToggleFilters}
            className={`ghost-btn filter-btn${activeChips.length > 0 ? ' has-active' : ''}`}
            aria-expanded={showFilters}
          >
            <SlidersHorizontal size={13} /> 筛选{activeChips.length > 0 ? ` (${activeChips.length})` : ''}
          </button>
        </div>

        {activeChips.length > 0 && !showFilters && (
          <div className="active-filters-bar">
            {activeChips.map((chip) => (
              <button key={chip.key} type="button" onClick={chip.clear} className="filter-chip" title="点击移除筛选">
                <span>{chip.label}</span>
                <X size={10} />
              </button>
            ))}
            <button type="button" onClick={onClearAllFilters} className="btn-ghost btn-xs" style={{ height: 22, fontSize: 10.5 }}>
              清除全部
            </button>
          </div>
        )}

        {showFilters && (
          <div className="queue-filters">
            <div className="filter-grid">
              <select value={countryFilter} onChange={(e) => onCountryFilter(e.target.value)} aria-label="按国家筛选">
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
              <select value={segmentFilter} onChange={(e) => onSegmentFilter(e.target.value)} aria-label="按画像筛选">
                <option value="ALL">全部画像</option>
                <option value="A1_NATIVE">A1 原生在售</option>
                <option value="A2_ADJACENT">A2 跨界扩品</option>
                <option value="B_DISTRIBUTOR">B 进口分销</option>
              </select>
              <select value={categoryFilter} onChange={(e) => onCategoryFilter(e.target.value)} aria-label="按品类筛选">
                <option value="ALL">全部品类</option>
                <option value="LAUNDRY_PODS">洗衣凝珠</option>
                <option value="DISHWASHER_TABLETS">洗碗凝珠/块</option>
                <option value="SCENT_BOOSTERS">留香珠</option>
                <option value="LAUNDRY_SHEETS">洗衣片</option>
              </select>
              <select value={signalFilter} onChange={(e) => onSignalFilter(e.target.value)} aria-label="按信号筛选">
                <option value="ALL">全部商机信号</option>
                <option value="LOCAL_MARKET_TOP_50">凝珠样本综合排名前 50</option>
                <option value="SOURCING_REQUEST">官网寻源或询价</option>
                <option value="ANY_REVIEW_PAIN">任意质量差评痛点</option>
                <option value="COMPLIANCE_RECALL_WINDOW">CPSC 召回/童锁合规</option>
                <option value="HIRING_SUPPLY_CHAIN">在招供应链/包装岗</option>
                <option value="AD_SCALING_MOMENTUM">Meta 广告库记录</option>
                <option value="AMAZON_NEW_RELEASE_SURGE">Amazon 新品榜飙升</option>
                <option value="TRADE_SHOW_BUYER">PLMA/ISSA 展会买方</option>
                <option value="STOCKOUT_DELAY">独立站主力 SKU 缺货</option>
                <option value="TRADING_CO_IMPORTER">提单发货方疑似贸易商</option>
                <option value="TRADEMARK_FILING">USPTO 003 新商标</option>
                <option value="FUNDING_EXPANSION">融资/新品扩张动态</option>
                <option value="CATEGORY_GAP">洗衣片扩凝珠缺口</option>
                <option value="ADJACENT_EXPANSION">跨界香氛/家居扩品</option>
              </select>
              <select
                value={emailFilter}
                onChange={(e) => onEmailFilter(e.target.value as '' | 'true' | 'dm_verified')}
                aria-label="按联系人筛选"
              >
                <option value="">全部联系人</option>
                <option value="dm_verified">仅看在职决策人可达邮箱</option>
                <option value="true">任意有效邮箱</option>
              </select>
              {activeChips.length > 0 && (
                <button type="button" onClick={onClearAllFilters} className="btn-outline btn-xs" style={{ height: 30 }}>
                  重置全部筛选
                </button>
              )}
            </div>
            <div className="filter-foot">
              <span>导出当前筛选结果</span>
              <div style={{ display: 'flex', gap: 5 }}>
                <button
                  type="button"
                  disabled={Boolean(exportingFmt)}
                  onClick={() => onExport('xlsx')}
                  title="按当前筛选条件导出 3 表合集 Excel（客户总表 / 决策人与寄样地址 / 证据原文）"
                  className="btn-outline btn-xs"
                >
                  <DownloadSimple size={11} /> {exportingFmt === 'xlsx' ? '导出中…' : 'Excel'}
                </button>
                <button
                  type="button"
                  disabled={Boolean(exportingFmt)}
                  onClick={() => onExport('csv')}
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

      <div ref={listRef} className={`queue-list${loadingList && items.length > 0 ? ' is-refreshing' : ''}`}>
        {loadingList && items.length === 0 ? (
          <div aria-busy="true" aria-label="正在装载商机">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="sk-queue-row">
                <div className="sk-row-flex">
                  <div className="sk" style={{ width: `${52 + (i % 3) * 11}%`, height: 17 }} />
                  <div className="sk" style={{ width: 28, height: 22 }} />
                </div>
                <div className="sk" style={{ width: '92%', height: 12 }} />
                <div className="sk" style={{ width: '64%', height: 12 }} />
                <div className="sk-row-flex" style={{ marginTop: 2 }}>
                  <div className="sk" style={{ width: 84, height: 18, borderRadius: 4 }} />
                  <div className="sk" style={{ width: 52, height: 14 }} />
                </div>
              </div>
            ))}
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <h3>当前筛选下没有商机</h3>
            <p>可在顶部直接输入品牌域名 60 秒深挖，或清除筛选 / 前往数据源同步。</p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 12, flexWrap: 'wrap' }}>
              {(activeChips.length > 0 || searchQ) && (
                <button
                  type="button"
                  onClick={() => {
                    onClearAllFilters();
                    onSearchQ('');
                  }}
                  className="btn-outline btn-sm"
                >
                  清除筛选
                </button>
              )}
              <button type="button" onClick={onJumpSources} className="btn-ink btn-sm">
                前往数据源
              </button>
            </div>
          </div>
        ) : (
          visibleItems.map((item) => (
            <QueueRow
              key={item.id}
              item={item}
              active={item.id === selectedOppId}
              onSelect={onSelectOpp}
              onPrefetch={onPrefetchOpp}
            />
          ))
        )}
      </div>
    </aside>
  );
});
