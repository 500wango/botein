import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowsClockwise } from '@phosphor-icons/react/ArrowsClockwise';
import { ChartBar } from '@phosphor-icons/react/ChartBar';
import { MagnifyingGlass } from '@phosphor-icons/react/MagnifyingGlass';
import { Prohibit } from '@phosphor-icons/react/Prohibit';
import { TrendUp } from '@phosphor-icons/react/TrendUp';
import { api, type OpportunityListItem, type SourceConnectorView } from '../api';
import { fetchCached, getCached, invalidateCache } from '../lib/cache';

interface PipelineAnalyticsProps {
  onToast: (msg: string, isErr?: boolean) => void;
  onOpenBattlecard: (oppId: string) => void;
}

interface AnalyticsCacheData {
  funnel: Record<string, number>;
  sourceAttribution: SourceConnectorView[];
  suppressions: Array<{ id: string; email_or_domain: string; reason: string; source: string; created_at: string }>;
  activePipeline: OpportunityListItem[];
}

const STATUS_ZH: Record<string, string> = {
  FOLLOW_UP_DUE: '待二次跟进 (Step 2)',
  REPLIED: '已回复',
  MEETING: '已约会议',
  SAMPLE: '寄样中',
  QUOTATION: '已报价',
  WON: '已成交',
  LOST: '已输单',
};

const STAGES: Array<{ id: string; label: string }> = [
  { id: 'REPLIED', label: '已回复' },
  { id: 'MEETING', label: '已约会议' },
  { id: 'SAMPLE', label: '寄样' },
  { id: 'QUOTATION', label: '报价' },
  { id: 'WON', label: '成交' },
  { id: 'LOST', label: '输单' },
];

