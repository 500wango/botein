import { lazy, startTransition, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ChartBar } from '@phosphor-icons/react/ChartBar';
import { CheckCircle } from '@phosphor-icons/react/CheckCircle';
import { Command } from '@phosphor-icons/react/Command';
import { Database } from '@phosphor-icons/react/Database';
import { Factory } from '@phosphor-icons/react/Factory';
import { Keyboard } from '@phosphor-icons/react/Keyboard';
import { Lightning } from '@phosphor-icons/react/Lightning';
import { Target } from '@phosphor-icons/react/Target';
import { WarningCircle } from '@phosphor-icons/react/WarningCircle';
import { X } from '@phosphor-icons/react/X';
import { api, type OpportunityListItem, type SessionState } from './api';
import { CommandPalette, type TabView } from './components/CommandPalette';
import OpportunityDossier from './components/OpportunityDossier';
import { ShortcutsModal } from './components/ShortcutsModal';
import { invalidateCache } from './lib/cache';
import { initialSession } from './lib/inbox';

const loadAuthGate = () => import('./components/AuthGate');
const loadSourceHub = () => import('./components/SourceHub');
const loadFactoryTwin = () => import('./components/FactoryTwin');
const loadPipelineAnalytics = () => import('./components/PipelineAnalytics');

const AuthGate = lazy(loadAuthGate);
const SourceHub = lazy(loadSourceHub);
const FactoryTwin = lazy(loadFactoryTwin);
const PipelineAnalytics = lazy(loadPipelineAnalytics);

const PRELOADERS: Partial<Record<TabView, () => Promise<unknown>>> = {
  sources: loadSourceHub,
  factory: loadFactoryTwin,
  pipeline: loadPipelineAnalytics,
};

const NAV: Array<{ id: TabView; label: string; keyHint: string; icon: typeof Target }> = [
  { id: 'battlecards', label: '档案', keyHint: '1', icon: Target },
  { id: 'sources', label: '数据源', keyHint: '2', icon: Database },
  { id: 'factory', label: '工厂', keyHint: '3', icon: Factory },
  { id: 'pipeline', label: '归因', keyHint: '4', icon: ChartBar },
];

const VALID_TABS = new Set<TabView>(['battlecards', 'sources', 'factory', 'pipeline']);

function readInitialTab(): TabView {
  const hash = window.location.hash.replace(/^#/, '') as TabView;
  return VALID_TABS.has(hash) ? hash : 'battlecards';
}

interface ToastMessage {
  id: number;
  msg: string;
  isErr: boolean;
}

function AppBootSkeleton() {
  return (
    <div className="sk-boot-shell" aria-busy="true" aria-label="正在启动 Botein">
      <div className="sk-boot-rail">
        <div className="sk" style={{ width: 34, height: 34, borderRadius: 8 }} />
        <div style={{ height: 14 }} />
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="sk" style={{ width: 46, height: 46, borderRadius: 10 }} />
        ))}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <div style={{ height: 60, padding: '10px 24px', background: 'var(--paper)', borderBottom: '1px solid var(--rule)', display: 'flex', alignItems: 'center', gap: 14 }}>
          <div className="sk" style={{ width: 'min(520px, 60%)', height: 38, borderRadius: 10 }} />
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 12 }}>
            <div className="sk" style={{ width: 110, height: 18 }} />
            <div className="sk" style={{ width: 96, height: 18 }} />
          </div>
        </div>
        <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '344px 1fr', minHeight: 0 }}>
          <div style={{ background: 'var(--paper)', borderRight: '1px solid var(--rule)' }}>
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="sk-queue-row">
                <div className="sk-row-flex">
                  <div className="sk" style={{ width: '54%', height: 18 }} />
                  <div className="sk" style={{ width: 32, height: 22 }} />
                </div>
                <div className="sk" style={{ width: '92%', height: 13 }} />
                <div className="sk" style={{ width: '68%', height: 13 }} />
              </div>
            ))}
          </div>
          <div className="sk-dossier">
            <div className="sk" style={{ width: 220, height: 14 }} />
            <div className="sk" style={{ width: '48%', height: 42, borderRadius: 8 }} />
            <div className="sk" style={{ width: '78%', height: 18 }} />
            <div className="sk" style={{ width: '64%', height: 18 }} />
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 14, marginTop: 8 }}>
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="sk" style={{ height: 52, borderRadius: 7 }} />
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ViewLoadingFallback() {
  return (
    <div className="page-view">
      <div className="page-inner" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <div className="sk" style={{ width: 180, height: 30, borderRadius: 7 }} />
        <div className="sk" style={{ width: 320, height: 14 }} />
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 16, marginTop: 10 }}>
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="sk" style={{ height: 84, borderRadius: 8 }} />
          ))}
        </div>
        <div className="sk" style={{ height: 220, borderRadius: 10, marginTop: 6 }} />
      </div>
    </div>
  );
}

