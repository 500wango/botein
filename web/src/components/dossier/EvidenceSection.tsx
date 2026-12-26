import { memo } from 'react';
import { ArrowSquareOut } from '@phosphor-icons/react/ArrowSquareOut';
import { CATEGORY_ZH, SIGNAL_ZH, type BattlecardDetail } from '../../api';

interface EvidenceSectionProps {
  signals: BattlecardDetail['signals'];
  skus: BattlecardDetail['skus'];
  shipments: BattlecardDetail['shipments'];
}

export const EvidenceSection = memo(function EvidenceSection({
  signals,
  skus,
  shipments,
}: EvidenceSectionProps) {
  return (
    <div className="evidence-col">
      <div className="sec-head">
        <h2 className="sec-title">证据链</h2>
        <span className="sec-meta">{signals.length} 条信号</span>
      </div>

      {signals.length === 0 ? (
        <p className="supply-muted">暂无结构化信号。可点击右上角「重挖刷新」重新抓取，或前往数据源同步新数据。</p>
      ) : (
        signals.map((sig, idx) => {
          const isFact = sig.trust_tier === 'STRUCTURED_FACT';
          return (
            <article key={sig.id} id={`sig-${sig.id}`} className="sig">
              <div className="sig-top">
                <span className="exhibit">{idx + 1}</span>
                <span className="sig-type" style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink-2)' }}>
                  {SIGNAL_ZH[sig.signal_type] || sig.signal_type}
                </span>
                <span className={`trust ${isFact ? 'fact' : 'agg'}`}>
                  <i className="dot" />
                  {isFact ? '结构化事实' : sig.trust_tier === 'INFERRED_HYPOTHESIS' ? '待核实线索' : `聚合信号 · 抽样 ${sig.sample_size} 条`}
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
          <h2 className="sec-title">货架与产品名录</h2>
          <span className="sec-meta">{skus.length} 个 SKU · 结构化抓取</span>
        </div>
        {skus.length === 0 ? (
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
                {skus.map((sku) => (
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
                      {sku.channel === 'EPA_REGISTRY' ? '名录在册' : <span className={`stock ${sku.in_stock ? 'in' : 'out'}`}>
                        <i className="dot" />
                        {sku.in_stock ? '有货' : '缺货'}
                      </span>}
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
            {shipments.length > 0 ? `${shipments.length} 票海运记录` : '暂无提单'}
          </span>
        </div>
        {shipments.length === 0 ? (
          <p className="supply-muted">
            尚无可核对的进口提单，是否自有工厂或委托生产仍需核实。
          </p>
        ) : (
          <div className="ship-list">
            {shipments.slice(0, 8).map((sh) => (
              <div key={sh.id} className="ship-row">
                <div className="ship-top">
                  <span>{sh.shipper_raw || '发货方未知'}</span>
                  <span className={`tag ${sh.shipper_type === 'TRADING_CO' ? 'tag-ochre' : ''}`}>
                    {sh.shipper_type === 'TRADING_CO' ? '疑似贸易商' : sh.shipper_type === 'FACTORY' ? '疑似工厂' : '其他发货方'}
                  </span>
                </div>
                <div className="ship-meta">
                  <span>HS {sh.hs_code || '未知'} · {sh.teu_count == null ? '柜量未知' : `${Number(sh.teu_count)} TEU`}</span>
                  <span>{sh.arrival_date || '到港日期未知'}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
});
