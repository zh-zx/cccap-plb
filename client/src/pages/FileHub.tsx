import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Search, Upload, RefreshCw, FolderPlus, FolderTree, Eye, FolderOpen, Folder,
  PencilLine, Trash2, Cloud, HardDrive, FileX, Info, Plus, LinkIcon,
} from 'lucide-react';
import { PageHeader, SectionCard, Toolbar, Modal, Drawer, EmptyState, SkeletonLines, Pagination, toast } from '../components/ui';
import { api, qs, getToken, downloadFile } from '../api';

// 文件库（C 阶段，link-first）：文件本体留在硬盘原位置（含 OneDrive），系统只存索引。
// 「打开原位置」在服务器本机生效（局域网其他电脑点开，窗口会开在服务器屏幕上）。

const EMPTY_ROOT = { name: '', path: '', note: '' };

const humanSize = (n?: number | null) => {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
};
const fmtTime = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(+d)) return iso;
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const statusCell = (r: any) => {
  if (r.missing === 1) return <span className="muted"><FileX size={13} style={{ verticalAlign: -2 }} /> 失效</span>;
  if (r.cloud === 1) return <span style={{ color: 'var(--info)' }}><Cloud size={13} style={{ verticalAlign: -2 }} /> 云占位</span>;
  return <span style={{ color: 'var(--ok)' }}>正常</span>;
};