export function App() {
  const [session, setSession] = useState<SessionState | null>(null);
  const [activeTab, setActiveTabState] = useState<TabView>(readInitialTab);
  const [selectedOppId, setSelectedOppId] = useState<string | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [paletteOpps, setPaletteOpps] = useState<OpportunityListItem[]>([]);

  const [deepDiveInput, setDeepDiveInput] = useState('');
  const [deepDiving, setDeepDiving] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const toastIdRef = useRef(0);
  const toastTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  const deepDiveInputRef = useRef<HTMLInputElement>(null);

  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((cur) => cur.filter((t) => t.id !== id));
  }, []);

  const showToast = useCallback(
    (msg: string, isErr = false) => {
      const id = ++toastIdRef.current;
      setToasts((cur) => [...cur.slice(-2), { id, msg, isErr }]);
      const timer = setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((cur) => cur.filter((t) => t.id !== id));
      }, isErr ? 6500 : 4800);
      toastTimersRef.current.set(id, timer);
    },
    [],
  );

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const setActiveTab = useCallback((tab: TabView) => {
    startTransition(() => setActiveTabState(tab));
    if (window.location.hash !== `#${tab}`) {
      window.history.replaceState(null, '', `#${tab}`);
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const hash = window.location.hash.replace(/^#/, '') as TabView;
      if (VALID_TABS.has(hash)) setActiveTabState(hash);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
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
    void initialSession.then(setSession);
  }, []);

  // Global keyboard shortcuts (⌘K, ?, 1–4)
  useEffect(() => {
    if (!session?.authenticated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShortcutsOpen(false);
        setPaletteOpen((v) => !v);
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const editable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable;
      if (editable || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setPaletteOpen(false);
        setShortcutsOpen((v) => !v);
      } else if (e.key === '1') {
        setActiveTab('battlecards');
      } else if (e.key === '2') {
        setActiveTab('sources');
      } else if (e.key === '3') {
        setActiveTab('factory');
      } else if (e.key === '4') {
        setActiveTab('pipeline');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [session?.authenticated, setActiveTab]);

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
      invalidateCache();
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
    invalidateCache();
    setPaletteOpps([]);
    setSelectedOppId(null);
    await loadSession();
  }

  const jumpToSources = useCallback(() => setActiveTab('sources'), [setActiveTab]);

  const handleRefreshAll = useCallback(() => {
    invalidateCache();
    setRefreshSignal((n) => n + 1);
    void loadSession();
    showToast('已刷新工作台缓存与最新数据');
  }, [loadSession, showToast]);

  if (!session) {
    return <AppBootSkeleton />;
  }

  if (!session.authenticated) {
    return (
      <Suspense fallback={<AppBootSkeleton />}>
        <AuthGate needsSetup={session.needsSetup} onAuthenticated={loadSession} />
      </Suspense>
    );
  }

  const workspace = session.workspace;
  const spent = workspace?.spent_this_month_usd ?? 0;
  const limit = workspace?.monthly_api_budget_usd ?? 0;
  const now = new Date();
  const formattedDate = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const initial = (session.user?.displayName || session.user?.username || 'L').trim().slice(0, 1).toUpperCase();

  return (
    <div className="app-shell">
      <nav className="app-rail" aria-label="主导航">
        <button
          type="button"
          className="rail-logo"
          title="Botein · 返回商机档案台"
          onClick={() => setActiveTab('battlecards')}
        >
          <b>b</b>
          <i />
        </button>
        <div className="rail-nav">
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                title={`${item.label} (快捷键 ${item.keyHint})`}
                onMouseEnter={() => void PRELOADERS[item.id]?.()}
                onFocus={() => void PRELOADERS[item.id]?.()}
                onClick={() => setActiveTab(item.id)}
                className={`rnav${active ? ' active' : ''}`}
              >
                <Icon size={18} weight={active ? 'fill' : 'regular'} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
        <div className="rail-bottom">
          <button
            type="button"
            className="rail-help-btn"
            onClick={() => setShortcutsOpen(true)}
            title="键盘快捷键 (?)"
            aria-label="键盘快捷键"
          >
            <Keyboard size={16} />
          </button>
          <button
            type="button"
            className="rail-user"
            onClick={handleLogout}
            title={`退出登录 · ${session.user?.displayName || session.user?.username || ''}`}
            aria-label="退出登录"
          >
            {initial}
          </button>
        </div>
      </nav>

      <div className="app-stage">
        <header className="app-topbar">
          <form className={`cmd${deepDiving ? ' is-busy' : ''}`} onSubmit={handleInstantDeepDive}>
            <Lightning size={16} weight="fill" aria-hidden="true" />
            <input
              ref={deepDiveInputRef}
              type="text"
              value={deepDiveInput}
              onChange={(e) => setDeepDiveInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') (e.target as HTMLInputElement).blur();
              }}
              placeholder="输入官网域名、Amazon 链接或品牌名，60 秒生成档案"
              aria-label="即时深挖目标"
            />
            <button type="submit" disabled={deepDiving || !deepDiveInput.trim()}>
              {deepDiving ? '深挖中…' : '开始深挖'}
            </button>
          </form>

          <button
            type="button"
            className="cmd-palette-trigger"
            onClick={() => setPaletteOpen(true)}
            title="打开全局命令面板 (⌘K / Ctrl+K)"
            aria-label="打开命令面板"
          >
            <Command size={13} />
            <span className="hide-md">快速跳转</span>
            <kbd className="kbd">⌘K</kbd>
          </button>

          <div className="top-stats">
            <span className="top-stat hide-md">
              <i className="dot tone-pine" />
              <span>{workspace?.name || 'LANCCO'}</span>
            </span>
            <span className="top-stat hide-md">
              本月预算 <b className="mono">${spent.toFixed(2)}</b>
              <span className="mono">/ ${limit.toFixed(0)}</span>
            </span>
            <span className="top-date hide-md">{formattedDate}</span>
          </div>
        </header>

        <main className={`app-view${activeTab === 'battlecards' ? ' app-view-desk' : ''}`}>
          <Suspense fallback={<ViewLoadingFallback />}>
            {activeTab === 'battlecards' && (
              <OpportunityDossier
                selectedOppId={selectedOppId}
                onSelectOpp={setSelectedOppId}
                refreshSignal={refreshSignal}
                onToast={showToast}
                onJumpSources={jumpToSources}
                onItemsLoaded={setPaletteOpps}
              />
            )}
            {activeTab === 'sources' && (
              <SourceHub
                onToast={showToast}
                onDataUpdated={() => {
                  invalidateCache();
                  setRefreshSignal((n) => n + 1);
                }}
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
          </Suspense>
        </main>
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        opportunities={paletteOpps}
        onSwitchTab={setActiveTab}
        onSelectOpp={setSelectedOppId}
        onFocusDeepDive={() => requestAnimationFrame(() => deepDiveInputRef.current?.focus())}
        onRefreshAll={handleRefreshAll}
        onOpenShortcuts={() => setShortcutsOpen(true)}
      />

      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      {toasts.length > 0 && (
        <div className="toast-stack" role="region" aria-label="系统通知">
          {toasts.map((t) => (
            <div key={t.id} className={`toast-item${t.isErr ? ' is-err' : ''}`} role="status" aria-live="polite">
              <span className="toast-icon" aria-hidden="true">
                {t.isErr ? <WarningCircle size={15} weight="fill" /> : <CheckCircle size={15} weight="fill" />}
              </span>
              <span className="toast-msg">{t.msg}</span>
              <button
                type="button"
                className="toast-close"
                onClick={() => dismissToast(t.id)}
                aria-label="关闭通知"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
export default App;
