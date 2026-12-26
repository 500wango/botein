import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowClockwise } from '@phosphor-icons/react/ArrowClockwise';
import { ChartBar } from '@phosphor-icons/react/ChartBar';
import { Database } from '@phosphor-icons/react/Database';
import { Factory } from '@phosphor-icons/react/Factory';
import { Keyboard } from '@phosphor-icons/react/Keyboard';
import { Lightning } from '@phosphor-icons/react/Lightning';
import { MagnifyingGlass } from '@phosphor-icons/react/MagnifyingGlass';
import { Target } from '@phosphor-icons/react/Target';
import type { OpportunityListItem } from '../api';

export type TabView = 'battlecards' | 'sources' | 'factory' | 'pipeline';

interface CommandItem {
  id: string;
  group: string;
  label: string;
  sub?: string;
  shortcut?: string;
  icon: typeof Target;
  keywords: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  opportunities: OpportunityListItem[];
  onSwitchTab: (tab: TabView) => void;
  onSelectOpp: (id: string) => void;
  onFocusDeepDive: () => void;
  onRefreshAll: () => void;
  onOpenShortcuts: () => void;
}

export function CommandPalette({
  open,
  onClose,
  opportunities,
  onSwitchTab,
  onSelectOpp,
  onFocusDeepDive,
  onRefreshAll,
  onOpenShortcuts,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    if (!open) return [];
    const base: CommandItem[] = [
      {
        id: 'nav-battlecards',
        group: '工作区导航',
        label: '前往商机档案台',
        sub: '队列、证据链与开发信',
        shortcut: '1',
        icon: Target,
        keywords: 'battlecards dossier 档案 商机 队列',
        run: () => onSwitchTab('battlecards'),
      },
      {
        id: 'nav-sources',
        group: '工作区导航',
        label: '前往数据源中心',
        sub: 'AIsa 钱包、多源采集与 63 国选榜',
        shortcut: '2',
        icon: Database,
        keywords: 'sources hub 数据源 采集 aisa 国家',
        run: () => onSwitchTab('sources'),
      },
      {
        id: 'nav-factory',
        group: '工作区导航',
        label: '前往工厂档案',
        sub: '产能、痛点方案卡与企业邮箱',
        shortcut: '3',
        icon: Factory,
        keywords: 'factory twin 工厂 方案卡 邮箱 smtp 密码 团队',
        run: () => onSwitchTab('factory'),
      },
      {
        id: 'nav-pipeline',
        group: '工作区导航',
        label: '前往转化与归因',
        sub: '销售漏斗、数据源 ROI 与黑名单',
        shortcut: '4',
        icon: ChartBar,
        keywords: 'pipeline analytics 归因 转化 漏斗 roi 黑名单',
        run: () => onSwitchTab('pipeline'),
      },
      {
        id: 'act-deepdive',
        group: '快捷操作',
        label: '60 秒即时深挖新品牌',
        sub: '聚焦顶部深挖输入框',
        icon: Lightning,
        keywords: 'deep dive 深挖 域名 amazon 品牌',
        run: onFocusDeepDive,
      },
      {
        id: 'act-refresh',
        group: '快捷操作',
        label: '强制刷新工作台数据',
        sub: '清除前端缓存并拉取最新状态',
        icon: ArrowClockwise,
        keywords: 'refresh reload 刷新 同步',
        run: onRefreshAll,
      },
      {
        id: 'act-shortcuts',
        group: '快捷操作',
        label: '查看全部键盘快捷键',
        shortcut: '?',
        icon: Keyboard,
        keywords: 'shortcuts keyboard help 快捷键 帮助',
        run: onOpenShortcuts,
      },
    ];

    const oppItems: CommandItem[] = opportunities.slice(0, 60).map((opp) => ({
      id: `opp-${opp.id}`,
      group: '商机档案直达',
      label: opp.brand_name,
      sub: `${opp.total_score} 分 · ${opp.normalized_domain || opp.hq_country || 'US'}`,
      icon: Target,
      keywords: `${opp.brand_name} ${opp.normalized_domain || ''} ${opp.why_now_summary || ''} ${opp.hq_country || ''}`,
      run: () => {
        onSelectOpp(opp.id);
        onSwitchTab('battlecards');
      },
    }));

    const q = query.trim().toLowerCase();
    const combined = q ? [...oppItems, ...base] : [...base, ...oppItems.slice(0, 6)];
    if (!q) return combined;
    return combined.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.sub && item.sub.toLowerCase().includes(q)) ||
        item.keywords.toLowerCase().includes(q),
    );
  }, [open, opportunities, query, onSwitchTab, onSelectOpp, onFocusDeepDive, onRefreshAll, onOpenShortcuts]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((i) => (items.length ? (i + 1) % items.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
      } else if (e.key === 'Enter' && items[activeIndex]) {
        e.preventDefault();
        items[activeIndex].run();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, items, activeIndex, onClose]);

  if (!open) return null;

  const grouped: Array<{ group: string; entries: Array<{ item: CommandItem; index: number }> }> = [];
  items.forEach((item, index) => {
    const last = grouped[grouped.length - 1];
    if (last && last.group === item.group) {
      last.entries.push({ item, index });
    } else {
      grouped.push({ group: item.group, entries: [{ item, index }] });
    }
  });

  return (
    <div className="modal-backdrop" onMouseDown={onClose} role="dialog" aria-modal="true" aria-label="快捷命令面板">
      <div className="palette-card" onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-input-row">
          <MagnifyingGlass size={16} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索商机品牌、切换页面或执行操作…"
            aria-label="命令面板搜索"
          />
          <span className="kbd">ESC</span>
        </div>

        <div className="palette-list" role="listbox">
          {items.length === 0 ? (
            <div className="empty-state" style={{ padding: '28px 16px' }}>
              没有匹配「{query}」的命令或商机
            </div>
          ) : (
            grouped.map((g) => (
              <div key={g.group}>
                <div className="palette-group-label">{g.group}</div>
                {g.entries.map(({ item, index }) => {
                  const Icon = item.icon;
                  const active = index === activeIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => {
                        item.run();
                        onClose();
                      }}
                      className={`palette-item${active ? ' is-active' : ''}`}
                    >
                      <span className="palette-item-left">
                        <Icon size={15} weight={active ? 'fill' : 'regular'} />
                        <span>{item.label}</span>
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        {item.sub && <span className="palette-item-sub">{item.sub}</span>}
                        {item.shortcut && <span className={`kbd${active ? ' kbd-dark' : ''}`}>{item.shortcut}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="palette-foot">
          <div className="palette-hints">
            <span><kbd className="kbd">↑</kbd><kbd className="kbd">↓</kbd> 选择</span>
            <span><kbd className="kbd">↵</kbd> 执行</span>
            <span><kbd className="kbd">ESC</kbd> 关闭</span>
          </div>
          <span className="mono">{items.length} 项</span>
        </div>
      </div>
    </div>
  );
}
