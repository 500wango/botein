import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ChartBar,
  Database,
  Factory,
  Lightning,
  Target,
} from '@phosphor-icons/react';
import { api, type SessionState } from './api';
import { AuthGate } from './components/AuthGate';
import { OpportunityDossier } from './components/OpportunityDossier';
import { FactoryTwin } from './components/FactoryTwin';
import { PipelineAnalytics } from './components/PipelineAnalytics';
import { SourceHub } from './components/SourceHub';

type TabView = 'battlecards' | 'sources' | 'factory' | 'pipeline';

const NAV: Array<{ id: TabView; label: string; icon: typeof Target }> = [
  { id: 'battlecards', label: '档案', icon: Target },
  { id: 'sources', label: '数据源', icon: Database },
  { id: 'factory', label: '工厂', icon: Factory },
  { id: 'pipeline', label: '归因', icon: ChartBar },
];

export function App() {
  const [session, setSession] = useState<SessionState | null>(null);
  const [activeTab, setActiveTab] = useState<TabView>('battlecards');
  const [selectedOppId, setSelectedOppId] = useState<string | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);

  const [deepDiveInput, setDeepDiveInput] = useState('');
  const [deepDiving, setDeepDiving] = useState(false);
  const [toast, setToast] = useState<{ msg: string; isErr: boolean } | null>(null);

  const showToast = useCallback((msg: string, isErr = false) => {
    setToast({ msg, isErr });
    setTimeout(() => {
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, 5200);
  }, []);

  const loadSession = useCallback(async () => {
    try {
      const s = await api<SessionState>('/auth/session');
      setSession(s);
    } catch {
      setSession({ authenticated: false, needsSetup: false });
    }
  }, []);

  useEffect(() => {
    loadSession();
  }, [loadSession]);

  async function handleInstantDeepDive(e: FormEvent) {
    e.preventDefault();
    const target = deepDiveInput.trim();
    if (!target) return;
    setDeepDiving(true);
    try {
      const res = await api<{
        opportunityId: string | null;
        brandName: string;
        icpSegment: string;
        excludedGiant: boolean;
        totalScore: number;
        steps: string[];
      }>('/deep-dive', {
        method: 'POST',
        body: JSON.stringify({ target }),
      });
      setDeepDiveInput('');
      setRefreshSignal((n) => n + 1);
      if (res.excludedGiant) {
        showToast(
          res.icpSegment === 'SELF_MANUFACTURER'
            ? `门禁已拦截：${res.brandName} 自有生产工厂/属于同业制造商，非代工买方`
            : `门禁已拦截：${res.brandName} 属于跨国日化巨头体系`,
          true,
        );
      } else if (res.opportunityId) {
        setSelectedOppId(res.opportunityId);
        setActiveTab('battlecards');
        showToast(`${res.brandName} 深挖完成 (评分 ${res.totalScore}/100)：${res.steps.slice(0, 2).join('；')}`);
      } else {
        showToast(`${res.brandName} 已入库观察`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '即时深挖失败', true);
    } finally {
      setDeepDiving(false);
    }
  }

  async function handleLogout() {
    await api('/auth/logout', { method: 'POST' });
    await loadSession();
  }

  if (!session) {
    return <div className="empty-state" style={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }}>正在启动 Botein…</div>;
  }

  if (!session.authenticated) {
    return <AuthGate needsSetup={session.needsSetup} onAuthenticated={loadSession} />;
  }

  const workspace = session.workspace;
  const spent = workspace?.spent_this_month_usd ?? 0;
  const limit = workspace?.monthly_api_budget_usd ?? 0;
  const today = new Date().toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
  const initial = (session.user?.displayName || session.user?.username || 'L').trim().slice(0, 1).toUpperCase();

  return (
    <div className="app-shell">
      <nav className="app-rail" aria-label="主导航">
        <div className="rail-logo" title="Botein">
          <b>b</b>
          <i />
        </div>
        <div className="rail-nav">
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setActiveTab(item.id)}
                className={`rnav${active ? ' active' : ''}`}
              >
                <Icon size={18} weight={active ? 'fill' : 'regular'} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="rail-user"
          onClick={handleLogout}
          title={`退出登录 · ${session.user?.displayName || session.user?.username || ''}`}
          aria-label="退出登录"
        >
          {initial}
        </button>
      </nav>

      <div className="app-stage">
        <header className="app-topbar">
          <form className="cmd" onSubmit={handleInstantDeepDive}>
            <Lightning size={16} weight="fill" aria-hidden="true" />
            <input
              type="text"
              value={deepDiveInput}
              onChange={(e) => setDeepDiveInput(e.target.value)}
              placeholder="输入官网域名、Amazon 链接或品牌名，60 秒生成档案"
              aria-label="即时深挖目标"
            />
            <button type="submit" disabled={deepDiving || !deepDiveInput.trim()}>
              {deepDiving ? '深挖中…' : '开始深挖'}
            </button>
          </form>
          <div className="top-stats">
            <span className="top-stat hide-md">
              <i className="dot tone-pine" />
              <span>{workspace?.name || 'LANCCO'}</span>
            </span>
            <span className="top-stat hide-md">
              本月预算 <b className="mono">${spent.toFixed(2)}</b>
              <span className="mono">/ ${limit.toFixed(0)}</span>
            </span>
            <span className="top-date hide-md">12-{today.slice(-2)}</span>
          </div>
        </header>

        <main className={`app-view${activeTab === 'battlecards' ? ' app-view-desk' : ''}`}>
          {activeTab === 'battlecards' && (
            <OpportunityDossier
              selectedOppId={selectedOppId}
              onSelectOpp={setSelectedOppId}
              refreshSignal={refreshSignal}
              onToast={showToast}
              onJumpSources={() => setActiveTab('sources')}
            />
          )}
          {activeTab === 'sources' && (
            <SourceHub
              onToast={showToast}
              onDataUpdated={() => setRefreshSignal((n) => n + 1)}
            />
          )}
          {activeTab === 'factory' && <FactoryTwin onToast={showToast} currentUser={session.user} />}
          {activeTab === 'pipeline' && (
            <PipelineAnalytics
              onToast={showToast}
              onOpenBattlecard={(id) => {
                setSelectedOppId(id);
                setActiveTab('battlecards');
              }}
            />
          )}
        </main>
      </div>

      {toast && (
        <div className="app-toast" role="status" aria-live="polite">
          <span style={{ color: toast.isErr ? '#F07146' : undefined }}>{toast.msg}</span>
        </div>
      )}
    </div>
  );
}
export default App;
