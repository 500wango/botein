import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Anchor } from '@phosphor-icons/react/Anchor';
import { ArrowsClockwise } from '@phosphor-icons/react/ArrowsClockwise';
import { CloudArrowUp } from '@phosphor-icons/react/CloudArrowUp';
import { GlobeHemisphereWest } from '@phosphor-icons/react/GlobeHemisphereWest';
import { Key } from '@phosphor-icons/react/Key';
import { ListBullets } from '@phosphor-icons/react/ListBullets';
import { MagnifyingGlass } from '@phosphor-icons/react/MagnifyingGlass';
import { Pulse } from '@phosphor-icons/react/Pulse';
import { Sparkle } from '@phosphor-icons/react/Sparkle';
import { Target } from '@phosphor-icons/react/Target';
import { UsersThree } from '@phosphor-icons/react/UsersThree';
import { api, type AisaWalletStatus, type MarketConfigView, type SourceConnectorView, type SyncRunView } from '../api';
import { fetchCached, getCached, invalidateCache } from '../lib/cache';

interface SourceHubProps {
  onToast: (msg: string, isErr?: boolean) => void;
  onDataUpdated: () => void;
}

type HubSection = 'contacts' | 'brands' | 'markets' | 'logs';

interface ConnectorMeta {
  title: string;
  desc: string;
  priceTag?: string;
  keyHint?: string;
  group:
    | 'PLAN_B_CORE'
    | 'CONTACT_FREE'
    | 'CONTACT_EXTRA'
    | 'BRAND_SHELF'
    | 'BRAND_SIGNAL'
    | 'BRAND_COMPLIANCE';
}

const CONNECTOR_META: Record<string, ConnectorMeta> = {
  // 1. 找决策人 & 验邮箱 —— 官方独立 Key 兜底（当 AIsa 余额不足或未配置时自动切过去）
  FULLENRICH_WATERFALL: {
    title: 'FullEnrich（官方兜底 Key）',
    desc: 'AIsa 优先走 task_people.find_work_email ($0.024/成功)；若已有 FullEnrich 独立 Key 可作兜底',
    priceTag: 'AIsa 优先 · 官方兜底',
    keyHint: '可选：填入 FullEnrich 官方 API Key 作兜底',
    group: 'PLAN_B_CORE',
  },
  ICYPEAS_EMAIL_FINDER: {
    title: 'Icypeas（官方兜底 Key）',
    desc: '按高管姓名 + 域名找邮箱（$19/月，点数永不过期）；仅在 AIsa 未命中或余额不足时兜底',
    priceTag: '官方兜底 · 未找到 $0',
    keyHint: '可选：填入 Icypeas 官方 API Key 作兜底',
    group: 'PLAN_B_CORE',
  },
  BOUNCEBAN_CATCHALL_VERIFIER: {
    title: 'BounceBan（官方兜底 Key）',
    desc: 'AIsa 优先走 task_people.verify_email ($0.006/成功)；若需极限破解 Catch-All 可配官方 BounceBan 兜底',
    priceTag: 'AIsa 优先 · 官方兜底',
    keyHint: '可选：填入 BounceBan 官方 API Key 作兜底',
    group: 'PLAN_B_CORE',
  },

  // 2. 找决策人 —— 免费底座
  SEC_EDGAR_FORM_D: {
    title: '美国 SEC Form D 备案库',
    desc: '仅针对美国品牌：官方提取创始人/高管名录、真实总部寄样地址与融资金额',
    priceTag: '免费官方源',
    group: 'CONTACT_FREE',
  },

  // 3. 找决策人 —— 其他可选付费源
  APOLLO_PEOPLE_WATERFALL: {
    title: 'Apollo.io 找人与公司规模',
    desc: '按域名精准查在职高管姓名/职位与公司人数（辅助排除微商与巨头）',
    priceTag: '$49/月起',
    keyHint: '填入 Apollo API Key',
    group: 'CONTACT_EXTRA',
  },
  PROSPEO_EMAIL_FINDER: {
    title: 'Prospeo 找邮箱',
    desc: 'LinkedIn / 姓名高管邮箱瀑布流备选池，准确率高',
    priceTag: '$49/月起',
    keyHint: '填入 Prospeo API Key',
    group: 'CONTACT_EXTRA',
  },
  HUNTER_DOMAIN_FINDER: {
    title: 'Hunter.io 域名邮箱库',
    desc: '按公司域名检索公开员工邮箱与命名规律',
    priceTag: '$34/月起',
    keyHint: '填入 Hunter.io API Key',
    group: 'CONTACT_EXTRA',
  },
  MILLIONVERIFIER_VALIDATOR: {
    title: 'MillionVerifier 常规邮箱核验',
    desc: '大批量常规 SMTP 邮箱清洗（遇到 Catch-All 会标黄，推荐优先配 BounceBan）',
    priceTag: '$39 买断 1 万次',
    keyHint: '填入 MillionVerifier API Key',
    group: 'CONTACT_EXTRA',
  },

  // 4. 找海外品牌 —— 电商与货架渠道
  SHOPIFY_STOREFRONT_PROBE: {
    title: 'Shopify / 独立站货架探针',
    desc: '直采独立站 SKU、单粒均价、正装断货信号与站内评论痛点',
    priceTag: '免费底座',
    group: 'BRAND_SHELF',
  },
  DATAFORSEO_AMAZON: {
    title: 'Amazon 榜单与 90 天差评 (AIsa)',
    desc: '提取 Amazon 销量档位与近期 1–3 星差评聚类（冷水不溶、爆珠漏液、结块、童锁）',
    priceTag: '按需计费 (AIsa 网关)',
    keyHint: '填入 AIsa API Key',
    group: 'BRAND_SHELF',
  },
  SPECIALTY_RETAIL_DIRECTORY: {
    title: '北美精品环保与香氛渠道',
    desc: '直采 Grove、Thrive、Vitacost、iHerb 等高溢价渠道上架品牌',
    priceTag: '免费底座',
    group: 'BRAND_SHELF',
  },
  FAIRE_CROWDFUND_RADAR: {
    title: 'Faire 批发库 & Kickstarter 新品',
    desc: '发现正在起量的新锐环保日化批发品牌与众筹新品项目',
    priceTag: '免费底座',
    group: 'BRAND_SHELF',
  },
  GLOBAL_COUNTRY_POD_RANKINGS: {
    title: '全球 63 国洗衣凝珠 Top 10–50 聚榜',
    desc: '请在「全球 63 国选榜」标签页按国家精准勾选并启动采集',
    priceTag: '三路混合聚榜',
    group: 'BRAND_SHELF',
  },

  // 5. 找海外品牌 —— 领先买方意图信号
  META_AD_LIBRARY_RADAR: {
    title: 'Meta 广告库监测',
    desc: '记录近 30 天检索到的广告数量，仅找到广告主主页不计分',
    priceTag: '免费底座',
    group: 'BRAND_SIGNAL',
  },
  HIRING_INTENT_RADAR: {
    title: '供应链 / 包装岗位招聘雷达',
    desc: '锁定正在招 Sourcing / Packaging / Product Dev 的扩产找厂品牌',
    priceTag: '免费底座',
    group: 'BRAND_SIGNAL',
  },
  USPTO_TRADEMARK_MONITOR: {
    title: '美国 USPTO 003 类新商标监控',
    desc: '提前 3–6 个月捕捉正在注册家清/凝珠新商标的找厂打样窗口',
    priceTag: '免费底座',
    group: 'BRAND_SIGNAL',
  },
  CPSC_RECALL_MONITOR: {
    title: '美国 CPSC 召回与合规换厂预警',
    desc: '追踪童锁包装（16 CFR 1700）或配方合规问题触发的换厂机会',
    priceTag: '免费底座',
    group: 'BRAND_SIGNAL',
  },
  TRADE_SHOW_NEW_RELEASES: {
    title: '行业展会 (PLMA/ISSA) & Amazon 新品榜',
    desc: '捕捉自有品牌展买方与近期新品飙升品牌',
    priceTag: '免费/混合',
    group: 'BRAND_SIGNAL',
  },
  CLEANING_NEWS_FUNDING_RSS: {
    title: '日化融资与新品扩张快讯',
    desc: '追踪刚拿到融资或进驻大型商超的家清消费品牌',
    priceTag: '免费底座',
    group: 'BRAND_SIGNAL',
  },

  // 6. 官方合规 & 提单
  EPA_USDA_REGISTRY: {
    title: 'EPA Safer Choice / USDA BioPreferred',
    desc: 'EPA 产品名录用于核对在册产品；USDA 搜索结果仅作为待核实线索',
    priceTag: '免费官方源',
    group: 'BRAND_COMPLIANCE',
  },
  EWG_CLEANING_VERIFIED: {
    title: 'EWG 无毒家清认证目录',
    desc: '定位重视配方安全、高客单价的天然家清独立品牌',
    priceTag: '免费官方源',
    group: 'BRAND_COMPLIANCE',
  },
  CUSTOMS_BOL_ENGINE: {
    title: '全球海关海运提单（AIsa API 优先 + 手动上传）',
    desc: '优先调用 AIsa Global Trade API ($0.005/次) 自动抓取美国洗护进口提单；也支持手动上传 CSV/XLSX',
    priceTag: 'AIsa 优先 · 可手动导入',
    group: 'BRAND_COMPLIANCE',
  },
  GOV_CONTRACT_BUYERS: {
    title: '美国联邦招采中标商库 (USASpending)',
    desc: '含 TAA 原产地合规限制，对国内直出工厂门槛高，建议保持停用',
    priceTag: '默认停用',
    group: 'BRAND_COMPLIANCE',
  },
};

