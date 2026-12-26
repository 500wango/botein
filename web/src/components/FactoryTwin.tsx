import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowsClockwise } from '@phosphor-icons/react/ArrowsClockwise';
import { EnvelopeSimple } from '@phosphor-icons/react/EnvelopeSimple';
import { Key } from '@phosphor-icons/react/Key';
import { Plus } from '@phosphor-icons/react/Plus';
import { ShieldCheck } from '@phosphor-icons/react/ShieldCheck';
import { Trash } from '@phosphor-icons/react/Trash';
import { UsersThree } from '@phosphor-icons/react/UsersThree';
import { api, CATEGORY_ZH, COUNTRY_META, type SessionState, type SolutionCard } from '../api';
import { fetchCached, getCached, invalidateCache } from '../lib/cache';

interface FactoryTwinProps {
  onToast: (msg: string, isErr?: boolean) => void;
  currentUser?: SessionState['user'];
}

interface WorkspaceUserView {
  id: string;
  username: string;
  display_name: string;
  email: string;
  role: 'OWNER' | 'MEMBER';
  status: 'ACTIVE' | 'DISABLED';
  created_at: string;
}

interface FactoryProfile {
  factory_name: string;
  website: string;
  monthly_capacity_units: number;
  supported_markets: string[];
  prohibited_markets: string[];
  supported_categories: string[];
  certifications: Array<{ name: string; cert_no?: string; expires_at?: string; verified?: boolean }>;
  core_advantages: string;
}

interface MailboxView {
  id: string;
  sender_name: string;
  sender_email: string;
  smtp_host: string;
  smtp_port: number;
  imap_host: string;
  daily_send_limit?: number;
  last_status: string;
  last_checked_at: string | null;
}

interface FactoryCacheData {
  profile: FactoryProfile;
  solution_cards: SolutionCard[];
  mailboxes: MailboxView[];
  members: WorkspaceUserView[];
}

