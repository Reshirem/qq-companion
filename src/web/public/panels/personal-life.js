import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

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
      <div><button class="btn sm" onClick=${() => open(f.path)}>${f.path.slice(prefix.length)}</button></div>`)}
  </div>`;
}

// Small offline Markdown subset. File contents always render as text.
function preview(content) {
  let code = false;
  return content.split('\n').map(line => {
    if (line.startsWith('```')) { code = !code; return null; }
    if (code) return html`<div class="mono">${line || ' '}</div>`;
    if (/^#{1,6} /.test(line)) return html`<h4>${line.replace(/^#+ /, '')}</h4>`;
    return html`<div>${line.replace(/^[-*] /, '• ') || ' '}</div>`;
  });
}

export function PersonalLife({ life, providers, fallback, openEval, onRefresh, onError }) {
  const running = life.runner?.routineKind === 'free_solo';
  const solo = life.runner?.solo || {};
  const cfg = life.freeSolo || {};
  const [form, setForm] = useState(cfg);
  const [items, setItems] = useState([]);
  const [files, setFiles] = useState([]);
  const [file, setFile] = useState(null);
  const [review, setReview] = useState(null);
  const [lines, setLines] = useState([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const update = patch => setForm(f => ({ ...f, ...patch }));
  const brain = form.brain;
  useEffect(() => setForm(cfg), [JSON.stringify(cfg)]);
  async function reload() {
    try {
      const [events, desk] = await Promise.all([apiFetch('/api/life/timeline'), apiFetch('/api/life/workspace')]);
      setItems(events.items);
      setFiles(desk.files);
    } catch (e) { onError(e.message); }
  }
  useEffect(() => { reload(); }, [solo.lastAt, life.state?.updatedAt, life.counts?.readyThoughts]);
  async function open(path) {
    try { setFile(await apiFetch('/api/life/workspace/file?path=' + encodeURIComponent(path))); }
    catch (e) { onError(e.message); }
  }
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
      await onRefresh();
    } catch (e) { onError(e.message); }
    finally { setBusy(false); }
  }
  return html`
    <section class="card life-home" style="grid-column:1/-1">
      <div class="topbar-group">
        <h3 style="margin:0">自主生活</h3>
        <span class="pill ${running ? 'ok' : ''}">${running ? '独处中' : cfg.enabled ? '自然安排' : '自动独处已暂停'}</span>
        <button class="btn primary" disabled=${busy || life.running} onClick=${() => post('solo/run')}>立即独处</button>
        <button class="btn" disabled=${busy} onClick=${() => post('config', { freeSolo: { enabled: !cfg.enabled } })}>${cfg.enabled ? '暂停自动独处' : '恢复自动独处'}</button>
        ${running && html`<button class="btn danger" disabled=${busy} onClick=${() => post('solo/cancel')}>中止本次</button>`}
      </div>
      <p>${life.state?.statusText || '还没有记录近况'} · 近期关注 ${life.state?.focus || '暂未记录'}</p>
      <div class="msg-meta">上次独处 ${date(solo.lastAt)} · ${solo.lastStatus || '尚未开始'}　下次 ${cfg.enabled ? date(solo.nextAt) + ' · ' + solo.reason : '暂停中'}</div>
      <p>${solo.lastError || solo.lastSummary}</p>
      ${life.running && html`<strong>${life.runner.routineReason}</strong>`}
      ${running && html`<pre>${life.runner.live?.text || '正在独处，等待输出…'}\n${life.runner.live?.tools.join('\n')}</pre>`}
      <details>
        <summary>独处节奏与模型</summary>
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
        <button class="btn" disabled=${busy || (brain && !brain.model.trim()) || form.minIntervalMin > form.maxIntervalMin} onClick=${() => post('config', {freeSolo: form})}>保存独处设置</button>
      </details>
    </section>
    <section class="card life-home">
      <h3>生活时间线</h3>
      <div class="life-scroll">
        ${!items.length && '暂无生活记录'}
        ${items.map((it,i) => html`
          ${(!i || day(items[i-1].at) !== day(it.at)) && html`<h4>${day(it.at)}</h4>`}
          <div class="life-entry"><span class="pill">${eventNames[it.kind]}</span>
            <time class="msg-meta">${new Date(it.at).toLocaleTimeString('zh-CN')}</time>
            ${it.evalId && html`<button class="btn sm" onClick=${() => openEval(it.evalId)}>留底 #${it.evalId}</button>`}
            <div>${it.summary}</div>
          </div>`)}
      </div>
    </section>
    <section class="card life-home">
      <div class="topbar-group"><h3>私人书桌</h3><button class="btn sm" onClick=${reload}>刷新</button></div>
      <div class="life-scroll">
        ${!files.length && '书桌还是空的'}
        ${files.slice(0,3).map(f => html`<div class="msg-meta"><button class="btn sm" onClick=${() => open(f.path)}>${f.path}</button> ${date(f.updatedAt)}</div>`)}
        <details><summary>全部文件 · ${files.length}</summary>${tree(files, open)}</details>
        ${file && html`<h4>${file.path} ${file.truncated ? '（部分预览）' : ''}</h4>
          <div style="white-space:pre-wrap">${/\.md$/i.test(file.path) ? preview(file.content) : file.content}</div>`}
      </div>
    </section>
    <details class="card life-home" style="grid-column:1/-1">
      <summary>历史记忆检查 · self.md</summary>
      <p>按工程命令和委派关键词找出可疑行。勾选想移除的行后核对预览，原始留底保留。</p>
      <button class="btn" disabled=${busy} onClick=${() => post('memory-review')}>检查自我笔记</button> ${notice}
      ${review && html`
        ${!review.candidates.length && ' 未发现匹配项'}
        ${review.candidates.map(c => html`<div><label><input type="checkbox" checked=${lines.includes(c.line)}
          onChange=${e => setLines(e.target.checked ? [...lines,c.line] : lines.filter(n => n !== c.line))}/>第 ${c.line} 行　${c.text}</label></div>`)}
        <div class="life-fields"><div>整理前<pre>${review.before}</pre></div>
          <div>整理后<pre>${review.before.split('\n').filter((_,i) => !lines.includes(i+1)).join('\n')}</pre></div></div>
        <button class="btn danger" disabled=${busy || !lines.length} onClick=${() => post('memory-review', {apply:true, revision:review.revision, lines})}>确认备份并移除 ${lines.length} 行</button>`}
    </details>`;
}