function getConnectorLabel(type: string, fallbackName?: string): string {
  return CONNECTOR_META[type]?.title || fallbackName || type;
}

function formatTriggerModeZh(mode: string): string {
  if (mode === 'MANUAL') return '手动触发';
  if (mode === 'RADAR') return '定时巡航';
  if (mode === 'DEEP_DIVE') return '即时深挖';
  if (mode === 'IMPORT') return '文件导入';
  return mode;
}

function formatRunStatusZh(status: string): { label: string; cls: string } {
  if (status === 'SUCCEEDED') return { label: '已完成', cls: 'tag tag-pine' };
  if (status === 'RUNNING') return { label: '运行中', cls: 'tag tag-ochre' };
  if (status === 'PARTIAL') return { label: '部分完成', cls: 'tag tag-ochre' };
  return { label: '失败', cls: 'tag tag-vermilion' };
}

function formatMetricsZh(metrics: Record<string, unknown> | null | undefined, errorMessage?: string): string {
  if (!metrics || typeof metrics !== 'object') return errorMessage || '—';
  const parts: string[] = [];
  if (typeof metrics.skipped === 'number' && typeof metrics.new_brands === 'number') {
    parts.push(`新增品牌 ${metrics.new_brands} 家`, `其中达标 ${metrics.new_qualified} 家`, `更新 ${metrics.updated_brands} 家`);
    parts.push(`跳过重复 ${metrics.skipped} 条`, `过滤 ${metrics.filtered} 条`);
    if (metrics.deferred) parts.push(`待处理 ${metrics.deferred} 条`);
    if (metrics.failed) parts.push(`处理失败 ${metrics.failed} 条`);
  } else {
    if (typeof metrics.discovered === 'number') parts.push(`发现 ${metrics.discovered} 家`);
    if (typeof metrics.qualified === 'number') parts.push(`合格 ${metrics.qualified} 家`);
    if (typeof metrics.excluded_giants === 'number' && metrics.excluded_giants > 0) parts.push(`拦截巨头 ${metrics.excluded_giants}`);
  }
  if (typeof metrics.targeted_brands === 'number') parts.push(`处理 ${metrics.targeted_brands} 家`);
  if (typeof metrics.contacts_enriched === 'number') parts.push(`补齐联系人 ${metrics.contacts_enriched} 家`);
  if (typeof metrics.deliverable_emails === 'number' && metrics.deliverable_emails > 0) parts.push(`有效邮箱 ${metrics.deliverable_emails}`);
  if (typeof metrics.checked === 'number') parts.push(`核验 ${metrics.checked} 条`);
  if (typeof metrics.deliverable === 'number') parts.push(`绿标 ${metrics.deliverable} 条`);
  if (typeof metrics.readyForBattle === 'number' && metrics.readyForBattle > 0) parts.push(`可建联 +${metrics.readyForBattle}`);
  if (errorMessage) parts.push(errorMessage);
  return parts.length > 0 ? parts.join(' · ') : '同步已完成';
}

interface SourceHubCacheData {
  connectors: SourceConnectorView[];
  runs: SyncRunView[];
  budget: { monthly_limit_usd: number; spent_this_month_usd: number };
  aisa_wallet?: AisaWalletStatus;
  supported_markets: string[];
  markets: MarketConfigView[];
}