export default function FileHub() {
  const [role, setRole] = useState('');
  const isAdmin = role === 'admin';
  const canWrite = role === 'admin' || role === 'editor';

  // 列表
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [rootId, setRootId] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const SIZE = 50;

  const [roots, setRoots] = useState<any[]>([]);
  const [dict, setDict] = useState<{ code: string; title_zh: string }[]>([]);

  // 弹层
  const [rootMgmt, setRootMgmt] = useState(false);
  const [rootForm, setRootForm] = useState<any>(null); // 'new' | row
  const [editing, setEditing] = useState<any | null>(null); // 'new' | row（手动登记 / 编辑）
  const [form, setForm] = useState<any>({});
  const [scanStep, setScanStep] = useState<'' | 'pick' | 'confirm'>(null as any);
  const [scanRootId, setScanRootId] = useState('');
  const [scanSubdir, setScanSubdir] = useState('');
  const [scanRows, setScanRows] = useState<any[]>([]);
  const [scanSelected, setScanSelected] = useState<Record<string, boolean>>({});
  const [scanCategory, setScanCategory] = useState('');
  const [scanBusy, setScanBusy] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadCategory, setUploadCategory] = useState('');
  const [uploadNote, setUploadNote] = useState('');
  const [busy, setBusy] = useState(false);

  // 预览抽屉
  const [prev, setPrev] = useState<any>(null);
  const prevUrlRef = useRef('');

  useEffect(() => { api('/api/auth/me').then((r: any) => setRole(r.user?.role || '')).catch(() => {}); }, []);
  useEffect(() => { api('/api/dict?group=file_category').then((r: any) => setDict(r.items || [])).catch(() => {}); }, []);

  const loadRoots = async () => {
    try { const r = await api('/api/files/roots'); setRoots(r || []); } catch (e: any) { toast(e.message, 'danger'); }
  };
  useEffect(() => { loadRoots(); }, []);

  const load = async () => {
    setLoading(true);
    try {
      const r = await api(`/api/files${qs({ q, category, root_id: rootId, status, page, size: SIZE })}`);
      setRows(r.rows || []); setTotal(r.total || 0);
    } catch (e: any) { toast(e.message || '加载失败', 'danger'); }
    setLoading(false);
  };
  useEffect(() => { load(); }, [q, category, rootId, status, page]);

  const catTitle = (code?: string) => dict.find((d) => d.code === code)?.title_zh || code || '—';

  const checkMissing = async () => {
    try {
      const r = await api<any>('/api/files/check-missing', { method: 'POST', body: JSON.stringify({}) });
      toast(`检查完成：新增失效 ${r.missing ?? 0} 个，恢复 ${r.restored ?? 0} 个（共查 ${r.checked ?? 0} 条）`);
      load();
    } catch (e: any) { toast(e.message || '检查失败', 'danger'); }
  };

  /* ---- 打开原位置 / 所在文件夹 ---- */
  const openEntry = async (r: any, mode: 'file' | 'folder') => {
    try {
      await api(`/api/files/${r.id}/${mode === 'folder' ? 'open-folder' : 'open'}`, { method: 'POST', body: JSON.stringify({}) });
      toast(mode === 'folder' ? '已在服务器上打开所在文件夹' : '已在服务器上打开该文件');
    } catch (e: any) { toast(e.message || '打开失败', 'danger'); }
  };

  /* ---- 手动登记 / 编辑（同一个 Modal）---- */
  const openNew = () => { setForm({ root_id: roots[0]?.id || '', rel_path: '', category: '', note: '' }); setEditing('new'); };
  const openEdit = (r: any) => {
    setForm({
      root_id: r.root_id || '', rel_path: r.rel_path || '', category: r.category || '', note: r.note || '',
    });
    setEditing(r);
  };
  const saveForm = async () => {
    if (editing === 'new' && !form.root_id) return toast('请选择库根目录', 'warn');
    if (editing === 'new' && !form.rel_path.trim()) return toast('请填文件在库根里的相对路径（如 sub/a.md）', 'warn');
    setBusy(true);
    try {
      if (editing === 'new') {
        await api('/api/files', { method: 'POST', body: JSON.stringify({ root_id: form.root_id, rel_path: form.rel_path, category: form.category, note: form.note }) });
        toast('已登记');
      } else {
        // 上传副本记录没有库根/相对路径，编辑时只提交 category 与 note，避免后端拒绝改路径
        const payload = editing.storage === 'upload'
          ? { category: form.category, note: form.note }
          : form;
        await api(`/api/files/${editing.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        toast('已保存');
      }
      setEditing(null); load();
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
    setBusy(false);
  };

  /* ---- 删除 ---- */
  const del = async (r: any) => {
    const tip = r.storage === 'upload'
      ? `删除上传记录「${r.name}」？系统副本会一并清理；原文件不受影响。`
      : `删除索引「${r.name}」？只删系统里的记录，硬盘上的原文件不会被删除。`;
    if (!confirm(tip)) return;
    try { await api(`/api/files/${r.id}`, { method: 'DELETE' }); toast('已删除'); load(); }
    catch (e: any) { toast(e.message || '删除失败', 'danger'); }
  };

  /* ---- 上传归档 ---- */
  const doUpload = async () => {
    if (!uploadFile) return toast('请选择文件', 'warn');
    setBusy(true);
    try {
      const fd = new FormData();
      if (uploadCategory) fd.append('category', uploadCategory);
      if (uploadNote) fd.append('note', uploadNote);
      fd.append('file', uploadFile, uploadFile.name);
      const res = await fetch('/api/files', { method: 'POST', headers: { Authorization: `Bearer ${getToken()}` }, body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `上传失败 ${res.status}`);
      toast(`已上传归档「${data.name}」（原始文件留在原位置，不受影响）`);
      setUploadOpen(false); setUploadFile(null); setUploadCategory(''); setUploadNote('');
      load();
    } catch (e: any) { toast(e.message || '上传失败', 'danger'); }
    setBusy(false);
  };

  /* ---- 扫描导入（admin）---- */
  const openScan = () => { setScanStep('pick' as any); setScanRootId(roots[0]?.id || ''); setScanSubdir(''); setScanRows([]); setScanSelected({}); setScanCategory(''); };
  const runScan = async () => {
    if (!scanRootId) return toast('请选择库根目录', 'warn');
    setScanBusy(true);
    try {
      const r = await api<any>('/api/files/scan', { method: 'POST', body: JSON.stringify({ root_id: scanRootId, subdir: scanSubdir }) });
      setScanRows(r.rows || []);
      const sel: Record<string, boolean> = {};
      for (const row of r.rows || []) if (!row.exists && row.cloud !== 1) sel[row.rel_path] = true; // 已登记或云占位默认不勾
      setScanSelected(sel);
      setScanStep('confirm' as any);
    } catch (e: any) { toast(e.message || '扫描失败', 'danger'); }
    setScanBusy(false);
  };
  const confirmScan = async () => {
    const picked = scanRows.filter((r) => scanSelected[r.rel_path]).map((r) => ({ rel_path: r.rel_path, category: scanCategory || r.inferred_category || null }));
    if (!picked.length) return toast('请至少勾选一个文件', 'warn');
    setScanBusy(true);
    try {
      const r = await api<any>('/api/files/scan/confirm', { method: 'POST', body: JSON.stringify({ root_id: scanRootId, rows: picked }) });
      toast(`登记完成：新增 ${r.added} 个，跳过 ${r.skipped} 个（重复或失效）`);
      setScanStep(null as any); load();
    } catch (e: any) { toast(e.message || '登记失败', 'danger'); }
    setScanBusy(false);
  };

  /* ---- 预览 ---- */
  const closePreview = () => {
    if (prevUrlRef.current) { URL.revokeObjectURL(prevUrlRef.current); prevUrlRef.current = ''; }
    setPrev(null);
  };
  const openPreview = async (r: any) => {
    closePreview();
    setPrev({ open: true, loading: true });
    try {
      const res = await fetch(`/api/files/${r.id}/preview`, { headers: { Authorization: `Bearer ${getToken()}` } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setPrev({ open: true, loading: false, data: { kind: 'external', reason: data.reason || 'error', error: data.error || `预览失败 ${res.status}` }, row: r }); return; }
      if (data.kind === 'binary') {
        const dres = await fetch(`/api/files/${r.id}/download`, { headers: { Authorization: `Bearer ${getToken()}` } });
        if (!dres.ok) throw new Error((await dres.json().catch(() => ({}))).error || '获取预览失败');
        const blob = await dres.blob();
        prevUrlRef.current = URL.createObjectURL(blob);
        setPrev({ open: true, loading: false, data, url: prevUrlRef.current, row: r });
      } else {
        setPrev({ open: true, loading: false, data, row: r });
      }
    } catch (e: any) { setPrev({ open: true, loading: false, data: { kind: 'external', reason: 'error', error: e.message || '预览失败' }, row: r }); }
  };

  const opts = dict.map((d) => <option key={d.code} value={d.code}>{d.title_zh}</option>);
  const hintStyle = { fontSize: 'var(--fs-xs)', lineHeight: 1.5 } as const;

  return (
    <div>
      <PageHeader eyebrow="文件库" title="文件索引管理"
        subtitle="protocol、会议 PPT 等文件的管理台：文件留在硬盘原位置（含 OneDrive），系统只登记索引。点「打开」用服务器本机的程序打开原文件；局域网其他电脑点打开，窗口会开在服务器屏幕上。" />

      <Toolbar>
        <div className="field" style={{ minWidth: 220 }}>
          <span className="label">搜索</span>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <Search size={15} className="muted" />
            <input className="input" placeholder="文件名 / 路径 / 备注" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
          </div>
        </div>
        <div className="field">
          <span className="label">分类</span>
          <select className="input" value={category} onChange={(e) => { setCategory(e.target.value); setPage(1); }}>
            <option value="">全部分类</option>
            {opts}
          </select>
        </div>
        <div className="field">
          <span className="label">库根</span>
          <select className="input" value={rootId} onChange={(e) => { setRootId(e.target.value); setPage(1); }}>
            <option value="">全部库根</option>
            {roots.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </div>
        <div className="field">
          <span className="label">状态</span>
          <select className="input" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="">全部状态</option>
            <option value="ok">正常</option>
            <option value="missing">失效</option>
            <option value="cloud">云占位</option>
          </select>
        </div>
        <div className="field">
          <span className="label">&nbsp;</span>
          <button className="btn btn-ghost" onClick={checkMissing} title="逐条核对文件还在不在原位置，把失效/恢复状态刷新"><RefreshCw size={15} /> 检查失效</button>
        </div>
        {isAdmin && (
          <>
            <div className="field">
              <span className="label">&nbsp;</span>
              <button className="btn btn-ghost" onClick={openScan} title="批量扫描库根目录里的文件并勾选登记（管理员）"><FolderTree size={15} /> 扫描导入</button>
            </div>
            <div className="field">
              <span className="label">&nbsp;</span>
              <button className="btn btn-ghost" onClick={() => setRootMgmt(true)} title="管理库根目录（管理员）"><FolderPlus size={15} /> 库根管理</button>
            </div>
          </>
        )}
        {canWrite && (
          <>
            <div className="field">
              <span className="label">&nbsp;</span>
              <button className="btn btn-ghost" onClick={openNew} title="登记已在硬盘/OneDrive 里的文件路径（不占额外空间）"><LinkIcon size={15} /> 链接登记</button>
            </div>
            <div className="field">
              <span className="label">&nbsp;</span>
              <button className="btn btn-primary" onClick={() => setUploadOpen(true)}><Upload size={15} /> 上传归档</button>
            </div>
          </>
        )}
      </Toolbar>
      {canWrite && (
        <div className="muted" style={{ ...hintStyle, margin: '0 0 var(--sp-2)' }}>
          两种存法：<b>链接登记</b>＝文件留在 OneDrive / 硬盘原位置，系统只记路径（推荐，零占空间）；<b>上传归档</b>＝把副本交给系统保管（适合想释放 OneDrive 本地空间的文件）。不确定选哪种时，用「扫描导入」或「链接登记」。
        </div>
      )}

      <SectionCard title={`文件索引（${total}）`} bleed>
        {loading ? <SkeletonLines rows={6} /> : (
          <table className="table">
            <thead><tr>
              <th>名称</th><th>分类</th><th className="num">大小</th><th>修改时间</th>
              <th>来源</th><th>状态</th><th>备注</th><th className="ta-r">操作</th>
            </tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} style={r.missing === 1 ? { opacity: 0.55 } : undefined}>
                  <td>
                    <span className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{r.name}</span>
                    <div className="muted" style={{ ...hintStyle, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.rel_path}>{r.rel_path}</div>
                  </td>
                  <td>{catTitle(r.category)}</td>
                  <td className="num">{humanSize(r.size)}</td>
                  <td className="mono muted" style={{ fontSize: 'var(--fs-xs)' }}>{fmtTime(r.mtime)}</td>
                  <td>{r.storage === 'upload'
                    ? <span><HardDrive size={13} style={{ verticalAlign: -2 }} /> 上传副本</span>
                    : <span><LinkIcon size={13} style={{ verticalAlign: -2 }} /> {r.root_name || '—'}</span>}</td>
                  <td>{statusCell(r)}</td>
                  <td className="muted" style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.note || ''}>{r.note || '—'}</td>
                  <td className="ta-r">
                    <button className="btn btn-ghost btn-sm" title="预览内容（或查看为什么不能预览）" onClick={() => openPreview(r)}><Eye size={14} /></button>
                    {canWrite && (
                      <>
                        <button className="btn btn-ghost btn-sm" title="在服务器本机用默认程序打开原文件" onClick={() => openEntry(r, 'file')}><FolderOpen size={14} /></button>
                        <button className="btn btn-ghost btn-sm" title="在服务器上打开该文件所在的文件夹" onClick={() => openEntry(r, 'folder')}><Folder size={14} /></button>
                        <button className="btn btn-ghost btn-sm" title="编辑（改分类/备注；失效时可修路径）" onClick={() => openEdit(r)}><PencilLine size={14} /></button>
                        <button className="btn btn-ghost btn-sm" title="删除索引记录（不动原文件）" onClick={() => del(r)}><Trash2 size={14} /></button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr><td colSpan={8}><EmptyState
                  icon={<FolderTree size={22} />}
                  title="还没有登记文件"
                  hint={isAdmin
                    ? '三步上手：① 工具栏「库根管理」添加一个硬盘/OneDrive 目录；② 点「扫描导入」批量勾选登记；或 ③ 「上传归档」交副本给系统保管。'
                    : '还没有文件索引，请管理员先「扫描导入」或「上传归档」。'} /></td></tr>
              )}
              {rows.length > 0 && total > SIZE && <tr><td colSpan={8}><Pagination page={page} size={SIZE} total={total} onPage={setPage} /></td></tr>}
            </tbody>
          </table>
        )}
      </SectionCard>

      {/* 手动登记 / 编辑 */}
      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing === 'new' ? '链接登记（文件留在原位置）' : '编辑索引'}
        footer={<>
          <button className="btn btn-ghost" onClick={() => setEditing(null)}>取消</button>
          <button className="btn btn-primary" disabled={busy} onClick={saveForm}>{busy ? '保存中…' : '保存'}</button>
        </>}>
        {editing === 'new' && (
          <div className="muted" style={{ ...hintStyle, marginBottom: 'var(--sp-3)' }}>
            填「文件相对库根目录的路径」。例：库根是 <code>D:\LabFiles\Protocols</code>，文件在其中的
            <code> protocols\pi-separate.md</code>，就填 <code>protocols/pi-separate.md</code>（正斜杠或反斜杠都行）。文件必须真实存在，否则会提示。
          </div>
        )}
        {editing !== 'new' && editing?.storage !== 'upload' && (
          <div className="muted" style={{ ...hintStyle, marginBottom: 'var(--sp-3)' }}>
            文件失效（被移动/改名）后，在这里把「相对路径」改成新位置即可恢复；改成别的文件也可以（相当于指向新文件）。
          </div>
        )}
        {editing !== 'new' && editing?.storage === 'upload' && (
          <div className="muted" style={{ ...hintStyle, marginBottom: 'var(--sp-3)' }}>
            上传副本记录由系统保管，这里可以修改分类和备注。
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
          {(editing === 'new' || editing?.storage !== 'upload') && (
            <>
              <div className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="label">库根目录</span>
                <select className="input" value={form.root_id || ''} onChange={(e) => setForm((f: any) => ({ ...f, root_id: e.target.value }))}>
                  <option value="">— 选择库根 —</option>
                  {roots.map((r) => <option key={r.id} value={r.id}>{r.name}（{r.path}）</option>)}
                </select>
              </div>
              <div className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="label">文件相对路径</span>
                <input className="input" placeholder="如 protocols/pi-separate.md" value={form.rel_path || ''} onChange={(e) => setForm((f: any) => ({ ...f, rel_path: e.target.value }))} />
              </div>
            </>
          )}
          <div className="field">
            <span className="label">分类</span>
            <select className="input" value={form.category || ''} onChange={(e) => setForm((f: any) => ({ ...f, category: e.target.value }))}>
              <option value="">— 未分类 —</option>
              {opts}
            </select>
          </div>
          <div className="field">
            <span className="label">备注</span>
            <input className="input" placeholder="给以后找文件的人看的说明" value={form.note || ''} onChange={(e) => setForm((f: any) => ({ ...f, note: e.target.value }))} />
          </div>
        </div>
      </Modal>

      {/* 上传归档 */}
      <Modal open={uploadOpen} onClose={() => setUploadOpen(false)} title="上传归档（副本交给系统保管）"
        footer={<>
          <button className="btn btn-ghost" onClick={() => setUploadOpen(false)}>取消</button>
          <button className="btn btn-primary" disabled={busy || !uploadFile} onClick={doUpload}>{busy ? '上传中…' : '上传'}</button>
        </>}>
        <div className="card card-pad" style={{ ...hintStyle, marginBottom: 'var(--sp-3)' }}>
          <b>什么时候用「上传」？</b>原始文件在 OneDrive 里，想<b>释放本地空间</b>（把本地副本删掉、云端保留）——上传归档后系统自己存一份，随时能预览、能下载；之后可以放心在 OneDrive 里「释放空间」。<br />
          如果只是想「随时打开硬盘上的原文件」，用上面的<b>链接登记 / 扫描导入</b>就行，不用上传。
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <span className="label">选择文件</span>
            <input className="input" type="file" onChange={(e) => setUploadFile(e.target.files?.[0] || null)} />
            <div className="muted" style={hintStyle}>上传后系统存一份副本，与原位置互不影响；超出上限会提示（管理员可在系统设置里调）。</div>
          </div>
          <div className="field">
            <span className="label">分类</span>
            <select className="input" value={uploadCategory} onChange={(e) => setUploadCategory(e.target.value)}>
              <option value="">— 未分类 —</option>
              {opts}
            </select>
          </div>
          <div className="field">
            <span className="label">备注</span>
            <input className="input" value={uploadNote} onChange={(e) => setUploadNote(e.target.value)} />
          </div>
        </div>
      </Modal>

      {/* 扫描导入（两步向导） */}
      <Modal open={!!scanStep} onClose={() => setScanStep(null as any)} title={scanStep === 'pick' ? '扫描导入 · 第 1 步：选目录' : '扫描导入 · 第 2 步：勾选登记'}
        wide
        footer={scanStep === 'pick' ? (<>
          <button className="btn btn-ghost" onClick={() => setScanStep(null as any)}>取消</button>
          <button className="btn btn-primary" disabled={scanBusy} onClick={runScan}>{scanBusy ? '扫描中…' : '扫描'}</button>
        </>) : (<>
          <button className="btn btn-ghost" onClick={() => setScanStep('pick' as any)}>上一步</button>
          <button className="btn btn-primary" disabled={scanBusy} onClick={confirmScan}>{scanBusy ? '登记中…' : `登记所选（${Object.values(scanSelected).filter(Boolean).length}）`}</button>
        </>)}>
        {scanStep === 'pick' ? (
          <>
            <div className="muted" style={{ ...hintStyle, marginBottom: 'var(--sp-3)' }}>
              扫描是「看一眼目录里有什么」，<b>不会写入任何数据</b>；点扫描后进入下一步勾选。系统文件（$RECYCLE.BIN、desktop.ini、~$ 锁文件、下载中的 .tmp 等）会自动跳过。
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
              <div className="field">
                <span className="label">库根目录</span>
                <select className="input" value={scanRootId} onChange={(e) => setScanRootId(e.target.value)}>
                  {roots.map((r) => <option key={r.id} value={r.id}>{r.name}（{r.path}）</option>)}
                </select>
              </div>
              <div className="field">
                <span className="label">子目录（可选）</span>
                <input className="input" placeholder="留空＝扫整个库根；如 protocols" value={scanSubdir} onChange={(e) => setScanSubdir(e.target.value)} />
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="muted" style={{ ...hintStyle, marginBottom: 'var(--sp-3)' }}>
              共扫到 {scanRows.length} 个文件。每行已按「<b>目录名优先、扩展名兜底</b>」自动猜好分类（行尾灰字，可事后在编辑里改）；下面的批量设置可统一覆盖，<b>留空＝用自动结果</b>。灰色的「已登记」是库里的老记录，默认不勾选；勾上再登记会自动跳过（幂等）。
            </div>
            <div className="field" style={{ marginBottom: 'var(--sp-3)', maxWidth: 320 }}>
              <span className="label">批量设置分类（留空＝按自动推断）</span>
              <select className="input" value={scanCategory} onChange={(e) => setScanCategory(e.target.value)}>
                <option value="">— 未分类 —</option>
                {opts}
              </select>
            </div>
            <div style={{ maxHeight: '50vh', overflow: 'auto', border: '1px solid var(--border)', borderRadius: 8 }}>
              {scanRows.map((r) => (
                <label key={r.rel_path} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '6px 12px', borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
                  <input type="checkbox" disabled={r.cloud === 1} checked={!!scanSelected[r.rel_path]} onChange={(e) => setScanSelected((s) => ({ ...s, [r.rel_path]: e.target.checked }))} />
                  <span className="mono" style={{ fontSize: 'var(--fs-sm)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.rel_path}</span>
                  <span className="muted num" style={{ fontSize: 'var(--fs-xs)' }}>{humanSize(r.size)}</span>
                  <span className="muted" style={{ fontSize: 'var(--fs-xs)', whiteSpace: 'nowrap' }}>{r.inferred_category ? catTitle(r.inferred_category) : '未分类'}</span>
                  {r.exists && <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>已登记</span>}
                  {r.cloud === 1 && <span style={{ color: 'var(--info)', fontSize: 'var(--fs-xs)' }}><Cloud size={12} style={{ verticalAlign: -2 }} /> 云占位</span>}
                </label>
              ))}
            </div>
          </>
        )}
      </Modal>

      {/* 库根管理（admin） */}
      <Modal open={rootMgmt} onClose={() => setRootMgmt(false)} title="库根目录管理" wide
        footer={<button className="btn btn-ghost" onClick={() => setRootMgmt(false)}>关闭</button>}>
        <div className="muted" style={{ ...hintStyle, marginBottom: 'var(--sp-3)' }}>
          库根＝让系统「从哪里找文件」的起点目录（必须是<b>服务器这台电脑</b>能访问的绝对路径，如 OneDrive、共享盘映射盘符）。删除库根不删文件记录，只是它们暂时显示「失效」，之后可以换根找回。
        </div>
        <button className="btn btn-primary btn-sm" style={{ marginBottom: 'var(--sp-3)' }} onClick={() => { setRootForm({ ...EMPTY_ROOT }); }}>
          <Plus size={14} /> 新增库根
        </button>
        {rootForm && (
          <div className="card card-pad" style={{ marginBottom: 'var(--sp-3)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 'var(--sp-3)' }}>
              <div className="field">
                <span className="label">名称</span>
                <input className="input" placeholder="如「 OneDrive 试验文档」" value={rootForm.name} onChange={(e) => setRootForm((f: any) => ({ ...f, name: e.target.value }))} />
              </div>
              <div className="field">
                <span className="label">服务器上的绝对路径</span>
                <input className="input" placeholder="如 D:\LabFiles\Protocols" value={rootForm.path} onChange={(e) => setRootForm((f: any) => ({ ...f, path: e.target.value }))} />
                <div className="muted" style={hintStyle}>填错或目录不存在会直接提示；路径变更后建议点一次「检查失效」。</div>
              </div>
              <div className="field" style={{ gridColumn: '1 / -1' }}>
                <span className="label">备注（可选）</span>
                <input className="input" value={rootForm.note || ''} onChange={(e) => setRootForm((f: any) => ({ ...f, note: e.target.value }))} />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 'var(--sp-2)' }}>
              <button className="btn btn-primary btn-sm" onClick={async () => {
                if (!rootForm.name.trim() || !rootForm.path.trim()) return toast('名称与路径都要填', 'warn');
                try {
                  if (rootForm.id) await api(`/api/files/roots/${rootForm.id}`, { method: 'PATCH', body: JSON.stringify(rootForm) });
                  else await api('/api/files/roots', { method: 'POST', body: JSON.stringify(rootForm) });
                  toast('已保存'); setRootForm(null); loadRoots();
                } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
              }}>保存库根</button>
              <button className="btn btn-ghost btn-sm" onClick={() => setRootForm(null)}>取消</button>
            </div>
          </div>
        )}
        <table className="table">
          <thead><tr><th>名称</th><th>路径</th><th className="num">索引数</th><th>备注</th><th className="ta-r">操作</th></tr></thead>
          <tbody>
            {roots.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td>
                <td className="mono muted" style={{ fontSize: 'var(--fs-xs)', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.path}>{r.path}</td>
                <td className="num">{r.entry_count}</td>
                <td className="muted">{r.note || '—'}</td>
                <td className="ta-r">
                  <button className="btn btn-ghost btn-sm" title="编辑" onClick={() => setRootForm({ id: r.id, name: r.name, path: r.path, note: r.note || '' })}><PencilLine size={14} /></button>
                  <button className="btn btn-ghost btn-sm" title="删除库根（索引转失效，不删文件）" onClick={async () => {
                    if (!confirm(`删除库根「${r.name}」？该根下的 ${r.entry_count} 条索引会转为「失效」，文件与原位置不受影响。`)) return;
                    try { await api(`/api/files/roots/${r.id}`, { method: 'DELETE' }); toast('已删除库根'); loadRoots(); load(); }
                    catch (e: any) { toast(e.message || '删除失败', 'danger'); }
                  }}><Trash2 size={14} /></button>
                </td>
              </tr>
            ))}
            {roots.length === 0 && <tr><td colSpan={5}><EmptyState icon={<FolderPlus size={20} />} title="还没有库根" hint="点上面「新增库根」，把存放 protocol / PPT 的目录加进来。" /></td></tr>}
          </tbody>
        </table>
      </Modal>

      {/* 预览抽屉 */}
      <Drawer open={!!prev?.open} onClose={closePreview} title={prev?.row ? `预览：${prev.row.name}` : '预览'}
        footer={prev?.row && canWrite ? (<>
          {prev?.data?.reason !== 'missing' && <>
            <button className="btn btn-primary" onClick={() => openEntry(prev.row, 'file')}><FolderOpen size={14} /> 打开原位置</button>
            <button className="btn btn-ghost" onClick={() => openEntry(prev.row, 'folder')}><Folder size={14} /> 所在文件夹</button>
          </>}
          <button className="btn btn-ghost" onClick={async () => { try { await downloadFile(`/api/files/${prev.row.id}/download`); } catch (e: any) { toast(e.message || '下载失败', 'danger'); } }}>下载</button>
        </>) : (prev?.row ? <button className="btn btn-ghost" onClick={async () => { try { await downloadFile(`/api/files/${prev.row.id}/download`); } catch (e: any) { toast(e.message || '下载失败', 'danger'); } }}>下载</button> : null)}>
        {prev?.loading ? <SkeletonLines rows={8} /> : prev?.data?.kind === 'text' ? (
          prev.data.ext === 'md'
            ? <div style={{ lineHeight: 1.7 }}><ReactMarkdown remarkPlugins={[remarkGfm]}>{prev.data.content}</ReactMarkdown></div>
            : <pre className="mono" style={{ fontSize: 'var(--fs-sm)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 }}>{prev.data.content}</pre>
        ) : prev?.data?.kind === 'binary' ? (
          prev.data.ext === 'pdf'
            ? <iframe src={prev.url} title={prev.row?.name} style={{ width: '100%', height: '70vh', border: '1px solid var(--border)', borderRadius: 8 }} />
            : <img src={prev.url} alt={prev.row?.name} style={{ maxWidth: '100%', maxHeight: '70vh', display: 'block', margin: '0 auto' }} />
        ) : prev?.data ? (
          <div className="card card-pad">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <Info size={18} style={{ color: 'var(--warn)' }} />
              <b>{prev.data.reason === 'missing' ? '文件已失效' : prev.data.reason === 'cloud' ? '云占位文件' : prev.data.reason === 'office' ? 'Office 文档不内嵌预览' : '暂不支持内嵌预览'}</b>
            </div>
            <div className="muted" style={{ ...hintStyle, whiteSpace: 'pre-wrap' }}>{prev.data.error}</div>
            {prev.data.reason === 'missing' && (
              <div className="muted" style={{ ...hintStyle, marginTop: 8 }}>
                修复方法：关掉抽屉 → 该行的「编辑」按钮 → 把相对路径改成文件现在的位置；或工具栏「检查失效」批量刷新。
              </div>
            )}
            {prev.data.reason === 'cloud' && (
              <div className="muted" style={{ ...hintStyle, marginTop: 8 }}>
                为什么不能预览：内容预览会把整个文件从云端拉回本地（失去「释放空间」的意义）。用上面的「打开原位置」按钮可以正常打开（会触发下载）。
              </div>
            )}
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
