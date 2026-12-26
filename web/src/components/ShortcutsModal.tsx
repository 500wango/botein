import { useEffect } from 'react';
import { Keyboard } from '@phosphor-icons/react/Keyboard';
import { X } from '@phosphor-icons/react/X';

interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: Array<{ label: string; keys: string[] }> = [
  { label: '打开全局命令面板', keys: ['⌘', 'K'] },
  { label: '切换商机档案 / 数据源 / 工厂 / 归因', keys: ['1', '–', '4'] },
  { label: '下一条 / 上一条商机', keys: ['J', '/', 'K'] },
  { label: '聚焦商机队列搜索框', keys: ['/'] },
  { label: '切换 Email / LinkedIn 渠道', keys: ['E', '/', 'L'] },
  { label: '复制当前开发信草稿', keys: ['C'] },
  { label: '在编辑框内快捷发送/复制', keys: ['⌘', '↵'] },
  { label: '打开或关闭快捷键面板', keys: ['?'] },
];

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onMouseDown={onClose} role="dialog" aria-modal="true" aria-label="键盘快捷键说明">
      <div className="palette-card" style={{ maxWidth: 540 }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-input-row" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 14 }}>
            <Keyboard size={17} />
            <span>工作台键盘快捷键</span>
          </div>
          <button type="button" onClick={onClose} className="btn-ghost btn-xs" aria-label="关闭">
            <X size={14} />
          </button>
        </div>

        <div className="shortcuts-grid">
          {SHORTCUTS.map((s) => (
            <div key={s.label} className="shortcut-row">
              <span>{s.label}</span>
              <span className="shortcut-keys">
                {s.keys.map((k, idx) =>
                  k === '/' || k === '–' ? (
                    <span key={idx} style={{ color: 'var(--faint)', fontSize: 11 }}>{k}</span>
                  ) : (
                    <kbd key={idx} className="kbd">{k}</kbd>
                  ),
                )}
              </span>
            </div>
          ))}
        </div>

        <div className="palette-foot">
          <span>在输入框内打字时单键快捷键会自动暂停，避免误触</span>
          <kbd className="kbd">ESC</kbd>
        </div>
      </div>
    </div>
  );
}
