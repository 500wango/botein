import { useState, type FormEvent } from 'react';
import { ArrowUpRight } from '@phosphor-icons/react/ArrowUpRight';
import { Eye } from '@phosphor-icons/react/Eye';
import { EyeSlash } from '@phosphor-icons/react/EyeSlash';
import { ShieldCheck } from '@phosphor-icons/react/ShieldCheck';
import { api } from '../api';

interface AuthGateProps {
  needsSetup: boolean;
  onAuthenticated: () => void;
}

export function AuthGate({ needsSetup, onAuthenticated }: AuthGateProps) {
  const [username, setUsername] = useState(needsSetup ? 'owner' : '');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [displayName, setDisplayName] = useState('LANCCO 负责人');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (needsSetup) {
        await api('/auth/setup', {
          method: 'POST',
          body: JSON.stringify({ username, password, display_name: displayName, email }),
        });
      } else {
        await api('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password }),
        });
      }
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-shell">
      <section className="auth-left">
        <div className="auth-brand">
          <b>b<em /></b>
          <span>BOTEIN / 商机档案台</span>
        </div>

        <div className="auth-thesis">
          <h2>
            每一条商机，
            <br />
            都是一份有据可查的档案。
          </h2>
          <p>把官网货架、90 天差评、海关提单、高管邮箱与对治方案收进同一份卷宗。证据先于推销，判断先于触达。</p>
          <div className="auth-points">
            <span><i />多源证据链</span>
            <span><i />四维买方评分</span>
            <span><i />防幻觉开发信</span>
            <span><i />退信与回复回流</span>
          </div>
        </div>

        <div className="auth-footnote">LANCCO · 日化 OEM/ODM 出海开发工作台</div>
      </section>

      <section className="auth-right">
        <div className="auth-card">
          <div className="auth-eyebrow">
            <ShieldCheck size={14} weight="regular" />
            {needsSetup ? '首次启动初始化' : '工作区登录'}
          </div>
          <h1 className="auth-title">
            {needsSetup ? '初始化 LANCCO 商机档案台' : '进入商机档案台'}
          </h1>
          <p className="auth-sub">
            {needsSetup
              ? '设置负责人账号后，即可打开多源采集器与商机档案卷宗。'
              : '进入多源买方情报、证据链与开发信发送工作台。'}
          </p>

          <form onSubmit={handleSubmit} className="auth-form">
            <div>
              <label className="field-label" htmlFor="auth-username">登录账号</label>
              <input
                id="auth-username"
                type="text"
                required
                autoFocus
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="owner"
                className="field-input"
              />
            </div>

            {needsSetup && (
              <>
                <div>
                  <label className="field-label" htmlFor="auth-display">负责人称呼</label>
                  <input
                    id="auth-display"
                    type="text"
                    required
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    className="field-input"
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="auth-email">企业邮箱（可选）</label>
                  <input
                    id="auth-email"
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="export@lancco.com"
                    className="field-input"
                  />
                </div>
              </>
            )}

            <div>
              <label className="field-label" htmlFor="auth-password">
                {needsSetup ? '设置密码（至少 6 位）' : '登录密码'}
              </label>
              <div className="field-pwd-wrap">
                <input
                  id="auth-password"
                  type={showPwd ? 'text' : 'password'}
                  required
                  minLength={6}
                  autoComplete={needsSetup ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="field-input"
                />
                <button
                  type="button"
                  className="field-pwd-toggle"
                  onClick={() => setShowPwd((v) => !v)}
                  aria-label={showPwd ? '隐藏密码' : '显示密码'}
                  tabIndex={-1}
                >
                  {showPwd ? <EyeSlash size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            {error && (
              <div className="auth-error" role="alert">
                {error}
              </div>
            )}

            <button type="submit" disabled={busy} className="auth-submit">
              <span>{busy ? '正在进入…' : needsSetup ? '创建负责人并进入工作台' : '登录工作台'}</span>
              <span className="auth-submit-orb" aria-hidden="true">
                <ArrowUpRight size={16} weight="regular" />
              </span>
            </button>
          </form>
        </div>
      </section>
    </div>
  );
}
export default AuthGate;
