import { useCallback, useEffect, useState } from 'react';
import { Copy, Plus, KeyRound, RefreshCw, Zap } from 'lucide-react';
import { api } from '../api';
import { Modal, EmptyState, toast, PageHeader } from '../components/ui';

/* ---------- 大白话词汇表（把术语藏起来） ---------- */
const ROLE_WORD: Record<string, string> = { viewer: '只看', editor: '能手', admin: '总管' };
const ROLE_DESC: Record<string, string> = {
  viewer: '只能查询 / 看 / 统计 / 地图',
  editor: '能录入 / 改 / 打印；不能批量迁移',
  admin: '什么都能，含批量迁移',
};
const ROLE_ORDER = ['viewer', 'editor', 'admin'] as const;

const STATUS_TONE: Record<string, string> = { active: 'ok', disabled: 'warn', revoked: 'danger' };
const STATUS_ZH: Record<string, string> = { active: '启用中', disabled: '已禁用', revoked: '已吊销' };

type Token = {
  id: string; name: string; role: string; scopes_json: string; status: string;
  expires_at: string | null; last_used_at: string | null; use_count: number; created_at: string;
};
type AuditRow = {
  id: string; action: string; record_id: string | null; username: string | null;
  user_id: string | null; timestamp: string; before_json: string | null; after_json: string | null;
};

/* ---------- 四种接入法：按「接入方式」给，不按平台罗列 ---------- */
function buildConnect(origin: string, plain: string) {
  const http = JSON.stringify({
    mcpServers: {
      'cccap-plb': { url: `${origin}/mcp`, headers: { Authorization: `Bearer ${plain}` } },
    },
  }, null, 2);
  const stdio = JSON.stringify({
    mcpServers: {
      'cccap-plb': { command: 'npx', args: ['-y', 'cccap-plb-mcp'], env: { PLB_URL: origin, PLB_TOKEN: plain } },
    },
  }, null, 2);
  const rest = `curl -H "Authorization: Bearer ${plain}" ${origin}/api/ai/tools`;
  const cli = [
    `set PLB_URL=${origin}`,
    `set PLB_TOKEN=${plain}`,
    'npx -y cccap-plb-cli tools',
    'plb stats',
    'plb search-samples --country CN',
  ].join('\n');
  return { http, stdio, rest, cli };
}

function safeJson(s: string | null): any {
  try { return s ? JSON.parse(s) : {}; } catch { return {}; }
}

async function copyText(text: string, label = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
    toast(label, 'ok');
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy');
      document.body.removeChild(ta); toast(label, 'ok');
    } catch { toast('复制失败，请手动选中', 'danger'); }
  }
}

/* 单条接入方法卡：标题 + 大白话说明 + 一键复制的代码块 */
function MethodCard({ title, desc, snippet }: { title: string; desc: string; snippet: string }) {
  return (
    <div className="card card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <b style={{ fontSize: 'var(--fs-md)' }}>{title}</b>
        <button className="btn btn-ghost btn-sm" onClick={() => copyText(snippet, `已复制「${title}」`)}>
          <Copy size={14} /> 复制
        </button>
      </div>
      <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{desc}</div>
      <pre className="mono" style={{
        margin: 0, padding: 'var(--sp-3)', background: 'var(--surface-2)', border: '1px solid var(--border)',
        borderRadius: 'var(--radius-sm)', fontSize: 'var(--fs-xs)', lineHeight: 1.55,
        whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 180, overflow: 'auto', color: 'var(--text)',
      }}>{snippet}</pre>
    </div>
  );
}

