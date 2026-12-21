import { h } from 'preact';
import { useEffect, useState, useRef } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, fmtDateHeading, fmtTime } from '../api.js';

const html = htm.bind(h);
const date = ms => ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '暂无';
const day = ms => new Date(ms).toLocaleDateString('zh-CN');
const eventNames = { solo: '独处', focus: '关注', thought: '念头', growth: '成长' };

function tree(files, open, prefix = '') {
  const dirs = [...new Set(files.map(f => f.path.slice(prefix.length).split('/')).filter(a => a.length > 1).map(a => a[0]))];
  return html`<div style="padding-left:10px">
    ${dirs.map(dir => {
      const next = prefix + dir + '/';
      return html`<details key=${next}><summary>${dir}/</summary>${tree(files.filter(f => f.path.startsWith(next)), open, next)}</details>`;
    })}
    ${files.filter(f => !f.path.slice(prefix.length).includes('/')).map(f => html`
      <div><button class="file-link" onClick=${() => open(f.path)}>${f.path.slice(prefix.length)}</button></div>`)}
  </div>`;
}

// Small offline Markdown subset. File contents always render as text.
export function preview(content) {
  let code = false;
  return content.split('\n').map(line => {
    if (line.startsWith('```')) { code = !code; return null; }
    if (code) return html`<div class="mono">${line || ' '}</div>`;
    if (/^#{1,6} /.test(line)) return html`<h4>${line.replace(/^#+ /, '')}</h4>`;
    return html`<div>${line.replace(/^[-*] /, '• ')}</div>`;
  });
}

export function Timeline({ life, openEval, limit }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    apiFetch('/api/life/timeline').then(res => {
      if (current) { setItems(res.items); setError(''); }
    }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [life?.runner?.solo?.lastAt, life?.state?.updatedAt, life?.counts?.readyThoughts]);
  if (error) return html`<div class="error-banner">${error}</div>`;
  if (!items?.length) return html`<div class="empty">${items ? '还没有生活记录' : '读取中…'}</div>`;
  return html`<div class="timeline">
    ${items.slice(0, limit).map((it, i) => html`
      ${(!i || day(items[i-1].at) !== day(it.at)) && html`<h4>${fmtDateHeading(it.at)}</h4>`}
      <article class="life-entry">
        <time>${fmtTime(it.at).slice(0,5)}</time>
        <div>
          <div class="spread">
            <strong>${eventNames[it.kind] || it.kind}</strong>
            ${it.evalId ? html`<button class="link" onClick=${() => openEval(it.evalId)}>回合 #${it.evalId} ›</button>` : null}
          </div>
          <div class=${limit ? 'excerpt' : 'body-text'}>${it.summary}</div>
        </div>
      </article>`)}
  </div>`;
}

function Desk({ onError }) {
  const [files, setFiles] = useState([]);
  const [file, setFile] = useState(null);
  const request = useRef(0);
  async function open(path) {
    const id = ++request.current;
    try {
      const doc = await apiFetch('/api/life/workspace/file?path=' + encodeURIComponent(path));
      if (id === request.current) setFile(doc);
    } catch (e) { onError(e.message); }
  }
  async function reload() {
    try {
      const res = await apiFetch('/api/life/workspace');
      setFiles(res.files);
      if (file && res.files.some(f => f.path === file.path)) await open(file.path);
      else if (!res.files.length || file) setFile(null);
    } catch (e) { onError(e.message); }
  }
  useEffect(() => { reload(); }, []);
  return html`<section class="library">
    <div class="directory">
      <div class="spread"><h3>最近修改</h3><button class="btn sm" onClick=${reload}>刷新</button></div>
      ${files.slice(0,4).map(f => html`<button class="file-link" aria-current=${file?.path === f.path ? 'true' : null} onClick=${() => open(f.path)}>
        ${f.path}<small>${date(f.updatedAt)}</small></button>`)}
      <h4>全部文件 · ${files.length}</h4>
      ${tree(files, open)}
    </div>
    <div class="reader" key=${file?.path}>
      ${file ? html`<h3>${file.path} ${file.truncated ? '（部分预览）' : ''}</h3>
        <article class="paper">${/\.md$/i.test(file.path) ? preview(file.content) : file.content}</article>`
        : html`<div class="empty">${files.length ? '选择文件预览内容' : '书桌还是空的'}</div>`}
    </div>
  </section>`;
}

export function CandidateDetails({ item, labels, readItem }) {
  return html`<div>
    <div class="spread"><strong>${item.title || '未命名候选'}</strong><span class="pill">${labels[item.status] || item.status}</span></div>
    ${!item.evidenceHash && html`<button class="btn sm" onClick=${() => readItem(item.id)}>查看缘由和进展</button>`}
    ${item.detail && html`<div class="body-text">${item.detail}</div>`}
    <div class="msg-meta">${item.kind === 'interest' ? '兴趣' : '状态'} · 来源 ${item.sourceScope || '自由独处'} · ${new Date(item.updatedAt || item.createdAt || Date.now()).toLocaleString('zh-CN', { hour12: false })}</div>
    ${item.evidenceHash && html`<div class="msg-meta">证据 ${item.sourceEvalId ? "回合 #" + item.sourceEvalId + " · " : ""}${item.evidenceHash.slice(0,12)}</div>`}
    ${item.rationale && html`<div class="msg-meta">缘由　${item.rationale}</div>`}
    ${item.nextStep && html`<div class="msg-meta">下一步　${item.nextStep}</div>`}
  </div>`;
}

function CandidatePanel({ onError, onRefresh, revision }) {
  const [items, setItems] = useState(null);
  const [statusFilter, setStatusFilter] = useState('');
  const request = useRef(0);
  const [busy, setBusy] = useState(false);
  async function load() {
    try {
      const id = ++request.current;
      const res = await apiFetch('/api/life/candidates?limit=100&status=' + encodeURIComponent(statusFilter));
      if (request.current === id) setItems(res.items || []);
    } catch (e) { onError(e.message); }
  }
  useEffect(() => { load(); }, [revision, statusFilter]);
  async function readItem(id) {
    try {
      const { item } = await apiFetch('/api/life/candidates?id=' + id);
      setItems(prev => prev.map(row => row.id === id ? item : row));
    } catch (e) { onError(e.message); }
  }
  async function decide(id, status) {
    setBusy(true);
    try {
      await apiFetch('/api/life/candidates/decide', { method: 'POST', body: { id, status } });
      await load();
      await onRefresh();
    } catch (e) { onError(e.message); }
    finally { setBusy(false); }
  }
  const labels = { candidate: '候选', active: '已采纳', paused: '暂缓', dismissed: '已放弃', done: '已完成' };
  return html`<section class="card" style="grid-column:1/-1">
    <div class="spread"><h3>兴趣与生活候选</h3>
      <div class="topbar-group">
        <select aria-label="候选状态" value=${statusFilter} onChange=${e => setStatusFilter(e.target.value)}>
          <option value="">全部状态</option>
          ${Object.entries(labels).map(([value, label]) => html`<option value=${value}>${label}</option>`)}
        </select>
        <button class="btn sm" disabled=${busy} onClick=${load}>刷新</button>
      </div>
    </div>
    ${!items ? html`<div class="empty">读取中…</div>` : !items.length ? html`<div class="empty">暂无符合条件的候选</div>` : html`
      <div class="stack">
        ${items.map(item => html`<article class="life-entry" key=${item.id}>
          <div style="flex:1">
            <${CandidateDetails} item=${item} labels=${labels} readItem=${readItem}/>
          </div>
          ${!['dismissed','done'].includes(item.status) && html`<div class="topbar-group">
            <button class="btn sm" disabled=${busy} onClick=${() => decide(item.id, item.status === 'active' ? 'done' : 'active')}>${item.status === 'active' ? '完成' : '采纳'}</button>
            ${item.status !== 'paused' && html`<button class="btn sm" disabled=${busy} onClick=${() => decide(item.id, 'paused')}>暂缓</button>`}
            <button class="btn sm danger" disabled=${busy} onClick=${() => decide(item.id, 'dismissed')}>放弃</button>
          </div>`}
        </article>`)}
      </div>`}
  </section>`;
}

export function PersonalLife({ view, life, providers, fallback, openEval, onRefresh, onError }) {
  const running = life.runner?.routineKind === 'free_solo';
  const solo = life.runner?.solo || {};
  const cfg = life.freeSolo || {};
  const [form, setForm] = useState(cfg);
  const [review, setReview] = useState(null);
  const [lines, setLines] = useState([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const update = patch => setForm(f => ({ ...f, ...patch }));
  const brain = form.brain;
  useEffect(() => setForm(cfg), [JSON.stringify(cfg)]);
  async function post(action, body = {}) {
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/life/' + action, { method: 'POST', body });
      if (action === 'memory-review') {
        setReview(body.apply ? null : res);
        setLines([]);
        if (body.apply) setNotice('已备份并更新自我笔记');
      }
      if (action === 'config') setNotice('已保存');
      await onRefresh();
    } catch (e) { onError(e.message); }
    finally { setBusy(false); }
  }
  if (view === 'desk') return html`<${Desk} onError=${onError}/>`;
  if (view === 'review') return html`<section class="card life-home">
      <h3>检查自我笔记</h3>
      <p>按工程命令和委派关键词找出可疑行。勾选想移除的行后核对预览，原始留底保留。</p>
      <button class="btn" disabled=${busy} onClick=${() => post('memory-review')}>检查自我笔记</button> ${notice}
      ${review && html`
        ${!review.candidates.length && ' 未发现匹配项'}
        ${review.candidates.map(c => html`<div><label><input type="checkbox" checked=${lines.includes(c.line)}
          onChange=${e => setLines(e.target.checked ? [...lines,c.line] : lines.filter(n => n !== c.line))}/>第 ${c.line} 行　${c.text}</label></div>`)}
        <div class="life-fields"><div>整理前<pre>${review.before}</pre></div>
          <div>整理后<pre>${review.before.split('\n').filter((_,i) => !lines.includes(i+1)).join('\n')}</pre></div></div>
        <button class="btn danger" disabled=${busy || !lines.length} onClick=${() => post('memory-review', {apply:true, revision:review.revision, lines})}>确认备份并移除 ${lines.length} 行</button>`}
    </section>`;
  if (view === 'rhythm') return html`<section class="card">
      <h3>独处节奏与模型</h3>
        <div class="life-fields">
          ${[['minIntervalMin','最短间隔'],['maxIntervalMin','最长间隔'],['timeoutMin','单次超时']].map(([key,label]) =>
            html`<label>${label}（分钟）<input type="number" min=${key === 'timeoutMin' ? 1 : 15} max=${key === 'timeoutMin' ? 240 : 1440}
              value=${form[key]} onInput=${e => update({ [key]: Number(e.target.value) })} /></label>`)}
          <label>主脑<select value=${brain?.engine || ''} onChange=${e => update({ brain: e.target.value ? { ...fallback, engine: e.target.value, model: '', providerId: '' } : null })}>
            <option value="">跟随日常委派</option><option>native</option><option>agy</option><option>grok</option></select></label>
          ${brain && html`
            <label>供应商<select value=${brain.providerId} onChange=${e => update({ brain: { ...brain, providerId: e.target.value } })}>
              <option value="">默认</option>${providers.map(p => html`<option value=${p.id}>${p.name || p.id}</option>`)}</select></label>
            <label>模型<input value=${brain.model} onInput=${e => update({ brain: { ...brain, model: e.target.value } })}/></label>
            <label>思考档<select value=${brain.reasoningEffort} onChange=${e => update({ brain: { ...brain, reasoningEffort: e.target.value } })}>
              ${['none','minimal','low','medium','high','xhigh','max'].map(x => html`<option>${x}</option>`)}</select></label>`}
        </div>
        <button class="btn" disabled=${busy || (brain && !brain.model.trim()) || form.minIntervalMin > form.maxIntervalMin} onClick=${() => post('config', {freeSolo: { brain, minIntervalMin: form.minIntervalMin, maxIntervalMin: form.maxIntervalMin, timeoutMin: form.timeoutMin }})}>保存独处设置</button>
      ${notice && html`<span class="ok-banner">${notice}</span>`}
    </section>`;
  return html`
    <section class="card life-home" style="grid-column:1/-1">
      <div class="topbar-group">
        <h3 style="margin:0">自主生活</h3>
        <span class="pill ${running ? 'ok' : ''}">${running ? '独处中' : cfg.enabled ? '自然安排' : '自动独处已暂停'}</span>
        <button class="btn primary" disabled=${busy || life.running} onClick=${() => post('solo/run')}>立即独处</button>
        <button class="btn" disabled=${busy} onClick=${() => post('config', { freeSolo: { enabled: !cfg.enabled } })}>${cfg.enabled ? '暂停自动独处' : '恢复自动独处'}</button>
        ${running && html`<button class="btn danger" disabled=${busy} onClick=${() => post('solo/cancel')}>中止本次</button>`}
      </div>
      <div class="body-text">${life.state?.statusText || '还没有记录近况'}</div>
      ${life.state?.focus && html`<div>最近关注　${life.state.focus}</div>`}
      <div class="msg-meta">上次独处　${date(solo.lastAt)}　·　下次　${cfg.enabled ? date(solo.nextAt) : '暂停中'} ${cfg.enabled && solo.reason}</div>
      ${solo.lastError && html`<div class="error-banner">${solo.lastError}</div>`}
      ${solo.lastExperience && html`<details><summary>最近一次有内容的独处</summary><div class="body-text">${solo.lastExperience.summary}</div></details>`}
      ${life.running && html`<strong>${life.runner.routineReason}</strong>`}
      ${running && html`<pre>${life.runner.live?.text || '正在独处，等待输出…'}\n${life.runner.live?.tools?.join('\n')}</pre>`}
    </section>
    <${CandidatePanel} revision=${life.candidateRevision} onError=${onError} onRefresh=${onRefresh}/>
    <section class="card"><h3>生活时间线</h3><${Timeline} life=${life} openEval=${openEval}/></section>`;
}