export function SourceHub({ onToast, onDataUpdated }: SourceHubProps) {
  const cachedHub = getCached<SourceHubCacheData>('source-hub');
  const [activeSection, setActiveSection] = useState<HubSection>('contacts');
  const [loadingHub, setLoadingHub] = useState(!cachedHub);
  const [refreshingHub, setRefreshingHub] = useState(false);
  const [connectors, setConnectors] = useState<SourceConnectorView[]>(cachedHub?.connectors || []);
  const [runs, setRuns] = useState<SyncRunView[]>(cachedHub?.runs || []);
  const [budget, setBudget] = useState(cachedHub?.budget || { monthly_limit_usd: 150, spent_this_month_usd: 0 });
  const [aisaWallet, setAisaWallet] = useState<AisaWalletStatus>(
    cachedHub?.aisa_wallet || {
      configured: false,
      ok: false,
      mcp_ok: false,
      key_prefix: '',
      available_usd: 0,
      used_today_usd: 0,
      used_30d_usd: 0,
      low_balance: false,
    },
  );
  const [budgetInput, setBudgetInput] = useState(String(cachedHub?.budget.monthly_limit_usd ?? 150));
  const [editingBudget, setEditingBudget] = useState(false);

  const [syncingType, setSyncingType] = useState('');
  const [editingCredsFor, setEditingCredsFor] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [credForm, setCredForm] = useState<{ api_key: string; base_url: string }>({
    api_key: '',
    base_url: 'https://api.aisa.one/apis/v1/dataforseo',
  });

  const [peerFilter, setPeerFilter] = useState('');
  const [importingBol, setImportingBol] = useState(false);
  const [peerHuntName, setPeerHuntName] = useState('');
  const [peerHuntCountry, setPeerHuntCountry] = useState('US');
  const [huntingPeer, setHuntingPeer] = useState(false);
  const [peerHuntResult, setPeerHuntResult] = useState<{
    peerFactory: string;
    discoveredImporters: number;
    qualifiedBuyers: number;
    contactsEnriched: number;
    errors: string[];
    buyers: Array<{
      brandId: string;
      canonicalName: string;
      domain: string;
      status: string;
      totalScore: number;
      shipmentsCount: number;
      latestDate: string | null;
      sampleProduct: string;
      contacts: Array<{ fullName: string; jobTitle: string; email: string; deliverability: string }>;
    }>;
  } | null>(null);

  // Global 63-country Top 10-50 Local Brand Ranking Console state
  const [markets, setMarkets] = useState<MarketConfigView[]>(cachedHub?.markets || []);
  const [marketSearch, setMarketSearch] = useState('');
  const [marketFilterMode, setMarketFilterMode] = useState<'all' | 'selected' | 'active'>('all');
  const [selectedMarkets, setSelectedMarkets] = useState<string[]>(
    cachedHub?.supported_markets?.length ? cachedHub.supported_markets : ['US', 'CA', 'EG', 'DZ', 'MA', 'TR', 'ID', 'PH', 'MY', 'SG', 'KR'],
  );
  const [workspaceMarkets, setWorkspaceMarkets] = useState<string[]>(cachedHub?.supported_markets || ['US', 'CA']);
  const initializedMarketsRef = useRef(Boolean(cachedHub?.supported_markets?.length));
  const [rankMin, setRankMin] = useState(10);
  const [rankMax, setRankMax] = useState(50);
  const [strictRawBand, setStrictRawBand] = useState(false);
  const [savingMarkets, setSavingMarkets] = useState(false);

  const walletRevision = useRef(0);
  const load = useCallback(async (force = false, refreshWallet = false) => {
    const revision = walletRevision.current;
    if (force) setRefreshingHub(true);
    try {
      const merged = await fetchCached<SourceHubCacheData>(
        'source-hub',
        async () => {
          const [res, mRes] = await Promise.all([
            api<{
              connectors: SourceConnectorView[];
              runs: SyncRunView[];
              budget: { monthly_limit_usd: number; spent_this_month_usd: number };
              aisa_wallet?: AisaWalletStatus;
            }>(refreshWallet ? '/sources?refresh_wallet=true' : '/sources'),
            api<{ supported_markets: string[]; markets: MarketConfigView[] }>('/markets'),
          ]);
          return {
            ...res,
            supported_markets: mRes.supported_markets || ['US', 'CA'],
            markets: mRes.markets,
          };
        },
        { force, staleTimeMs: 12_000 },
      );
      if (revision !== walletRevision.current) return;
      setConnectors(merged.connectors);
      setRuns(merged.runs);
      setBudget(merged.budget);
      if (merged.aisa_wallet) setAisaWallet(merged.aisa_wallet);
      setBudgetInput(String(merged.budget.monthly_limit_usd));
      setMarkets(merged.markets);
      const activeWsMarkets = merged.supported_markets || ['US', 'CA'];
      setWorkspaceMarkets(activeWsMarkets);
      if (!initializedMarketsRef.current && activeWsMarkets.length > 0) {
        initializedMarketsRef.current = true;
        setSelectedMarkets(activeWsMarkets);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载数据源失败', true);
    } finally {
      setLoadingHub(false);
      setRefreshingHub(false);
    }
  }, [onToast]);

  useEffect(() => {
    void load(false);
  }, [load]);

  const runningCount = runs.filter((r) => r.status === 'RUNNING').length;
  useEffect(() => {
    if (runningCount === 0) return;
    const timer = setInterval(async () => {
      await load(true);
      onDataUpdated();
    }, 3000);
    return () => clearInterval(timer);
  }, [runningCount, load, onDataUpdated]);

  async function handleSync(connectorType: string) {
    setSyncingType(connectorType);
    try {
      const res = await api<{ runId: string; status: string; metrics?: Record<string, unknown>; errorMessage?: string }>(
        `/sources/${connectorType}/sync?async=true`,
        { method: 'POST' },
      );
      await load();
      if (res.status === 'RUNNING') {
        onToast(`已启动「${getConnectorLabel(connectorType)}」后台任务，可在「采集日志」查看实时进度`);
      } else {
        onDataUpdated();
        onToast(
          res.status === 'FAILED'
            ? `同步失败: ${res.errorMessage || ''}`
            : `同步完成：${formatMetricsZh(res.metrics, res.errorMessage)}`,
          res.status === 'FAILED',
        );
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '同步出错', true);
    } finally {
      setSyncingType('');
    }
  }

  async function handleToggleEnabled(c: SourceConnectorView) {
    try {
      await api(`/sources/${c.connector_type}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !c.enabled }),
      });
      await load();
      onToast(`${getConnectorLabel(c.connector_type)}已${c.enabled ? '暂停' : '启用'}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新状态失败', true);
    }
  }

  async function handleSaveCredentials(connectorType: string) {
    if (!credForm.api_key.trim()) {
      onToast('请先输入 API Key', true);
      return;
    }
    setSavingKey(true);
    try {
      const credentials =
        connectorType === 'DATAFORSEO_AMAZON'
          ? {
              api_key: credForm.api_key.trim(),
              ...(credForm.base_url.trim() ? { base_url: credForm.base_url.trim() } : {}),
            }
          : { api_key: credForm.api_key.trim() };
      await api(`/sources/${connectorType}`, {
        method: 'PATCH',
        body: JSON.stringify({ credentials, enabled: true }),
      });
      setEditingCredsFor('');
      setCredForm({ api_key: '', base_url: 'https://api.aisa.one/apis/v1/dataforseo' });
      walletRevision.current++;
      invalidateCache('source-hub');
      await load(true);
      onToast('AIsa Key 已验证并加密保存');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存凭据失败', true);
    } finally {
      setSavingKey(false);
    }
  }

  async function handleSaveBudget() {
    try {
      await api('/workspace/budget', {
        method: 'PATCH',
        body: JSON.stringify({ monthly_api_budget_usd: Number(budgetInput) }),
      });
      setEditingBudget(false);
      await load();
      onToast('月度 API 预算上限已更新');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新预算失败', true);
    }
  }

  async function handlePeerFactoryHunt() {
    const clean = peerHuntName.trim();
    if (clean.length < 3) {
      onToast('请输入同行中国工厂的英文名（至少 3 个字符）', true);
      return;
    }
    setHuntingPeer(true);
    setPeerHuntResult(null);
    try {
      const res = await api<NonNullable<typeof peerHuntResult>>('/customs/peer-hunt', {
        method: 'POST',
        body: JSON.stringify({
          peer_factory_name: clean,
          importer_country: peerHuntCountry || undefined,
          max_buyers: 8,
        }),
      });
      setPeerHuntResult(res);
      await load();
      onDataUpdated();
      if (res.qualifiedBuyers > 0) {
        onToast(`反查完成：命中 ${res.qualifiedBuyers} 家海外真实买家，直接挖出 ${res.contactsEnriched} 个采购/管理层绿标邮箱`);
      } else {
        onToast(res.errors[0] || `未查到「${clean}」的海外进口商记录`, true);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '同行工厂反查失败', true);
    } finally {
      setHuntingPeer(false);
    }
  }

  async function handleCustomsUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportingBol(true);
    try {
      const arrBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrBuf);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      const base64 = btoa(binary);

      const res = await api<{
        totalRows: number;
        insertedShipments: number;
        existingShipments: number;
        matchedBrands: number;
        createdBrands: number;
        excludedGiants: number;
      }>('/customs/import', {
        method: 'POST',
        body: JSON.stringify({
          filename: file.name,
          content_base64: base64,
          peer_filter: peerFilter,
          resolve_domains: true,
        }),
      });
      await load();
      onDataUpdated();
      onToast(
        `提单导入完成：解析 ${res.totalRows} 行，新增 ${res.insertedShipments} 票，已有 ${res.existingShipments} 票，匹配品牌 ${res.matchedBrands}，新增买家 ${res.createdBrands}（剔除巨头 ${res.excludedGiants}）`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '提单解析失败', true);
    } finally {
      setImportingBol(false);
      e.target.value = '';
    }
  }

  async function handleSaveWorkspaceMarkets() {
    if (selectedMarkets.length === 0) {
      onToast('请至少选择一个目标国家', true);
      return;
    }
    setSavingMarkets(true);
    try {
      const res = await api<{ supported_markets: string[]; recalculated: number }>('/workspace/markets', {
        method: 'PATCH',
        body: JSON.stringify({ supported_markets: selectedMarkets, recalibrate: true }),
      });
      setWorkspaceMarkets(res.supported_markets);
      onDataUpdated();
      onToast(`已激活 ${res.supported_markets.length} 个目标市场，并重算 ${res.recalculated} 个品牌评分`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存目标市场失败', true);
    } finally {
      setSavingMarkets(false);
    }
  }

  async function handleSyncCountryRankings() {
    if (selectedMarkets.length === 0) {
      onToast('请至少勾选 1 个国家再启动聚榜采集', true);
      return;
    }
    setSyncingType('GLOBAL_COUNTRY_POD_RANKINGS');
    try {
      const mergedMarkets = [...new Set([...workspaceMarkets, ...selectedMarkets])];
      if (mergedMarkets.length !== workspaceMarkets.length) {
        await api('/workspace/markets', {
          method: 'PATCH',
          body: JSON.stringify({ supported_markets: mergedMarkets, recalibrate: false }),
        }).catch(() => null);
        setWorkspaceMarkets(mergedMarkets);
      }
      const res = await api<{ runId: string; status: string }>(
        `/sources/GLOBAL_COUNTRY_POD_RANKINGS/sync?async=true`,
        {
          method: 'POST',
          body: JSON.stringify({
            countries: selectedMarkets,
            rank_min: rankMin,
            rank_max: rankMax,
            strict_raw_band: strictRawBand,
          }),
        },
      );
      await load();
      onToast(
        res.status === 'RUNNING'
          ? `已启动 ${selectedMarkets.length} 国 Top ${rankMin}–${rankMax} 聚榜采集，可在「采集日志」查看进度`
          : '聚榜采集完成',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '启动聚榜采集失败', true);
    } finally {
      setSyncingType('');
    }
  }

  function toggleMarket(code: string) {
    setSelectedMarkets((prev) => (prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]));
  }

  function selectRegion(region: MarketConfigView['region'] | 'EUROPE_ALL' | 'ALL') {
    if (region === 'ALL') {
      setSelectedMarkets(markets.map((m) => m.code));
      return;
    }
    const regionCodes =
      region === 'EUROPE_ALL'
        ? markets.filter((m) => m.region === 'EUROPE_WEST_NORTH' || m.region === 'EUROPE_SOUTH_EAST').map((m) => m.code)
        : markets.filter((m) => m.region === region).map((m) => m.code);
    const allSelected = regionCodes.every((c) => selectedMarkets.includes(c));
    if (allSelected) {
      setSelectedMarkets((prev) => prev.filter((c) => !regionCodes.includes(c)));
    } else {
      setSelectedMarkets((prev) => [...new Set([...prev, ...regionCodes])]);
    }
  }

  const byGroup = useMemo(() => {
    const map: Record<ConnectorMeta['group'], SourceConnectorView[]> = {
      PLAN_B_CORE: [],
      CONTACT_FREE: [],
      CONTACT_EXTRA: [],
      BRAND_SHELF: [],
      BRAND_SIGNAL: [],
      BRAND_COMPLIANCE: [],
    };
    const order = Object.keys(CONNECTOR_META);
    const sorted = [...connectors].sort((a, b) => {
      const ia = order.indexOf(a.connector_type);
      const ib = order.indexOf(b.connector_type);
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
    for (const c of sorted) {
      const g = CONNECTOR_META[c.connector_type]?.group || 'BRAND_SIGNAL';
      map[g].push(c);
    }
    return map;
  }, [connectors]);

  const aisaReadyWithFunds = aisaWallet.ok && aisaWallet.mcp_ok && !aisaWallet.low_balance;
  const walletLabel = !aisaWallet.configured ? '未配置' : !aisaWallet.ok ? '查询异常'
    : aisaWallet.low_balance ? '余额偏低' : !aisaWallet.mcp_ok ? '钱包已验证' : '余额充足';
  const toolLabel = !aisaWallet.ok ? walletLabel : !aisaWallet.mcp_ok ? 'MCP 待确认'
    : aisaWallet.low_balance ? '余额偏低' : '已连接';
  const enabledBrandSources = [...byGroup.BRAND_SHELF, ...byGroup.BRAND_SIGNAL, ...byGroup.BRAND_COMPLIANCE].filter(
    (c) => c.enabled,
  ).length;
  const totalBrandSources = byGroup.BRAND_SHELF.length + byGroup.BRAND_SIGNAL.length + byGroup.BRAND_COMPLIANCE.length;

  const filteredMarkets = useMemo(() => {
    const q = marketSearch.trim().toLowerCase();
    return markets.filter((m) => {
      if (marketFilterMode === 'selected' && !selectedMarkets.includes(m.code)) return false;
      if (marketFilterMode === 'active' && !workspaceMarkets.includes(m.code)) return false;
      if (!q) return true;
      return (
        m.name_zh.toLowerCase().includes(q) ||
        m.name_en.toLowerCase().includes(q) ||
        m.code.toLowerCase().includes(q) ||
        m.region_label_zh.toLowerCase().includes(q)
      );
    });
  }, [markets, marketSearch, marketFilterMode, selectedMarkets, workspaceMarkets]);

  const pct = Math.min(100, Math.round((budget.spent_this_month_usd / Math.max(1, budget.monthly_limit_usd)) * 100));
  const estMinCost = (selectedMarkets.length * 0.08).toFixed(2);
  const estMaxCost = (selectedMarkets.length * 0.15).toFixed(2);
  const totalMarketCount = markets.length || 63;
  const countRegion = (region: MarketConfigView['region']) => markets.filter((m) => m.region === region).length;
  const europeTotalCount = countRegion('EUROPE_WEST_NORTH') + countRegion('EUROPE_SOUTH_EAST');

  function renderConnectorRow(c: SourceConnectorView, options: { highlight?: boolean } = {}) {
    const meta = CONNECTOR_META[c.connector_type];
    const title = meta?.title || c.display_name;
    const desc = meta?.desc || '';
    const isPaid = c.cost_tier === 'FUNNEL_PAID';
    const needsKey = isPaid && !c.env_ready;
    const busy = syncingType === c.connector_type;
    const isEditing = editingCredsFor === c.connector_type;
    const canConfigKey = c.connector_type === 'DATAFORSEO_AMAZON';
    const priceTag = meta?.priceTag || (c.cost_tier === 'FREE' ? '免费底座' : c.cost_tier === 'HYBRID' ? '免费/混合' : '按量计费');

    return (
      <div key={c.id} className={`source-item${!c.enabled ? ' is-off' : ''}`}>
        <div className="source-main">
          <div className="source-name-line">
            <span className="source-name">{title}</span>
            <span className={`tag tag-mono${c.cost_tier === 'FREE' ? ' tag-pine' : ''}`}>{priceTag}</span>
            <span className={`tag ${c.env_ready || c.via_aisa ? 'tag-pine' : 'tag-ochre'}`}>
              <i className="dot" />
              {c.via_aisa && !c.has_official_key
                ? '已走 AIsa 优先'
                : c.env_ready
                  ? c.has_official_key
                    ? '官方 Key 已配'
                    : '已就绪'
                  : '待填 Key'}
            </span>
            {options.highlight && <span className="tag tag-vermilion">推荐</span>}
          </div>
          {desc && <p className="source-desc">{desc}</p>}
          {c.last_error && !needsKey && <p className="source-error">{c.last_error}</p>}
          <div className="source-metrics">
            <span>累计命中 <strong>{c.stats.discovered_brands || 0}</strong> 家</span>
            <span>高分商机 <strong className="hi">{c.stats.qualified_opps || 0}</strong></span>
            <span>已触达 <strong>{c.stats.emails_sent || 0}</strong></span>
            <span>回复 <strong className={c.stats.positive_replies ? 'hi' : ''}>{c.stats.positive_replies || 0}</strong></span>
            <span>退信 <strong>{c.stats.bounces || 0}</strong></span>
            {c.stats.spent_usd > 0 && <span>成本 <strong>${Number(c.stats.spent_usd).toFixed(2)}</strong></span>}
            {c.last_sync_at && <span>上次同步 {new Date(c.last_sync_at).toLocaleDateString('zh-CN')}</span>}
          </div>
        </div>

        <div className="source-actions">
          <label className="switch-label" title={c.enabled ? '点击暂停' : '点击启用'}>
            <input
              type="checkbox"
              checked={c.enabled}
              onChange={() => handleToggleEnabled(c)}
              className="switch-input"
              aria-label={`启用 ${title}`}
            />
          </label>
          {canConfigKey && (
            <button
              type="button"
              onClick={() => {
                setEditingCredsFor(isEditing ? '' : c.connector_type);
                setCredForm({ api_key: '', base_url: 'https://api.aisa.one/apis/v1/dataforseo' });
              }}
              className={`btn-xs ${needsKey ? 'btn-ink' : 'btn-outline'}`}
            >
              <Key size={11} /> {needsKey ? '填 Key 激活' : '更换 Key'}
            </button>
          )}
          {c.connector_type === 'GLOBAL_COUNTRY_POD_RANKINGS' ? (
            <button type="button" onClick={() => setActiveSection('markets')} className="btn-ink btn-xs">
              去选国家
            </button>
          ) : (
            !needsKey && (
              <button
                type="button"
                disabled={Boolean(syncingType)}
                onClick={() => handleSync(c.connector_type)}
                className="btn-ink btn-xs"
              >
                <ArrowsClockwise size={11} className={busy ? 'spinning' : ''} />
                {busy ? '运行中…' : '立即运行'}
              </button>
            )
          )}
        </div>

        {isEditing && (
          <div className="source-inline-form">
            {c.connector_type === 'DATAFORSEO_AMAZON' ? (
              <>
                <input
                  type="password"
                  placeholder="填入 AIsa API Key (Bearer Token)"
                  value={credForm.api_key}
                  onChange={(e) => setCredForm((f) => ({ ...f, api_key: e.target.value }))}
                />
                <input
                  placeholder="网关地址 (默认 https://api.aisa.one/apis/v1/dataforseo)"
                  value={credForm.base_url}
                  onChange={(e) => setCredForm((f) => ({ ...f, base_url: e.target.value }))}
                  className="mono"
                  style={{ fontSize: 11 }}
                />
              </>
            ) : (
              <input
                type="password"
                placeholder={meta?.keyHint || '粘贴 API Key'}
                value={credForm.api_key}
                onChange={(e) => setCredForm((f) => ({ ...f, api_key: e.target.value }))}
              />
            )}
            <div className="row">
              <button type="button" disabled={savingKey} onClick={() => handleSaveCredentials(c.connector_type)} className="btn-ink btn-xs">
                加密保存并启用
              </button>
              <button type="button" onClick={() => setEditingCredsFor('')} className="btn-outline btn-xs">
                取消
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  const budgetLimit = Math.max(1, budget.monthly_limit_usd);

  if (loadingHub) {
    return (
      <div className="page-view">
        <div className="page-inner" aria-busy="true" aria-label="正在加载数据源">
          <div className="page-head">
            <div>
              <h1>数据源</h1>
              <div className="page-sub">多源买方情报采集 · 免费底座优先 · 付费通道受预算护栏约束</div>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 16, padding: '20px 0' }}>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="sk" style={{ height: 92, borderRadius: 9 }} />
            ))}
          </div>
          <div className="sk" style={{ height: 260, borderRadius: 10 }} />
        </div>
      </div>
    );
  }

  return (
    <div className="page-view">
      <div className="page-inner">
        <div className="page-head">
          <div>
            <h1>数据源</h1>
            <div className="page-sub">多源买方情报采集 · 免费底座优先 · 付费通道受预算护栏约束</div>
          </div>
          <div className="page-actions">
            <button
              type="button"
              onClick={() => {
                invalidateCache('source-hub');
                void load(true, true);
              }}
              disabled={refreshingHub}
              className="btn-outline btn-sm"
            >
              <ArrowsClockwise size={13} className={refreshingHub ? 'spinning' : ''} /> 刷新状态
            </button>
          </div>
        </div>

        <section className="hub-overview" aria-label="数据源总览">
          <div>
            <div className="budget-label">
              <span>本月 API 预算护栏</span>
              <button type="button" onClick={() => setEditingBudget((v) => !v)}>
                {editingBudget ? '收起' : '调整上限'}
              </button>
            </div>
            <div className="budget-amount">
              <b>${budget.spent_this_month_usd.toFixed(2)}</b>
              <span>/ ${budget.monthly_limit_usd.toFixed(0)}</span>
            </div>
            <div className="meter">
              <div className="meter-track">
                <div className="meter-fill" style={{ width: `${pct}%` }} />
                <div className="meter-mark" style={{ left: `${pct}%` }} />
              </div>
              <div className="meter-ticks">
                <span>$0</span>
                <span>${(budgetLimit * 0.25).toFixed(0)}</span>
                <span>${(budgetLimit * 0.5).toFixed(0)}</span>
                <span>${(budgetLimit * 0.75).toFixed(0)}</span>
                <span>${budgetLimit.toFixed(0)}</span>
              </div>
            </div>
            {editingBudget && (
              <div className="budget-edit">
                <input
                  type="number"
                  min={0}
                  max={5000}
                  value={budgetInput}
                  onChange={(e) => setBudgetInput(e.target.value)}
                  aria-label="月度 API 预算上限"
                />
                <button type="button" onClick={handleSaveBudget} className="btn-ink btn-xs">保存</button>
              </div>
            )}
          </div>

          <div className="overview-stat">
            <div className="stat-label">
              <span>AIsa 主钱包（优先）</span>
              <span className={`tag ${aisaReadyWithFunds ? 'tag-pine' : 'tag-ochre'}`}>{walletLabel}</span>
            </div>
            <div className="stat-value">
              {aisaWallet.ok ? `$${aisaWallet.available_usd.toFixed(2)}` : '未连接'}
              {aisaWallet.ok && typeof aisaWallet.used_30d_usd === 'number' && (
                <small style={{ marginLeft: 6 }}>近 30 天已用 ${aisaWallet.used_30d_usd.toFixed(2)}</small>
              )}
            </div>
            <p className="stat-desc">
              {!aisaWallet.configured ? '填入 AIsa Key 以连接钱包。'
                : !aisaWallet.ok ? '余额未知，请查看下方的校验信息。'
                : !aisaWallet.mcp_ok ? '余额接口正常，MCP 工具连接尚未确认。'
                : aisaWallet.low_balance ? '可用余额低于 $0.50，请核对钱包和 Key 限额。'
                : '找邮箱 / 验邮 / 海关提单 / Amazon 优先走 AIsa 按次扣费。'}
            </p>
          </div>

          <div className="overview-stat">
            <div className="stat-label">
              <span>找海外品牌雷达</span>
              <button type="button" onClick={() => setActiveSection('brands')}>配置数据源</button>
            </div>
            <div className="stat-value">
              {enabledBrandSources} <small>/ {totalBrandSources} 个渠道已开启</small>
            </div>
            <p className="stat-desc">独立站、环保渠道、广告、招聘与商标自动去重打分。</p>
          </div>

          <div className="overview-stat">
            <div className="stat-label">
              <span>已激活目标市场</span>
              <button type="button" onClick={() => setActiveSection('markets')}>去选国家</button>
            </div>
            <div className="stat-value">
              {workspaceMarkets.length} <small>/ {totalMarketCount} 个国家</small>
            </div>
            <p className="stat-desc truncate">
              {workspaceMarkets.slice(0, 8).join(' · ')}
              {workspaceMarkets.length > 8 ? ' 等' : ''}
            </p>
          </div>
        </section>

        <div className="hub-tabs" role="tablist" aria-label="数据源分区">
          {[
            {
              id: 'contacts' as HubSection,
              label: '找决策人 & 验邮箱',
              icon: UsersThree,
              badge: aisaReadyWithFunds ? 'AIsa 优先' : aisaWallet.configured ? toolLabel : '免费底座',
            },
            {
              id: 'brands' as HubSection,
              label: '找海外品牌',
              icon: Target,
              badge: `${enabledBrandSources} 开启`,
            },
            {
              id: 'markets' as HubSection,
              label: `全球 ${totalMarketCount} 国选榜`,
              icon: GlobeHemisphereWest,
              badge: `${workspaceMarkets.length} 国`,
            },
            {
              id: 'logs' as HubSection,
              label: '最近采集日志',
              icon: ListBullets,
              badge: runningCount > 0 ? `${runningCount} 运行中` : `${runs.length}`,
            },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveSection(tab.id)}
                className={`hub-tab${active ? ' active' : ''}`}
              >
                <Icon size={14} weight={active ? 'fill' : 'regular'} />
                <span>{tab.label}</span>
                <span className="badge">
                  {tab.id === 'logs' && runningCount > 0 && (
                    <i className="pulse-dot tone-vermilion" aria-hidden="true" />
                  )}
                  {tab.badge}
                </span>
              </button>
            );
          })}
        </div>

        {activeSection === 'contacts' && (
          <div className="hub-section">
            <section className="aisa-panel">
              <div className="aisa-head">
                <div>
                  <h2>
                    <Sparkle size={15} weight="fill" style={{ color: 'var(--pine-text)' }} />
                    AIsa 统一接入通道（唯一付费网关 · 按次付费、0 月费）
                    <span className="tag tag-pine">路由顺序：免费底座 → AIsa 统一网关</span>
                  </h2>
                  <p>
                    无需购买或配置任何第三方官方独立 Key（Apollo / Prospeo / Hunter / BounceBan / MillionVerifier / FullEnrich）。
                    系统先跑免费的官网抓取、SEC 与本机 SMTP 探测；未打通或遇到 Catch-All 时，
                    <strong>全部统一通过你这一个 AIsa 钱包按次调用</strong>，没找到不扣费。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setEditingCredsFor(editingCredsFor === 'DATAFORSEO_AMAZON' ? '' : 'DATAFORSEO_AMAZON');
                    setCredForm({ api_key: '', base_url: 'https://api.aisa.one/apis/v1/dataforseo' });
                  }}
                  className="btn-outline btn-sm"
                >
                  <Key size={13} /> {aisaWallet.configured ? `更换 AIsa Key (${aisaWallet.key_prefix})` : '填入 AIsa Key'}
                </button>
              </div>
              <div className="aisa-body">
                {editingCredsFor === 'DATAFORSEO_AMAZON' && (
                  <div className="source-inline-form">
                    <input
                      type="password"
                      placeholder="填入 AIsa API Key (sk-aisa-...)"
                      value={credForm.api_key}
                      onChange={(e) => setCredForm((f) => ({ ...f, api_key: e.target.value }))}
                    />
                    <div className="row">
                      <button
                        type="button"
                        disabled={savingKey}
                        onClick={() => handleSaveCredentials('DATAFORSEO_AMAZON')}
                        className="btn-ink btn-xs"
                      >
                        {savingKey ? '正在校验…' : '验证并加密保存'}
                      </button>
                      <button type="button" onClick={() => setEditingCredsFor('')} className="btn-outline btn-xs">
                        取消
                      </button>
                    </div>
                  </div>
                )}

                {aisaWallet.configured && !aisaReadyWithFunds && (
                  <div className="alert alert-vermilion">
                    {!aisaWallet.ok ? aisaWallet.error || '钱包查询异常，请稍后刷新。'
                      : !aisaWallet.mcp_ok ? 'AIsa Key 已通过官方余额接口验证，MCP 账户查询未成功。请稍后刷新，暂未确认付费工具可用。'
                      : `可用余额为 $${aisaWallet.available_usd.toFixed(4)}，请核对钱包余额和 Key 限额。`}
                  </div>
                )}

                <div className="aisa-grid">
                  {[
                    {
                      title: '三段瀑布找决策人邮箱',
                      api: 'task_people → FullEnrich → Findymail',
                      price: '按命中付费（未找到 $0）',
                      desc: '先走 AIsa 聚合寻址，未命中自动补走 FullEnrich（15+源）与 Findymail 高精度补漏',
                    },
                    {
                      title: '邮箱 & Catch-All 深度核验',
                      api: 'verify_email → Scrubby / MillionVerifier',
                      price: '$0.004 – $0.025 / 次',
                      desc: '先走免费 SMTP 与 AIsa 核验，一键核验遇 Catch-All 自动升级 Scrubby 深度判真',
                    },
                    {
                      title: '按域名搜高管 & 全网搜索',
                      api: 'Apollo + Hunter + SerpApi / AIsa Smart Search',
                      price: '$0.012 – $0.03 / 次',
                      desc: '统一经 AIsa 调 Apollo / Hunter 补全决策链，并走 SerpApi / Smart Search 反查 LinkedIn 与官网',
                    },
                    {
                      title: '海关提单 & Amazon 差评',
                      api: 'Global Trade + DataForSEO',
                      price: '$0.005+ / 次',
                      desc: '统一经 AIsa 自动抓取 HS 3402 海运提单、进口商联系人与 Amazon 差评',
                    },
                  ].map((item) => (
                    <div key={item.api} className={`aisa-cell${aisaReadyWithFunds ? ' active' : ''}`}>
                      <div className="aisa-cell-top">
                        <span>{item.title}</span>
                        <span>{toolLabel}</span>
                      </div>
                      <div className="aisa-price">{item.price}</div>
                      <p>{item.desc}</p>
                    </div>
                  ))}
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', paddingTop: 2 }}>
                  <button
                    type="button"
                    disabled={Boolean(syncingType) || !aisaWallet.configured}
                    onClick={() => handleSync('APOLLO_PEOPLE_WATERFALL')}
                    className="btn-ink btn-sm"
                  >
                    <ArrowsClockwise size={13} className={syncingType === 'APOLLO_PEOPLE_WATERFALL' ? 'spinning' : ''} />
                    {syncingType === 'APOLLO_PEOPLE_WATERFALL' ? '正在补全决策人…' : '通过 AIsa 批量补全决策人邮箱'}
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(syncingType) || !aisaWallet.configured}
                    onClick={() => handleSync('BOUNCEBAN_CATCHALL_VERIFIER')}
                    className="btn-outline btn-sm"
                  >
                    <ArrowsClockwise size={13} className={syncingType === 'BOUNCEBAN_CATCHALL_VERIFIER' ? 'spinning' : ''} />
                    {syncingType === 'BOUNCEBAN_CATCHALL_VERIFIER' ? '正在核验邮箱…' : '通过 AIsa 批量核验待检 / Catch-All 邮箱'}
                  </button>
                </div>
              </div>
            </section>

            <section>
              <div className="source-group-head">
                <h2>免费精准底座</h2>
                <p>始终最先 0 元运行 · 能免费搞定的绝不花一分钱</p>
              </div>
              <div>
                {byGroup.CONTACT_FREE.map((c) => renderConnectorRow(c))}
              </div>
            </section>
          </div>
        )}

        {activeSection === 'brands' && (
          <div className="hub-section">
            <section>
              <div className="source-group-head">
                <h2>货架与电商渠道</h2>
                <p>发现真实在售品牌与差评/断货信号 · 自动过滤跨国巨头与自建工厂品牌</p>
              </div>
              <div>
                {byGroup.BRAND_SHELF.map((c) => renderConnectorRow(c))}
              </div>
            </section>

            <section>
              <div className="source-group-head">
                <h2>领先买方意图信号</h2>
                <p>从广告投流、供应链招聘、新注册商标、召回事件与融资快讯中捕捉找厂窗口</p>
              </div>
              <div>
                {byGroup.BRAND_SIGNAL.map((c) => renderConnectorRow(c))}
              </div>
            </section>

            <section>
              <div className="source-group-head">
                <h2>官方合规名录 & 海关提单</h2>
                <p>同行反查、提单导入与官方合规库</p>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="peer-panel">
                  <div className="peer-head">
                    <div>
                      <h3>
                        <MagnifyingGlass size={14} weight="bold" style={{ color: 'var(--pine-text)' }} />
                        按同行中国工厂名反查海外买家 + 自动挖采购邮箱
                        <span className="tag tag-pine">AIsa 提单 API · 自动踢货代与大牌成品倒爷</span>
                      </h3>
                      <p>
                        输入任意中国洗衣凝珠/洗碗块同行厂英文名（如 <code>JIANGSU TAICHENG</code>、<code>GUANGZHOU ...</code>），系统直接调 AIsa 全球贸易库拉出它的海外进口买家、最近海运提单，并顺手挖出采购/运营高管的绿标验证邮箱。
                      </p>
                    </div>
                  </div>

                  <div className="peer-form">
                    <input
                      type="text"
                      value={peerHuntName}
                      onChange={(e) => setPeerHuntName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !huntingPeer) handlePeerFactoryHunt();
                      }}
                      placeholder="输入同行中国工厂英文名（建议用核心词，去掉 Co., Ltd.）"
                      className="field-input"
                    />
                    <select
                      value={peerHuntCountry}
                      onChange={(e) => setPeerHuntCountry(e.target.value)}
                      className="field-select"
                      aria-label="目标买家国家"
                    >
                      <option value="US">目标买家：美国 (US)</option>
                      <option value="">全球全部国家</option>
                      <option value="CA">加拿大 (CA)</option>
                      <option value="GB">英国 (UK)</option>
                      <option value="AU">澳大利亚 (AU)</option>
                    </select>
                    <button
                      type="button"
                      disabled={huntingPeer || peerHuntName.trim().length < 3}
                      onClick={handlePeerFactoryHunt}
                      className="btn-ink"
                    >
                      <ArrowsClockwise size={14} className={huntingPeer ? 'spinning' : ''} />
                      {huntingPeer ? '正在反查买家并挖邮箱…' : '反查同行买家'}
                    </button>
                  </div>

                  {peerHuntResult && (
                    <div className="peer-result">
                      <div className="peer-result-head">
                        「{peerHuntResult.peerFactory}」反查结果：命中{' '}
                        <strong>{peerHuntResult.qualifiedBuyers}</strong> 家真实买家 · 直出{' '}
                        <strong>{peerHuntResult.contactsEnriched}</strong> 个采购/管理层邮箱（已自动入库并打分）
                      </div>
                      {peerHuntResult.errors.length > 0 && peerHuntResult.buyers.length === 0 && (
                        <div className="alert alert-ochre">{peerHuntResult.errors[0]}</div>
                      )}
                      {peerHuntResult.buyers.length > 0 && (
                        <div className="peer-grid">
                          {peerHuntResult.buyers.map((b) => (
                            <div key={b.brandId} className="peer-card">
                              <div className="peer-card-top">
                                <b>{b.canonicalName}</b>
                                <span className="tag tag-pine tag-mono">{b.totalScore} 分 · {b.shipmentsCount} 票</span>
                              </div>
                              <div className="peer-card-meta">
                                <span>{b.domain || '待补官网'}</span>
                                {b.latestDate && <span>最近到港 {b.latestDate}</span>}
                              </div>
                              {b.sampleProduct && <div style={{ color: 'var(--muted)', fontSize: 10.5 }}>{b.sampleProduct}</div>}
                              {b.contacts.length > 0 ? (
                                b.contacts.map((ct) => (
                                  <div key={ct.email} className="peer-contact">
                                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      <strong>{ct.fullName}</strong> <span style={{ color: 'var(--muted)' }}>({ct.jobTitle})</span>
                                    </span>
                                    <span className="mono">{ct.email}</span>
                                  </div>
                                ))
                              ) : (
                                <div style={{ color: 'var(--muted)', fontSize: 10.5 }}>暂未在贸易库直出邮箱，可在商机档案继续深挖</div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="upload-panel">
                  <div>
                    <h3>
                      <Anchor size={14} style={{ color: 'var(--pine-text)' }} />
                      一键导入已有海关提单（腾道 / Panjiva 导出的 CSV / XLSX）
                    </h3>
                    <p>自动对齐收货人品牌、识别发货人是外贸公司还是源头工厂，并按同行发货人逆向提取买家。</p>
                  </div>
                  <div className="upload-controls">
                    <input
                      type="text"
                      value={peerFilter}
                      onChange={(e) => setPeerFilter(e.target.value)}
                      placeholder="可选：只提某同行发货人英文名"
                      className="field-input"
                    />
                    <label className="btn-ink btn-sm" style={{ cursor: 'pointer' }}>
                      <CloudArrowUp size={14} weight="bold" />
                      {importingBol ? '正在对齐解析…' : '上传提单 CSV / XLSX'}
                      <input
                        type="file"
                        accept=".csv,.xlsx,.xls"
                        disabled={importingBol}
                        onChange={handleCustomsUpload}
                        style={{ display: 'none' }}
                      />
                    </label>
                  </div>
                </div>

                <div>
                  {byGroup.BRAND_COMPLIANCE.map((c) => renderConnectorRow(c))}
                </div>
              </div>
            </section>
          </div>
        )}

        {activeSection === 'markets' && (
          <div className="hub-section">
            <section className="markets-panel">
              <div className="markets-head">
                <div>
                  <h2>按国家挖掘洗衣凝珠本土品牌（Top {rankMin}–{rankMax}，自动剔除巨头）</h2>
                  <p>勾选想开发的国家，点击右侧按钮拉取当地 Amazon + Google Shopping + 本土商超的洗衣凝珠挑战者品牌。红点表示当前工作区已激活的目标市场。</p>
                </div>
                <div className="page-actions">
                  <button
                    type="button"
                    disabled={savingMarkets}
                    onClick={handleSaveWorkspaceMarkets}
                    className="btn-outline btn-sm"
                  >
                    {savingMarkets ? '保存中…' : `设为目标市场 (${selectedMarkets.length} 国)`}
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(syncingType) || selectedMarkets.length === 0}
                    onClick={handleSyncCountryRankings}
                    className="btn-ink btn-sm"
                  >
                    <ArrowsClockwise size={13} className={syncingType === 'GLOBAL_COUNTRY_POD_RANKINGS' ? 'spinning' : ''} />
                    {syncingType === 'GLOBAL_COUNTRY_POD_RANKINGS'
                      ? '聚榜启动中…'
                      : `立即采集选中 ${selectedMarkets.length} 国`}
                  </button>
                </div>
              </div>

              <div className="markets-toolbar">
                <div className="region-row">
                  <span style={{ color: 'var(--muted)' }}>按大区快选</span>
                  {[
                    { id: 'NORTH_AMERICA_ANZ' as const, label: `北美/澳洲 (${countRegion('NORTH_AMERICA_ANZ') || 3})` },
                    { id: 'EUROPE_ALL' as const, label: `欧洲全区 (${europeTotalCount || 44})` },
                    { id: 'EUROPE_WEST_NORTH' as const, label: `西欧/北欧 (${countRegion('EUROPE_WEST_NORTH') || 19})` },
                    { id: 'EUROPE_SOUTH_EAST' as const, label: `南欧/东欧 (${countRegion('EUROPE_SOUTH_EAST') || 25})` },
                    { id: 'EAST_ASIA' as const, label: `日韩 (${countRegion('EAST_ASIA') || 2})` },
                    { id: 'SEA_MENA' as const, label: `东南亚/中东 (${countRegion('SEA_MENA') || 8})` },
                    { id: 'NORTH_AFRICA' as const, label: `北非/土耳其 (${countRegion('NORTH_AFRICA') || 4})` },
                    { id: 'LATAM' as const, label: `拉美 (${countRegion('LATAM') || 2})` },
                    { id: 'ALL' as const, label: '全选' },
                  ].map((r) => (
                    <button key={r.id} type="button" onClick={() => selectRegion(r.id)} className="region-chip">
                      {r.label}
                    </button>
                  ))}
                  <button type="button" onClick={() => setSelectedMarkets([])} className="btn-ghost btn-xs">
                    清空
                  </button>
                  <span style={{ color: 'var(--rule-strong)', margin: '0 2px' }}>|</span>
                  <button
                    type="button"
                    onClick={() => setMarketFilterMode((m) => (m === 'selected' ? 'all' : 'selected'))}
                    className={`region-chip${marketFilterMode === 'selected' ? ' is-active' : ''}`}
                  >
                    仅看已选 ({selectedMarkets.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setMarketFilterMode((m) => (m === 'active' ? 'all' : 'active'))}
                    className={`region-chip${marketFilterMode === 'active' ? ' is-active' : ''}`}
                  >
                    仅看已激活 ({workspaceMarkets.length})
                  </button>
                </div>

                <div className="markets-controls">
                  <div className="markets-search">
                    <MagnifyingGlass size={12} />
                    <input
                      type="text"
                      value={marketSearch}
                      onChange={(e) => setMarketSearch(e.target.value)}
                      placeholder="搜国家如 德国 / US"
                      aria-label="搜索国家"
                    />
                  </div>
                  <label className="limit-label">
                    排名 #
                    <input
                      type="number"
                      min={1}
                      max={49}
                      value={rankMin}
                      onChange={(e) => setRankMin(Math.max(1, Number(e.target.value) || 10))}
                      className="field-input"
                      style={{ width: 44, height: 26, padding: '0 4px', textAlign: 'center', fontFamily: 'var(--mono)' }}
                    />
                    – #
                    <input
                      type="number"
                      min={rankMin}
                      max={100}
                      value={rankMax}
                      onChange={(e) => setRankMax(Math.max(rankMin, Number(e.target.value) || 50))}
                      className="field-input"
                      style={{ width: 44, height: 26, padding: '0 4px', textAlign: 'center', fontFamily: 'var(--mono)' }}
                    />
                  </label>
                  <label className="limit-label" style={{ cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={strictRawBand}
                      onChange={(e) => setStrictRawBand(e.target.checked)}
                      style={{ accentColor: 'var(--ink)' }}
                    />
                    跳过前 {rankMin - 1}
                  </label>
                  <span className="tag tag-ochre tag-mono">预估 ≈ ${estMinCost}–${estMaxCost}</span>
                </div>
              </div>

              <div className="markets-grid">
                {filteredMarkets.map((m) => {
                  const checked = selectedMarkets.includes(m.code);
                  const isWsActive = workspaceMarkets.includes(m.code);
                  return (
                    <button
                      key={m.code}
                      type="button"
                      onClick={() => toggleMarket(m.code)}
                      title={`${m.name_zh} (${m.name_en}) · 搜索词: ${m.pod_keywords[0]}`}
                      className={`market-tile${checked ? ' selected' : ''}`}
                    >
                      {isWsActive && <span className="ws-dot" title="已激活的目标市场" />}
                      <span className="mt-name">{m.name_zh} {m.code}</span>
                      <span className="mt-meta">榜内 {m.ranked_brands} · 库内 {m.total_brands}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          </div>
        )}

        {activeSection === 'logs' && (
          <div className="hub-section">
            <section className="logs-panel">
              <div className="logs-head">
                <h2><Pulse size={15} style={{ color: 'var(--pine-text)' }} /> 最近数据源运行流水</h2>
                <button
                  type="button"
                  onClick={() => {
                    invalidateCache('source-hub');
                    void load(true);
                  }}
                  className="ghost-btn"
                >
                  <ArrowsClockwise size={12} className={refreshingHub ? 'spinning' : ''} /> 刷新
                </button>
              </div>
              <div className="logs-body">
                {runs.length === 0 ? (
                  <p className="supply-muted">暂无同步记录，切换到「找决策人」或「找海外品牌」点击任意数据源的「立即运行」即可开始。</p>
                ) : (
                  <div className="table-scroll">
                    <table className="ledger-table">
                      <thead>
                        <tr>
                          <th>数据渠道</th>
                          <th>触发方式</th>
                          <th>状态</th>
                          <th>执行结果</th>
                          <th>开始时间</th>
                        </tr>
                      </thead>
                      <tbody>
                        {runs.slice(0, 20).map((r) => {
                          const st = formatRunStatusZh(r.status);
                          const tone = r.status === 'SUCCEEDED' ? 'tag-pine' : r.status === 'FAILED' ? 'tag-vermilion' : 'tag-ochre';
                          return (
                            <tr key={r.id}>
                              <td><div className="sku-title">{getConnectorLabel(r.connector_type)}</div></td>
                              <td style={{ color: 'var(--muted)' }}>{formatTriggerModeZh(r.trigger_mode)}</td>
                              <td><span className={`tag ${tone}`}>{st.label}</span></td>
                              <td style={{ color: 'var(--muted)', maxWidth: 380 }}>{formatMetricsZh(r.metrics, r.error_message)}</td>
                              <td className="mono" style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                                {new Date(r.started_at).toLocaleString('zh-CN')}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
export default SourceHub;