export function FactoryTwin({ onToast, currentUser }: FactoryTwinProps) {
  const isOwner = currentUser?.role === 'OWNER';
  const cacheKey = `factory-twin:${isOwner ? 'owner' : 'member'}`;
  const cached = getCached<FactoryCacheData>(cacheKey);

  const [profile, setProfile] = useState<FactoryProfile | null>(cached?.profile || null);
  const [savedProfileSnap, setSavedProfileSnap] = useState<string>(cached?.profile ? JSON.stringify(cached.profile) : '');
  const [savingFactory, setSavingFactory] = useState(false);
  const [cards, setCards] = useState<SolutionCard[]>(cached?.solution_cards || []);
  const [confirmDeleteCardId, setConfirmDeleteCardId] = useState<string | null>(null);
  const [mailboxes, setMailboxes] = useState<MailboxView[]>(cached?.mailboxes || []);
  const [members, setMembers] = useState<WorkspaceUserView[]>(cached?.members || []);
  const formRef = useRef<HTMLFormElement>(null);
  const [newMember, setNewMember] = useState({
    username: '',
    display_name: '',
    email: '',
    password: '',
    role: 'MEMBER' as 'MEMBER' | 'OWNER',
  });
  const [busyMember, setBusyMember] = useState(false);
  const [resetUserId, setResetUserId] = useState<string | null>(null);
  const [resetPwd, setResetPwd] = useState('');
  const [pwdForm, setPwdForm] = useState({ current_password: '', new_password: '', confirm_password: '' });
  const [busyPwd, setBusyPwd] = useState(false);

  const [newCard, setNewCard] = useState({
    title: '',
    english_pitch_hook: '',
    moq_quantity: 20000,
    moq_unit: 'pods',
    lead_time_days: '25-30 days',
    target_categories: ['LAUNDRY_PODS'],
  });

  const [mbForm, setMbForm] = useState({
    sender_name: 'LANCCO Export Team',
    sender_email: '',
    smtp_host: 'smtp.exmail.qq.com',
    smtp_port: 465,
    smtp_user: '',
    smtp_pass: '',
    imap_host: 'imap.exmail.qq.com',
    imap_port: 993,
    daily_send_limit: 40,
  });
  const [busyMail, setBusyMail] = useState(false);

  const load = useCallback(async (force = false) => {
    try {
      const data = await fetchCached<FactoryCacheData>(
        cacheKey,
        async () => {
          const [fRes, mRes, uRes] = await Promise.all([
            api<{ profile: FactoryProfile; solution_cards: SolutionCard[] }>('/factory'),
            api<{ items: MailboxView[] }>('/mailboxes'),
            isOwner ? api<{ items: WorkspaceUserView[] }>('/users').catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
          ]);
          return {
            profile: fRes.profile,
            solution_cards: fRes.solution_cards,
            mailboxes: mRes.items,
            members: uRes.items,
          };
        },
        { force, staleTimeMs: 20_000 },
      );
      setProfile(data.profile);
      setSavedProfileSnap(JSON.stringify(data.profile));
      setCards(data.solution_cards);
      setMailboxes(data.mailboxes);
      setMembers(data.members);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载工厂档案失败', true);
    }
  }, [cacheKey, isOwner, onToast]);

  useEffect(() => {
    void load(false);
  }, [load]);

  const isDirty = useMemo(
    () => Boolean(profile && savedProfileSnap && JSON.stringify(profile) !== savedProfileSnap),
    [profile, savedProfileSnap],
  );

  // Cmd/Ctrl + S quick save when dirty
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (isDirty && !savingFactory) formRef.current?.requestSubmit();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isDirty, savingFactory]);

  async function handleSaveFactory(e: FormEvent) {
    e.preventDefault();
    if (!profile) return;
    setSavingFactory(true);
    try {
      await api('/factory', { method: 'PUT', body: JSON.stringify(profile) });
      setSavedProfileSnap(JSON.stringify(profile));
      invalidateCache('factory-twin');
      onToast('工厂基础档案与合规证书已更新');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存失败', true);
    } finally {
      setSavingFactory(false);
    }
  }

  async function handleAddCard(e: FormEvent) {
    e.preventDefault();
    try {
      await api('/solution-cards', { method: 'POST', body: JSON.stringify(newCard) });
      setNewCard({
        title: '',
        english_pitch_hook: '',
        moq_quantity: 20000,
        moq_unit: 'pods',
        lead_time_days: '25-30 days',
        target_categories: ['LAUNDRY_PODS'],
      });
      invalidateCache('factory-twin');
      await load(true);
      onToast('已新增痛点对治方案卡');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建方案卡失败', true);
    }
  }

  async function handleDeleteCard(id: string) {
    try {
      await api(`/solution-cards/${id}`, { method: 'DELETE' });
      setConfirmDeleteCardId(null);
      invalidateCache('factory-twin');
      await load(true);
      onToast('已删除方案卡');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '删除失败', true);
    }
  }

  async function handleSaveMailbox(e: FormEvent) {
    e.preventDefault();
    setBusyMail(true);
    try {
      const res = await api<{ status: string; error?: string }>('/mailboxes', {
        method: 'POST',
        body: JSON.stringify({ ...mbForm, smtp_secure: true, imap_secure: true }),
      });
      invalidateCache('factory-twin');
      await load(true);
      if (res.status === 'VERIFIED') onToast('企业邮箱 SMTP 验证通过，可在客户档案直接一键发送');
      else onToast(`邮箱已保存但连接校验异常: ${res.error || res.status}`, true);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存邮箱失败', true);
    } finally {
      setBusyMail(false);
    }
  }

  async function handlePollImap() {
    setBusyMail(true);
    try {
      const res = await api<{ checkedMailboxes: number; bouncesDetected: number; repliesDetected: number }>('/mailboxes/poll', {
        method: 'POST',
      });
      onToast(`IMAP 扫描完成：检查 ${res.checkedMailboxes} 个邮箱，捕获退信 ${res.bouncesDetected} 封，客户回复 ${res.repliesDetected} 封`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'IMAP 扫描失败', true);
    } finally {
      setBusyMail(false);
    }
  }

  async function handleChangePassword(e: FormEvent) {
    e.preventDefault();
    if (pwdForm.new_password.length < 8) {
      onToast('新密码长度至少为 8 位', true);
      return;
    }
    if (pwdForm.new_password !== pwdForm.confirm_password) {
      onToast('两次输入的新密码不一致', true);
      return;
    }
    setBusyPwd(true);
    try {
      await api('/auth/password', {
        method: 'POST',
        body: JSON.stringify({
          current_password: pwdForm.current_password,
          new_password: pwdForm.new_password,
        }),
      });
      setPwdForm({ current_password: '', new_password: '', confirm_password: '' });
      onToast('密码已修改，其他设备会话已自动下线');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '修改密码失败', true);
    } finally {
      setBusyPwd(false);
    }
  }

  async function handleCreateMember(e: FormEvent) {
    e.preventDefault();
    setBusyMember(true);
    try {
      await api('/users', {
        method: 'POST',
        body: JSON.stringify(newMember),
      });
      setNewMember({ username: '', display_name: '', email: '', password: '', role: 'MEMBER' });
      await load();
      onToast('已创建团队成员账号');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建成员失败', true);
    } finally {
      setBusyMember(false);
    }
  }

  async function handleUpdateMember(
    userId: string,
    payload: { status?: 'ACTIVE' | 'DISABLED'; role?: 'OWNER' | 'MEMBER'; new_password?: string },
    successMsg: string,
  ) {
    setBusyMember(true);
    try {
      await api(`/users/${userId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      setResetUserId(null);
      setResetPwd('');
      await load();
      onToast(successMsg);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新成员失败', true);
    } finally {
      setBusyMember(false);
    }
  }

  if (!profile) {
    return (
      <div className="page-view">
        <div className="page-inner" aria-busy="true" aria-label="正在加载工厂档案">
          <div className="page-head">
            <div>
              <h1>工厂档案</h1>
              <div className="page-sub">产能、认证与痛点对治方案是开发信的底气来源</div>
            </div>
          </div>
          <div className="fac-grid">
            <div className="fac-left">
              <div className="sk" style={{ width: '70%', height: 42, borderRadius: 8 }} />
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 14 }}>
                {[0, 1, 2].map((i) => (
                  <div key={i} className="sk" style={{ height: 56, borderRadius: 7 }} />
                ))}
              </div>
              <div className="sk" style={{ height: 110, borderRadius: 8 }} />
              <div className="sk" style={{ height: 140, borderRadius: 8 }} />
            </div>
            <div className="fac-side">
              <div className="sk" style={{ height: 220, borderRadius: 10 }} />
              <div className="sk" style={{ height: 220, borderRadius: 10 }} />
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page-view">
      <div className="page-inner">
        <div className="page-head">
          <div>
            <h1>工厂档案</h1>
            <div className="page-sub">产能、认证与痛点对治方案是开发信的底气来源</div>
          </div>
          <div className="page-actions">
            {isDirty && <span className="tag tag-ochre">有未保存修改</span>}
            <button
              type="submit"
              form="factory-form"
              disabled={savingFactory}
              className={`${isDirty ? 'btn-send' : 'btn-ink'} btn-sm`}
            >
              {savingFactory ? '保存中…' : isDirty ? '保存修改 · ⌘S' : '保存工厂档案'}
            </button>
          </div>
        </div>

        <div className="fac-grid">
          <div className="fac-left">
            <form ref={formRef} id="factory-form" onSubmit={handleSaveFactory} className="fac-left" style={{ gap: 18 }}>
              <section>
                <input
                  className={`fac-name-input${profile.factory_name.length > 22 ? ' is-long' : ''}`}
                  value={profile.factory_name}
                  onChange={(e) => setProfile({ ...profile, factory_name: e.target.value })}
                  aria-label="工厂主体名称"
                />
                <div className="fac-sub">
                  佛山 · 日化 OEM / ODM 工厂 · 支持洗衣凝珠 / 洗碗块 / 留香珠 / 洗衣片
                </div>

                <div className="spec-grid">
                  <div className="spec">
                    <div className="spec-label">官网</div>
                    <input
                      className="spec-input"
                      style={{ fontSize: 13, fontWeight: 500, letterSpacing: 0 }}
                      value={profile.website}
                      onChange={(e) => setProfile({ ...profile, website: e.target.value })}
                      aria-label="工厂官网"
                    />
                  </div>
                  <div className="spec">
                    <div className="spec-label">月产能 (粒/片)</div>
                    <input
                      type="number"
                      className="spec-input"
                      value={profile.monthly_capacity_units}
                      onChange={(e) => setProfile({ ...profile, monthly_capacity_units: Number(e.target.value) })}
                      aria-label="月产能"
                    />
                  </div>
                  <div className="spec">
                    <div className="spec-label">目标市场</div>
                    <div className="spec-value" style={{ fontSize: 16, fontWeight: 700, letterSpacing: '-0.02em', paddingTop: 2 }}>
                      {(profile.supported_markets || []).length} <small style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--muted)', letterSpacing: 0 }}>个国家</small>
                    </div>
                  </div>
                </div>

                <div className="field-group" style={{ marginTop: 16 }}>
                  <label className="field-label" htmlFor="factory-advantages">
                    核心制造优势说明（仅供草稿生成安全引用）
                  </label>
                  <textarea
                    id="factory-advantages"
                    rows={3}
                    value={profile.core_advantages}
                    onChange={(e) => setProfile({ ...profile, core_advantages: e.target.value })}
                    className="field-textarea"
                  />
                </div>

                <div className="field-group" style={{ marginTop: 14 }}>
                  <label className="field-label">
                    工厂支持出口目标市场（已激活市场在评分中免降权，同步联动聚榜引擎）
                  </label>
                  <div className="market-toggle-wrap">
                    <div className="market-toggle-grid">
                      {Object.entries(COUNTRY_META)
                        .filter(([code]) => code !== 'NZ')
                        .map(([code, meta]) => {
                          const active = (profile.supported_markets || []).includes(code);
                          return (
                            <button
                              key={code}
                              type="button"
                              title={`${meta.nameZh} (${code})`}
                              onClick={() => {
                                const cur = profile.supported_markets || [];
                                const next = active ? cur.filter((c) => c !== code) : [...cur, code];
                                if (next.length > 0) setProfile({ ...profile, supported_markets: next });
                              }}
                              className={`market-toggle${active ? ' active' : ''}`}
                            >
                              {meta.nameZh} {code}
                            </button>
                          );
                        })}
                    </div>
                  </div>
                </div>

                <div className="field-group" style={{ marginTop: 18 }}>
                  <label className="field-label">有效合规认证（未过期才允许写入英文开发信）</label>
                  <div>
                    {profile.certifications.length === 0 ? (
                      <p className="supply-muted" style={{ margin: 0 }}>暂无认证记录。</p>
                    ) : (
                      profile.certifications.map((c, idx) => (
                        <div key={idx} className="cert-row">
                          <b>
                            <ShieldCheck size={13} weight="fill" />
                            {c.name}
                          </b>
                          <span>
                            {c.cert_no} · 有效期至 {c.expires_at || '长期'}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>

                <div style={{ marginTop: 16 }}>
                  <button type="submit" className="btn-ink btn-sm">保存工厂档案</button>
                </div>
              </section>
            </form>
          </div>

          <aside className="fac-side">
            <section>
              <div className="sec-head">
                <h2 className="sec-title">痛点对治方案</h2>
                <span className="sec-meta">{cards.length} 张方案 · 自动配对买家痛点</span>
              </div>
              <div className="solutions-list">
                {cards.length === 0 ? (
                  <p className="supply-muted">暂无方案卡，可在下方新增。</p>
                ) : (
                  cards.map((card) => (
                    <div key={card.id} className="solution-row">
                      <div className="solution-main">
                        <div className="solution-title">
                          <span>{card.title}</span>
                          <span className="solution-meta">
                            MOQ {card.moq_quantity.toLocaleString()} {card.moq_unit} · {card.lead_time_days}
                          </span>
                        </div>
                        <p className="solution-hook">“{card.english_pitch_hook}”</p>
                        <div className="solution-tags">
                          {card.target_categories.map((cat) => (
                            <span key={cat} className="tag">{CATEGORY_ZH[cat] || cat}</span>
                          ))}
                        </div>
                      </div>
                      {confirmDeleteCardId === card.id ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flex: '0 0 auto' }}>
                          <button
                            type="button"
                            onClick={() => handleDeleteCard(card.id)}
                            className="btn-send btn-xs"
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteCardId(null)}
                            className="btn-outline btn-xs"
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteCardId(card.id)}
                          className="trash-btn"
                          title="删除方案卡"
                          aria-label={`删除方案卡 ${card.title}`}
                        >
                          <Trash size={14} />
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>

              <form onSubmit={handleAddCard} className="add-form" style={{ marginTop: 12 }}>
                <div className="add-form-title">新增自定义方案卡</div>
                <div className="add-form-row">
                  <input
                    required
                    placeholder="方案卡中文名称 (如 环保可堆肥盒装凝珠)"
                    value={newCard.title}
                    onChange={(e) => setNewCard({ ...newCard, title: e.target.value })}
                    className="field-input"
                  />
                  <input
                    required
                    placeholder="英文破冰卖点短语 (用于嵌入开发信)"
                    value={newCard.english_pitch_hook}
                    onChange={(e) => setNewCard({ ...newCard, english_pitch_hook: e.target.value })}
                    className="field-input"
                  />
                </div>
                <div className="add-form-row">
                  <input
                    type="number"
                    aria-label="起订量"
                    value={newCard.moq_quantity}
                    onChange={(e) => setNewCard({ ...newCard, moq_quantity: Number(e.target.value) })}
                    className="field-input narrow"
                  />
                  <input
                    aria-label="起订量单位"
                    value={newCard.moq_unit}
                    onChange={(e) => setNewCard({ ...newCard, moq_unit: e.target.value })}
                    placeholder="单位 (pods)"
                    className="field-input narrow"
                  />
                  <input
                    aria-label="交期"
                    value={newCard.lead_time_days}
                    onChange={(e) => setNewCard({ ...newCard, lead_time_days: e.target.value })}
                    placeholder="交期"
                    className="field-input narrow"
                  />
                  <button type="submit" className="btn-ink btn-sm">
                    <Plus size={13} /> 添加方案卡
                  </button>
                </div>
              </form>
            </section>

            <section>
              <div className="panel">
                <div className="panel-head">
                  <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <EnvelopeSimple size={15} style={{ color: 'var(--pine-text)' }} />
                    企业邮箱直发与退信 / 回复捕获
                  </h3>
                  <button
                    type="button"
                    disabled={busyMail}
                    onClick={handlePollImap}
                    className="btn-outline btn-xs"
                  >
                    <ArrowsClockwise size={12} className={busyMail ? 'spinning' : ''} /> 扫描回复与退信
                  </button>
                </div>
                <div className="panel-body">
                  {mailboxes.length > 0 && (
                    <div style={{ marginBottom: 10 }}>
                      {mailboxes.map((mb) => (
                        <div key={mb.id} className="mailbox-row">
                          <div>
                            <b>{mb.sender_name}</b> &lt;{mb.sender_email}&gt;
                            <div className="mb-meta">
                              {mb.smtp_host}:{mb.smtp_port} · 日上限 {mb.daily_send_limit ?? 40} 封
                            </div>
                          </div>
                          <span className={`tag ${mb.last_status === 'VERIFIED' ? 'tag-pine' : 'tag-vermilion'}`}>
                            <i className="dot" />{mb.last_status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  <form onSubmit={handleSaveMailbox} className="mailbox-form">
                    <input
                      required
                      placeholder="发件人展示名 (如 Maya · LANCCO)"
                      value={mbForm.sender_name}
                      onChange={(e) => setMbForm({ ...mbForm, sender_name: e.target.value })}
                      className="field-input"
                    />
                    <input
                      required
                      type="email"
                      placeholder="发件企业邮箱 *"
                      value={mbForm.sender_email}
                      onChange={(e) => setMbForm({ ...mbForm, sender_email: e.target.value, smtp_user: e.target.value })}
                      className="field-input"
                    />
                    <input
                      required
                      placeholder="SMTP 服务器 (如 smtp.exmail.qq.com)"
                      value={mbForm.smtp_host}
                      onChange={(e) => setMbForm({ ...mbForm, smtp_host: e.target.value })}
                      className="field-input"
                    />
                    <input
                      placeholder="IMAP 服务器 (选填，用于捕获退信与回复)"
                      value={mbForm.imap_host}
                      onChange={(e) => setMbForm({ ...mbForm, imap_host: e.target.value })}
                      className="field-input"
                    />
                    <input
                      required
                      placeholder="SMTP 登录账号"
                      value={mbForm.smtp_user}
                      onChange={(e) => setMbForm({ ...mbForm, smtp_user: e.target.value })}
                      className="field-input"
                    />
                    <input
                      required
                      type="password"
                      placeholder="SMTP 授权码 / 密码（加密保存）"
                      value={mbForm.smtp_pass}
                      onChange={(e) => setMbForm({ ...mbForm, smtp_pass: e.target.value })}
                      className="field-input"
                    />
                    <div className="mailbox-form-foot">
                      <label className="limit-label">
                        单日发信上限
                        <input
                          type="number"
                          min={5}
                          max={200}
                          value={mbForm.daily_send_limit}
                          onChange={(e) => setMbForm({ ...mbForm, daily_send_limit: Number(e.target.value) })}
                        />
                        封 / 24h
                      </label>
                      <button type="submit" disabled={busyMail} className="btn-ink btn-sm">
                        {busyMail ? '正在连接校验…' : '绑定并测试 SMTP 邮箱'}
                      </button>
                    </div>
                  </form>
                </div>
                <div className="panel-foot">
                  <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 10.5, color: 'var(--muted)', lineHeight: 1.5 }}>
                    <ShieldCheck size={12} style={{ flex: '0 0 auto', marginTop: 2, color: 'var(--pine-text)' }} />
                    <span>SMTP / IMAP 凭据加密保存，仅在人工拍板发送时调用；硬退信会自动进入组织禁联黑名单。</span>
                  </div>
                </div>
              </div>
            </section>

            <section>
              <div className="panel">
                <div className="panel-head">
                  <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Key size={15} style={{ color: 'var(--pine-text)' }} />
                    账号安全 · 修改登录密码
                  </h3>
                  <span className="sec-meta">{currentUser?.username || ''}</span>
                </div>
                <div className="panel-body">
                  <form onSubmit={handleChangePassword} className="mailbox-form">
                    <input
                      required
                      type="password"
                      autoComplete="current-password"
                      placeholder="当前密码 *"
                      value={pwdForm.current_password}
                      onChange={(e) => setPwdForm({ ...pwdForm, current_password: e.target.value })}
                      className="field-input span-2"
                    />
                    <input
                      required
                      minLength={8}
                      type="password"
                      autoComplete="new-password"
                      placeholder="新密码（至少 8 位）*"
                      value={pwdForm.new_password}
                      onChange={(e) => setPwdForm({ ...pwdForm, new_password: e.target.value })}
                      className="field-input"
                    />
                    <input
                      required
                      minLength={8}
                      type="password"
                      autoComplete="new-password"
                      placeholder="再次输入新密码 *"
                      value={pwdForm.confirm_password}
                      onChange={(e) => setPwdForm({ ...pwdForm, confirm_password: e.target.value })}
                      className="field-input"
                    />
                    <div className="mailbox-form-foot">
                      <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>改密后会自动注销其他设备的登录态</span>
                      <button type="submit" disabled={busyPwd} className="btn-ink btn-sm">
                        {busyPwd ? '保存中…' : '更新密码'}
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            </section>

            {isOwner && (
              <section>
                <div className="panel">
                  <div className="panel-head">
                    <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <UsersThree size={15} style={{ color: 'var(--pine-text)' }} />
                      内部团队成员管理
                    </h3>
                    <span className="sec-meta">{members.length} 人</span>
                  </div>
                  <div className="panel-body">
                    {members.length > 0 && (
                      <div style={{ marginBottom: 12 }}>
                        {members.map((m) => {
                          const isSelf = m.id === currentUser?.userId;
                          return (
                            <div key={m.id} className="mailbox-row" style={{ alignItems: 'flex-start' }}>
                              <div style={{ minWidth: 0 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                  <b>{m.display_name}</b>
                                  <span className="mb-meta">@{m.username}</span>
                                  <span className={`tag ${m.role === 'OWNER' ? 'tag-pine' : ''}`}>
                                    {m.role === 'OWNER' ? '负责人' : '成员'}
                                  </span>
                                  {m.status === 'DISABLED' && <span className="tag tag-vermilion">已停用</span>}
                                  {isSelf && <span className="tag">当前</span>}
                                </div>
                                {m.email && <div className="mb-meta">{m.email}</div>}
                                {resetUserId === m.id && (
                                  <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                                    <input
                                      type="password"
                                      minLength={8}
                                      placeholder="新密码（至少 8 位）"
                                      value={resetPwd}
                                      onChange={(e) => setResetPwd(e.target.value)}
                                      className="field-input"
                                      style={{ height: 26, width: 168 }}
                                    />
                                    <button
                                      type="button"
                                      disabled={busyMember || resetPwd.length < 8}
                                      onClick={() => handleUpdateMember(m.id, { new_password: resetPwd }, `已重置 ${m.display_name} 的密码并强制下线`)}
                                      className="btn-ink btn-xs"
                                    >
                                      确认重置
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => { setResetUserId(null); setResetPwd(''); }}
                                      className="btn-outline btn-xs"
                                    >
                                      取消
                                    </button>
                                  </div>
                                )}
                              </div>
                              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  disabled={busyMember}
                                  onClick={() => { setResetUserId(resetUserId === m.id ? null : m.id); setResetPwd(''); }}
                                  className="btn-outline btn-xs"
                                >
                                  重置密码
                                </button>
                                {!isSelf && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={busyMember}
                                      onClick={() =>
                                        handleUpdateMember(
                                          m.id,
                                          { role: m.role === 'OWNER' ? 'MEMBER' : 'OWNER' },
                                          `已调整 ${m.display_name} 为${m.role === 'OWNER' ? '普通成员' : '负责人'}`,
                                        )
                                      }
                                      className="btn-outline btn-xs"
                                    >
                                      {m.role === 'OWNER' ? '降为成员' : '设为负责人'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busyMember}
                                      onClick={() =>
                                        handleUpdateMember(
                                          m.id,
                                          { status: m.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE' },
                                          m.status === 'ACTIVE' ? `已停用 ${m.display_name} 并注销其会话` : `已重新启用 ${m.display_name}`,
                                        )
                                      }
                                      className={m.status === 'ACTIVE' ? 'btn-danger btn-xs' : 'btn-soft btn-xs'}
                                    >
                                      {m.status === 'ACTIVE' ? '停用' : '启用'}
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <form onSubmit={handleCreateMember} className="mailbox-form">
                      <input
                        required
                        placeholder="登录账号 (如 alice) *"
                        value={newMember.username}
                        onChange={(e) => setNewMember({ ...newMember, username: e.target.value })}
                        className="field-input"
                      />
                      <input
                        required
                        placeholder="姓名 / 称呼 (如 Alice) *"
                        value={newMember.display_name}
                        onChange={(e) => setNewMember({ ...newMember, display_name: e.target.value })}
                        className="field-input"
                      />
                      <input
                        type="email"
                        placeholder="企业邮箱 (选填)"
                        value={newMember.email}
                        onChange={(e) => setNewMember({ ...newMember, email: e.target.value })}
                        className="field-input"
                      />
                      <select
                        value={newMember.role}
                        onChange={(e) => setNewMember({ ...newMember, role: e.target.value as 'MEMBER' | 'OWNER' })}
                        className="field-select"
                        aria-label="成员角色"
                        style={{ height: 32, padding: '0 8px' }}
                      >
                        <option value="MEMBER">普通成员 (MEMBER)</option>
                        <option value="OWNER">负责人 (OWNER)</option>
                      </select>
                      <input
                        required
                        minLength={8}
                        type="password"
                        autoComplete="new-password"
                        placeholder="初始密码（至少 8 位）*"
                        value={newMember.password}
                        onChange={(e) => setNewMember({ ...newMember, password: e.target.value })}
                        className="field-input span-2"
                      />
                      <div className="mailbox-form-foot">
                        <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>普通成员可使用档案台与发信，不能改预算和密钥</span>
                        <button type="submit" disabled={busyMember} className="btn-ink btn-sm">
                          <Plus size={12} /> 新增团队成员
                        </button>
                      </div>
                    </form>
                  </div>
                </div>
              </section>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
export default FactoryTwin;