export default function Settings() {
  const origin = location.origin;

  const [tokens, setTokens] = useState<Token[]>([]);
  const [loadingTokens, setLoadingTokens] = useState(true);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(true);

  // 发钥匙 Modal
  const [issueOpen, setIssueOpen] = useState(false);
  const [step, setStep] = useState<'form' | 'result'>('form');
  const [issuing, setIssuing] = useState(false);
  const [form, setForm] = useState<{ name: string; role: string; expires: string }>({ name: '', role: 'viewer', expires: '' });
  const [plain, setPlain] = useState('');

  // 测试连接
  const [testTok, setTestTok] = useState('');
  const [testing, setTesting] = useState(false);
  const [testRes, setTestRes] = useState<{ phase: 'idle' | 'ok' | 'err'; msg: string }>({ phase: 'idle', msg: '' });

  const loadTokens = useCallback(async () => {
    setLoadingTokens(true);
    try { const r = await api('/api/ai/tokens'); setTokens(r.tokens || []); }
    catch (e) { toast((e as Error).message || '加载令牌失败', 'danger'); }
    finally { setLoadingTokens(false); }
  }, []);

  const loadAudit = useCallback(async () => {
    setLoadingAudit(true);
    try { const r = await api('/api/audit?table=ai_invoke&limit=50'); setAudit(r.rows || []); }
    catch (e) { toast((e as Error).message || '加载审计失败', 'danger'); }
    finally { setLoadingAudit(false); }
  }, []);

  useEffect(() => { loadTokens(); loadAudit(); }, [loadTokens, loadAudit]);

  function openIssue() {
    setForm({ name: '', role: 'viewer', expires: '' });
    setPlain(''); setStep('form'); setIssueOpen(true);
  }
  function closeIssue() { setIssueOpen(false); if (step === 'result') loadTokens(); }

  async function doIssue() {
    if (!form.name.trim()) { toast('请填写「给谁」', 'warn'); return; }
    setIssuing(true);
    try {
      const body: Record<string, any> = { name: form.name.trim(), role: form.role };
      if (form.expires) body.expires_at = form.expires;
      const r = await api('/api/ai/tokens', { method: 'POST', body: JSON.stringify(body) });
      setPlain(r.plain || ''); setStep('result');
    } catch (e) { toast((e as Error).message || '发钥匙失败', 'danger'); }
    finally { setIssuing(false); }
  }

  async function act(id: string, op: 'revoke' | 'disable' | 'enable') {
    try { await api(`/api/ai/tokens/${id}/${op}`, { method: 'POST' }); await loadTokens(); toast('已更新', 'ok'); }
    catch (e) { toast((e as Error).message || '操作失败', 'danger'); }
  }

  function copyMethods() {
    const c = buildConnect(origin, '‹新钥匙›');
    const text = `【MCP · 网络/HTTP】\n${c.http}\n\n【MCP · 本机命令/stdio】\n${c.stdio}\n\n【REST / OpenAPI】\n${c.rest}\n\n【CLI（命令行 / 有 shell 的 AI）】\n${c.cli}\n\n（把 ‹新钥匙› 或 plb_… 换成发钥匙时保存的那串）`;
    copyText(text, '已复制四种接入方法');
  }

  async function testConnect(tok: string) {
    const t = tok.trim();
    if (!t) { setTestRes({ phase: 'err', msg: '请先粘贴一把钥匙（plb_ 开头）' }); return; }
    setTesting(true);
    try {
      const res = await fetch('/api/ai/tools', { headers: { Authorization: `Bearer ${t}` } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) setTestRes({ phase: 'err', msg: data?.error || `连接失败 ${res.status}` });
      else setTestRes({ phase: 'ok', msg: `能连上，角色=${ROLE_WORD[data.role] || data.role}（可用工具 ${data.tools?.length ?? 0} 个）` });
    } catch (e) { setTestRes({ phase: 'err', msg: (e as Error).message || '网络错误' }); }
    finally { setTesting(false); }
  }

  const conn = plain ? buildConnect(origin, plain) : null;

  return (
    <div className="fade-up">
      <PageHeader eyebrow="系统 · 管理员" title="AI 接入设置"
        actions={<button className="btn btn-primary btn-sm" onClick={openIssue}><Plus size={16} /> 发一把钥匙</button>} />

      <p className="muted" style={{ margin: '-8px 0 var(--sp-5)', maxWidth: '68ch' }}>
        这页只管三件事：<b>给谁用 AI</b>、<b>怎么接入</b>、<b>AI 干了啥</b>。术语都藏在背后——你只需发一把「钥匙」（令牌），
        对方拿它接入，权限就按你选的那一档来，越权的一律被服务端挡下。
      </p>

      {/* 顶部：服务器地址 */}
      <div className="card card-pad" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 'var(--sp-4)' }}>
        <div>
          <div className="label">服务器地址（接入时自动填好）</div>
          <div className="mono" style={{ fontSize: 'var(--fs-md)', marginTop: 4 }}>{origin}</div>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => copyText(origin, '已复制服务器地址')}><Copy size={14} /> 复制</button>
      </div>

      {/* 区块① 谁能用 AI */}
      <div className="card" style={{ overflow: 'hidden', marginBottom: 'var(--sp-5)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--sp-4) var(--sp-5)', borderBottom: '1px solid var(--border)' }}>
          <b style={{ fontSize: 'var(--fs-lg)' }}>谁能用 AI（钥匙 / 令牌）</b>
          <button className="btn btn-ghost btn-sm" onClick={loadTokens}><RefreshCw size={14} /> 刷新</button>
        </div>
        {loadingTokens ? (
          <div style={{ padding: 'var(--sp-5)', display: 'grid', gap: 10 }}>
            {Array.from({ length: 4 }).map((_, i) => <div key={i} className="skeleton" style={{ height: 22 }} />)}
          </div>
        ) : tokens.length === 0 ? (
          <EmptyState title="还没有发过钥匙" hint="点右上「+ 发一把钥匙」给某个人开通 AI 接入" />
        ) : (
          <table className="table">
            <thead><tr>
              <th>给谁</th><th>权限</th><th>状态</th><th>最近用</th><th style={{ textAlign: 'right' }}>次数</th><th style={{ textAlign: 'right' }}>操作</th>
            </tr></thead>
            <tbody>
              {tokens.map(t => (
                <tr key={t.id}>
                  <td>{t.name || <span className="muted">（未命名）</span>}</td>
                  <td>
                    <span className="pill">{ROLE_WORD[t.role] || t.role}</span>
                    <span className="muted" style={{ marginLeft: 8, fontSize: 'var(--fs-xs)' }}>{ROLE_DESC[t.role] || ''}</span>
                  </td>
                  <td><span className={`pill ${STATUS_TONE[t.status] || ''}`}>{STATUS_ZH[t.status] || t.status}</span></td>
                  <td className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{t.last_used_at || <span className="muted">从未</span>}</td>
                  <td className="num" style={{ textAlign: 'right' }}>{t.use_count ?? 0}</td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <button className="btn btn-ghost btn-sm" onClick={copyMethods} title="复制四种接入方法">复制接入法</button>
                    {t.status === 'active' && <button className="btn btn-ghost btn-sm" style={{ marginLeft: 6 }} onClick={() => act(t.id, 'disable')}>禁用</button>}
                    {t.status === 'disabled' && <button className="btn btn-ghost btn-sm" style={{ marginLeft: 6 }} onClick={() => act(t.id, 'enable')}>启用</button>}
                    {t.status !== 'revoked' && <button className="btn btn-ghost btn-sm" style={{ marginLeft: 6, color: 'var(--danger)' }} onClick={() => act(t.id, 'revoke')}>吊销</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* 测试连接 */}
      <div className="card card-pad" style={{ marginBottom: 'var(--sp-5)' }}>
        <b style={{ fontSize: 'var(--fs-lg)' }}>测试连接</b>
        <p className="muted" style={{ margin: '6px 0 var(--sp-4)', fontSize: 'var(--fs-sm)' }}>
          粘贴一把钥匙，检查它能不能连通、返回什么角色。排查「AI 说连不上」时先用这里自测。
        </p>
        <div style={{ display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div className="field" style={{ flex: '1 1 320px' }}>
            <span className="label">钥匙（令牌）</span>
            <input className="input mono" value={testTok} onChange={e => setTestTok(e.target.value)} placeholder="plb_…" />
          </div>
          <button className="btn btn-primary" disabled={testing} onClick={() => testConnect(testTok)}>
            <Zap size={16} /> {testing ? '测试中…' : '测试连接'}
          </button>
        </div>
        {testRes.phase !== 'idle' && (
          <div style={{ marginTop: 'var(--sp-3)' }}>
            <span className={`pill ${testRes.phase === 'ok' ? 'ok' : 'danger'}`}>{testRes.phase === 'ok' ? '✅ ' + testRes.msg : '⚠️ ' + testRes.msg}</span>
          </div>
        )}
      </div>

      {/* 区块③ AI 干了什么（审计） */}
      <div className="card" style={{ overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--sp-4) var(--sp-5)', borderBottom: '1px solid var(--border)' }}>
          <b style={{ fontSize: 'var(--fs-lg)' }}>AI 干了什么（最近调用）</b>
          <button className="btn btn-ghost btn-sm" onClick={loadAudit}><RefreshCw size={14} /> 刷新</button>
        </div>
        {loadingAudit ? (
          <div style={{ padding: 'var(--sp-5)', display: 'grid', gap: 10 }}>
            {Array.from({ length: 4 }).map((_, i) => <div key={i} className="skeleton" style={{ height: 22 }} />)}
          </div>
        ) : audit.length === 0 ? (
          <EmptyState title="还没有 AI 调用记录" hint="发钥匙并让 AI 接入调用后，这里会逐条留痕" />
        ) : (
          <table className="table">
            <thead><tr><th style={{ width: 170 }}>时间</th><th>令牌名</th><th>工具</th><th style={{ textAlign: 'right' }}>结果</th></tr></thead>
            <tbody>
              {audit.map(r => {
                const a = safeJson(r.after_json);
                const ok = a?.ok === true;
                return (
                  <tr key={r.id}>
                    <td className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{r.timestamp || '—'}</td>
                    <td>{a?.name || r.username || <span className="muted">—</span>}</td>
                    <td className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{a?.tool || '—'}</td>
                    <td style={{ textAlign: 'right' }}>
                      <span className={`pill ${ok ? 'ok' : 'danger'}`}>{ok ? '成功' : '拒绝'}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* 发钥匙 Modal */}
      <Modal open={issueOpen} onClose={closeIssue} wide
        title={step === 'form' ? '发一把钥匙' : '钥匙已生成 · 怎么接入'}
        footer={step === 'form' ? (
          <>
            <button className="btn btn-ghost" onClick={closeIssue}>取消</button>
            <button className="btn btn-primary" disabled={issuing} onClick={doIssue}><KeyRound size={16} /> {issuing ? '生成中…' : '生成钥匙'}</button>
          </>
        ) : (
          <button className="btn btn-primary" onClick={closeIssue}>我已保存，完成</button>
        )}>

        {step === 'form' ? (
          <div style={{ display: 'grid', gap: 'var(--sp-5)' }}>
            <div className="field">
              <span className="label">给谁（姓名 / 备注）</span>
              <input className="input" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="如 张老师 / 测序仪工位" />
            </div>

            <div>
              <span className="label" style={{ display: 'block', marginBottom: 'var(--sp-2)' }}>权限（选一档）</span>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(160px,1fr))', gap: 'var(--sp-3)' }}>
                {ROLE_ORDER.map(r => {
                  const on = form.role === r;
                  return (
                    <button key={r} type="button" onClick={() => setForm(f => ({ ...f, role: r }))}
                      className="card card-hover"
                      style={{
                        textAlign: 'left', cursor: 'pointer', padding: 'var(--sp-4)',
                        border: on ? '2px solid var(--accent)' : '1px solid var(--border)',
                        background: on ? 'var(--accent-soft)' : 'var(--surface)',
                      }}>
                      <div style={{ fontWeight: 700, fontSize: 'var(--fs-lg)', color: on ? 'var(--accent-strong)' : 'var(--text)' }}>{ROLE_WORD[r]}</div>
                      <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 4 }}>{ROLE_DESC[r]}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="field" style={{ maxWidth: 260 }}>
              <span className="label">有效期（可选，留空=长期）</span>
              <input className="input mono" type="date" value={form.expires} onChange={e => setForm(f => ({ ...f, expires: e.target.value }))} />
            </div>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 'var(--sp-5)' }}>
            {/* 明文钥匙：仅显示一次 */}
            <div>
              <div className="pill danger" style={{ marginBottom: 'var(--sp-2)' }}>⚠️ 仅显示一次，请立刻保存</div>
              <div className="card card-pad" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', background: 'var(--surface-2)' }}>
                <div className="mono" style={{ flex: '1 1 320px', fontSize: 'var(--fs-lg)', wordBreak: 'break-all' }}>{plain}</div>
                <button className="btn btn-primary btn-sm" onClick={() => copyText(plain, '钥匙已复制')}><Copy size={14} /> 复制钥匙</button>
                <button className="btn btn-ghost btn-sm" onClick={() => { setTestTok(plain); setTestRes({ phase: 'idle', msg: '' }); toast('已填入测试连接', 'info'); }}>拿去测试</button>
              </div>
            </div>

            {/* 怎么接入：四种方式，URL / 钥匙已自动填好 */}
            <div>
              <div className="label" style={{ display: 'block', marginBottom: 'var(--sp-3)' }}>怎么接入 · 按「接入方式」四选一（已自动填好地址和钥匙）</div>
              <div style={{ display: 'grid', gap: 'var(--sp-3)' }}>
                {conn && <MethodCard title="MCP（网络 / HTTP）" desc="AI 里有「MCP / 连接器」设置就用它（Claude / ChatGPT 等）· 服务端 POST /mcp 已就绪，按下方 url+Bearer 配置即可" snippet={conn.http} />}
                {conn && <MethodCard title="MCP（本机命令 / stdio）" desc="能在本机跑命令的（Claude Desktop / Cursor）" snippet={conn.stdio} />}
                {conn && <MethodCard title="REST / OpenAPI" desc="只能调网页接口的（多数国产办公 AI）" snippet={conn.rest} />}
                {conn && <MethodCard title="CLI（命令行 / 有 shell 的 AI）" desc="与令牌同权限、同审计；适合 Claude Code/Cursor/本地 agent 或人工" snippet={conn.cli} />}
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