export function PipelineAnalytics({ onToast, onOpenBattlecard }: PipelineAnalyticsProps) {
  const cached = getCached<AnalyticsCacheData>('pipeline-analytics');
  const [loading, setLoading] = useState(!cached);
  const [refreshing, setRefreshing] = useState(false);
  const [funnel, setFunnel] = useState<Record<string, number>>(cached?.funnel || {});
  const [attribution, setAttribution] = useState<SourceConnectorView[]>(cached?.sourceAttribution || []);
  const [suppressions, setSuppressions] = useState<AnalyticsCacheData['suppressions']>(cached?.suppressions || []);
  const [activePipeline, setActivePipeline] = useState<OpportunityListItem[]>(cached?.activePipeline || []);
  const [pipelineSearch, setPipelineSearch] = useState('');

  const load = useCallback(
    async (force = false) => {
      if (force) setRefreshing(true);
      try {
        const data = await fetchCached<AnalyticsCacheData>(
          'pipeline-analytics',
          async () => {
            const [ana, opps] = await Promise.all([
              api<{
                funnel: Record<string, number>;
                sourceAttribution: SourceConnectorView[];
                suppressions: AnalyticsCacheData['suppressions'];
              }>(`/analytics${force ? '?refresh=true' : ''}`),
              api<{ items: OpportunityListItem[] }>('/opportunities?status=FOLLOWUP'),
            ]);
            return {
              funnel: ana.funnel,
              sourceAttribution: ana.sourceAttribution,
              suppressions: ana.suppressions,
              activePipeline: opps.items,
            };
          },
          { force, staleTimeMs: 20_000 },
        );
        setFunnel(data.funnel);
        setAttribution(data.sourceAttribution);
        setSuppressions(data.suppressions);
        setActivePipeline(data.activePipeline);
      } catch (err) {
        onToast(err instanceof Error ? err.message : '加载转化看板失败', true);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onToast],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  async function handleAdvanceStage(oppId: string, status: string, sentiment?: string) {
    try {
      await api(`/opportunities/${oppId}/stage`, {
        method: 'POST',
        body: JSON.stringify({ status, reply_sentiment: sentiment }),
      });
      invalidateCache();
      await load(true);
      onToast(sentiment ? '已更新回复分类' : `商机阶段已更新为${STATUS_ZH[status] || status}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新阶段失败', true);
    }
  }

  const filteredPipeline = useMemo(() => {
    const q = pipelineSearch.trim().toLowerCase();
    if (!q) return activePipeline;
    return activePipeline.filter(
      (item) =>
        item.brand_name.toLowerCase().includes(q) ||
        (item.normalized_domain || '').toLowerCase().includes(q) ||
        (item.primary_source_attribution || '').toLowerCase().includes(q),
    );
  }, [activePipeline, pipelineSearch]);

  const ready = funnel.ready_for_battle || 0;
  const contacted = funnel.contacted || 0;
  const replied = funnel.replied || 0;
  const sampled = funnel.sampled || 0;
  const won = funnel.won || 0;
  const pctOf = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0);
  const barWidth = (num: number, base: number) => `${Math.max(4, Math.min(100, base > 0 ? Math.round((num / base) * 100) : 4))}%`;

  if (loading) {
    return (
      <div className="page-view">
        <div className="page-inner" aria-busy="true" aria-label="正在加载转化与归因数据">
          <div className="page-head">
            <div>
              <h1>转化与归因</h1>
              <div className="page-sub">从数据源、门禁到回复与成交，每一步都留在台账里</div>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 16, padding: '20px 0' }}>
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="sk" style={{ height: 64, borderRadius: 8 }} />
            ))}
          </div>
          <div className="sk" style={{ height: 118, borderRadius: 9, marginTop: 12 }} />
          <div className="sk" style={{ height: 240, borderRadius: 9, marginTop: 24 }} />
        </div>
      </div>
    );
  }

  return (
    <div className="page-view">
      <div className="page-inner">
        <div className="page-head">
          <div>
            <h1>转化与归因</h1>
            <div className="page-sub">从数据源、门禁到回复与成交，每一步都留在台账里</div>
          </div>
          <div className="page-actions">
            <button
              type="button"
              disabled={refreshing}
              onClick={() => {
                invalidateCache('pipeline-analytics');
                void load(true);
              }}
              className="btn-outline btn-sm"
            >
              <ArrowsClockwise size={13} className={refreshing ? 'spinning' : ''} /> 刷新数据
            </button>
          </div>
        </div>

        <section className="kpi-line" aria-label="关键指标">
          <div className="kpi">
            <span>可发信高分商机</span>
            <b>{ready}</b>
          </div>
          <div className="kpi">
            <span>已触达</span>
            <b>{contacted}{ready > 0 && <small>{pctOf(contacted, ready)}%</small>}</b>
          </div>
          <div className="kpi">
            <span>收到回复</span>
            <b>{replied}{contacted > 0 && <small>{pctOf(replied, contacted)}%</small>}</b>
          </div>
          <div className="kpi">
            <span>打样 / 报价</span>
            <b>{sampled}{replied > 0 && <small>{pctOf(sampled, replied)}%</small>}</b>
          </div>
          <div className="kpi">
            <span>已成交</span>
            <b>{won}{sampled > 0 && <small>{pctOf(won, sampled)}%</small>}</b>
          </div>
        </section>
        <div className="kpi-foot">
          <span>门禁已拦截跨国巨头 <b>{funnel.excluded_giants || 0}</b></span>
          <span>已拦截自建工厂 <b>{funnel.self_manufacturers || 0}</b></span>
          <span>高潜待补联系人 <b>{funnel.needs_contact || 0}</b></span>
        </div>

        <section className="pipe-section">
          <div className="sec-head">
            <h2 className="sec-title">转化漏斗</h2>
            <span className="sec-meta">可发信 → 成交</span>
          </div>
          <div className="funnel-wrap">
            <div className="funnel">
              <div className="fstep">
                <div className="fstep-label">可发信高分商机</div>
                <div className="fstep-num">{ready}</div>
                <div className="fstep-conv">起点 · 100%</div>
                <div className="fstep-bar"><i style={{ width: '100%' }} /></div>
              </div>
              <div className="fstep">
                <div className="fstep-label">已触达</div>
                <div className="fstep-num">{contacted}</div>
                <div className="fstep-conv">{pctOf(contacted, ready)}%</div>
                <div className="fstep-bar"><i style={{ width: barWidth(contacted, ready) }} /></div>
              </div>
              <div className="fstep hot">
                <div className="fstep-label">收到回复</div>
                <div className="fstep-num">{replied}</div>
                <div className="fstep-conv">{pctOf(replied, contacted)}%</div>
                <div className="fstep-bar"><i style={{ width: barWidth(replied, ready) }} /></div>
              </div>
              <div className="fstep good">
                <div className="fstep-label">打样 / 报价</div>
                <div className="fstep-num">{sampled}</div>
                <div className="fstep-conv">{pctOf(sampled, replied)}%</div>
                <div className="fstep-bar"><i style={{ width: barWidth(sampled, ready) }} /></div>
              </div>
              <div className="fstep good">
                <div className="fstep-label">已成交</div>
                <div className="fstep-num">{won}</div>
                <div className="fstep-conv">{pctOf(won, sampled)}%</div>
                <div className="fstep-bar"><i style={{ width: barWidth(won, ready) }} /></div>
              </div>
            </div>
          </div>
        </section>

        <section className="pipe-section">
          <div className="sec-head">
            <h2 className="sec-title">已触达与跟进中商机</h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {activePipeline.length > 3 && (
                <div className="markets-search">
                  <MagnifyingGlass size={12} />
                  <input
                    type="search"
                    value={pipelineSearch}
                    onChange={(e) => setPipelineSearch(e.target.value)}
                    placeholder="筛品牌或域名"
                    aria-label="筛选跟进中商机"
                  />
                </div>
              )}
              <span className="sec-meta">{filteredPipeline.length} 条</span>
            </div>
          </div>
          {activePipeline.length === 0 ? (
            <p className="supply-muted">暂无已外发的跟进记录。在「档案」页点击「批准并发送」后，商机会自动进入此处追踪回复与打样。</p>
          ) : (
            <div className="pipeline-table-wrap">
              <div className="table-scroll">
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th>品牌</th>
                      <th>质量分</th>
                      <th>首发来源</th>
                      <th>当前阶段</th>
                      <th>推进结果</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredPipeline.map((item) => (
                      <tr key={item.id}>
                        <td>
                          <button
                            type="button"
                            onClick={() => onOpenBattlecard(item.id)}
                            className="link-pine"
                            style={{ background: 'none', border: 0, borderBottom: '1px solid rgba(19,82,58,.3)', padding: 0, fontWeight: 600, fontSize: 12.5 }}
                          >
                            {item.brand_name}
                          </button>
                          <div className="sku-sub">{item.normalized_domain}</div>
                        </td>
                        <td className="mono" style={{ fontWeight: 600 }}>{item.total_score}</td>
                        <td style={{ color: 'var(--muted)' }}>{item.primary_source_attribution}</td>
                        <td>
                          <span className={`tag ${item.status === 'FOLLOW_UP_DUE' ? 'tag-ochre' : 'tag-pine'}`}>
                            {STATUS_ZH[item.status] || item.status}
                          </span>
                        </td>
                        <td>
                          <div className="stage-btns">
                            {STAGES.map((st) => (
                              <button
                                key={st.id}
                                type="button"
                                onClick={() => handleAdvanceStage(item.id, st.id)}
                                className={`stage-btn${item.status === st.id ? ' active' : ''}`}
                              >
                                {st.label}
                              </button>
                            ))}
                            {item.status === 'REPLIED' && (
                              <select
                                className="stage-btn"
                                aria-label={`${item.brand_name} 的回复分类`}
                                value=""
                                onChange={(e) => handleAdvanceStage(item.id, 'REPLIED', e.target.value)}
                              >
                                <option value="" disabled>调整回复分类</option>
                                <option value="POSITIVE">正向</option>
                                <option value="NEUTRAL">中性</option>
                                <option value="NEGATIVE">负向</option>
                              </select>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>

        <div className="pipe-grid">
          <section className="pipe-col">
            <div className="sec-head">
              <h2 className="sec-title">数据源 ROI · 按首发来源归因</h2>
              <span className="sec-meta" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <TrendUp size={12} /> 按合格商机排序
              </span>
            </div>
            {attribution.length === 0 ? (
              <p className="supply-muted">暂无数据源归因数据。</p>
            ) : (
              <div className="table-scroll">
                <table className="ledger-table attr-table">
                  <thead>
                    <tr>
                      <th>数据源</th>
                      <th>首发品牌</th>
                      <th title="参与补充信息但非首发的品牌，不重复计入触达及回复">辅助品牌</th>
                      <th>高分合格</th>
                      <th>已触达</th>
                      <th>正向回复</th>
                      <th>硬退信</th>
                      <th>每回复成本</th>
                    </tr>
                  </thead>
                  <tbody>
                    {attribution.map((s, idx) => (
                      <tr key={s.connector_type}>
                        <td>
                          <div className="sku-title">{s.display_name}</div>
                          <div className="sku-sub">{s.cost_tier === 'FREE' ? '免费底座' : s.cost_tier === 'HYBRID' ? '混合来源' : '按量计费'}</div>
                        </td>
                        <td className="num">{s.stats.discovered_brands || 0}</td>
                        <td className="num">{s.stats.assisted_brands || 0}</td>
                        <td className={`num${idx === 0 && (s.stats.qualified_opps || 0) > 0 ? ' best' : ''}`}>
                          {s.stats.qualified_opps || 0}
                        </td>
                        <td className="num">{s.stats.emails_sent || 0}</td>
                        <td className={`num${(s.stats.positive_replies || 0) > 0 ? ' best' : ''}`}>
                          {s.stats.positive_replies || 0}
                        </td>
                        <td className={`num${(s.stats.bounces || 0) > 0 ? ' warn' : ''}`}>
                          {s.stats.bounces || 0}
                        </td>
                        <td className="num">
                          {(s.stats.positive_replies || 0) > 0
                            ? `$${((s.stats.spent_usd || 0) / s.stats.positive_replies).toFixed(2)}`
                            : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="sec-head" style={{ marginTop: 4 }}>
              <h2 className="sec-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <ChartBar size={14} style={{ color: 'var(--pine-text)' }} /> 说明
              </h2>
            </div>
            <p className="supply-muted" style={{ margin: 0 }}>
              每回复成本 = 该数据源本月付费消耗 ÷ 正向回复数。免费底座为 $0，先跑免费源，再由 AIsa 或独立 Key 补全联系人。
            </p>
          </section>

          <aside className="pipe-col">
            <section>
              <div className="sec-head">
                <h2 className="sec-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Prohibit size={14} style={{ color: 'var(--vermilion-text)' }} /> 组织级禁联黑名单
                </h2>
                <span className="sec-meta">{suppressions.length} 条</span>
              </div>
              {suppressions.length === 0 ? (
                <p className="supply-muted">暂无硬退信或退订屏蔽记录。</p>
              ) : (
                <ul className="block-list">
                  {suppressions.map((sp) => (
                    <li key={sp.id}>
                      <div className="email">{sp.email_or_domain}</div>
                      <div className="reason">
                        <span>{sp.reason} · {sp.source}</span>
                        <em>{new Date(sp.created_at).toLocaleDateString('zh-CN')}</em>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}
export default PipelineAnalytics;
