import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

const KIND_GROUPS = [
  { kind: 'self', label: '自我笔记（self.md）' },
  { kind: 'scope', label: '群聊 / 私聊（scopes/）' },
  { kind: 'person', label: '人物备注（people/）' },
  { kind: 'diary', label: '月度记录（diary/）' },
];

const TEXT_ENCODER = new TextEncoder();

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

function fmtDateTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function MemoryPanel({ statusData, onRefresh, onError }) {
  const [docs, setDocs] = useState([]);
  const [selectedTarget, setSelectedTarget] = useState('');
  const [activeDoc, setActiveDoc] = useState(null);
  const [editText, setEditText] = useState('');
  const [newTargetInput, setNewTargetInput] = useState('');
  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState('');
  const [searchResult, setSearchResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const memStatus = statusData?.memory || null;
  const enabled = Boolean(memStatus?.enabled);
  const liveBytes = TEXT_ENCODER.encode(editText).length;
  const isDirty = Boolean(activeDoc && editText !== activeDoc.content);
  const titleByTarget = Object.fromEntries(docs.filter((d) => d.title).map((d) => [d.target, d.title]));
  const activeTitle = activeDoc ? (activeDoc.title || titleByTarget[activeDoc.target] || '') : '';

  async function loadIndex(keepSelection = true) {
    try {
      const res = await apiFetch('/api/memory/index?admin=1');
      const items = res?.result?.items || [];
      setDocs(items);
      if (!keepSelection || !selectedTarget) {
        const first = items[0]?.target || '';
        if (first) await openTarget(first);
      }
    } catch (err) {
      onError(err.message);
    }
  }

  async function openTarget(target) {
    const clean = String(target || '').trim();
    if (!clean) return;
    setNotice('');
    try {
      const res = await apiFetch('/api/memory/read', {
        method: 'POST',
        body: { target: clean, admin: true },
      });
      const doc = res?.result;
      if (!doc) return;
      setSelectedTarget(doc.target);
      setActiveDoc(doc);
      setEditText(doc.content || '');
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => {
    loadIndex(false);
  }, []);

  async function toggleEnabled(nextEnabled) {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/memory/config', {
        method: 'POST',
        body: { enabled: nextEnabled },
      });
      await onRefresh();
      setNotice(nextEnabled ? '已启用本地长期记忆（MCP 工具已放行）' : '已关闭本地长期记忆（MCP 读写暂停，控制台仍可查看编辑）');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function rebuildIndex() {
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/memory/reindex', { method: 'POST' });
      await onRefresh();
      await loadIndex(true);
      setNotice(`已完成 FTS5 全文索引重建（共 ${res.docCount ?? 0} 篇文档）`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function runSearch() {
    const q = query.trim();
    if (!q) {
      setSearchResult(null);
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/memory/search', {
        method: 'POST',
        body: {
          query: q,
          scope: scopeFilter.trim() || undefined,
          limit: 15,
          admin: true,
        },
      });
      setSearchResult(res?.result || { query: q, scope: scopeFilter.trim(), hits: [] });
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveDoc() {
    if (!activeDoc) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/memory/write', {
        method: 'POST',
        body: { target: activeDoc.target, content: editText },
      });
      await onRefresh();
      await loadIndex(true);
      await openTarget(activeDoc.target);
      setNotice(`已保存 ${activeDoc.relPath} 并更新索引`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteDoc() {
    if (!activeDoc || !activeDoc.found) return;
    if (!window.confirm(`确定删除长期记忆文件 ${activeDoc.relPath} 吗？删除后无法在页面直接恢复。`)) return;
    setBusy(true);
    setNotice('');
    try {
      const removedPath = activeDoc.relPath;
      await apiFetch('/api/memory/delete', {
        method: 'POST',
        body: { target: activeDoc.target },
      });
      setActiveDoc(null);
      setSelectedTarget('');
      setEditText('');
      await onRefresh();
      await loadIndex(false);
      setNotice(`已删除 ${removedPath}`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenNewTarget() {
    const clean = newTargetInput.trim();
    if (!clean) return;
    await openTarget(clean);
    setNewTargetInput('');
  }

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        ${notice ? html`<div class="ok-banner" style="grid-column:1 / -1">${notice}</div>` : null}

        <div class="card" style="grid-column:1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <h3>本地长期记忆（活页纸 Markdown + SQLite FTS5）</h3>
            <div class="topbar-group">
              <span class="pill ${enabled ? 'ok' : ''}">${enabled ? '已启用' : '已关闭'}</span>
              <span class="pill mono">${memStatus?.docCount ?? docs.length} 篇 · ${fmtBytes(memStatus?.totalBytes ?? 0)}</span>
              <button class="btn sm" disabled=${busy} onClick=${rebuildIndex}>重建索引</button>
              <button class="btn sm" disabled=${busy} onClick=${() => { onRefresh(); loadIndex(true); }}>刷新</button>
            </div>
          </div>
          <div class="check-row" style="margin-top:8px">
            <label>
              <input
                type="checkbox"
                checked=${enabled}
                disabled=${busy}
                onChange=${(e) => toggleEnabled(e.target.checked)}
              />
              启用长期记忆 MCP 工具（memory_index / memory_read / memory_search / memory_note）
            </label>
          </div>
          <div class="msg-meta" style="margin-top:4px;font-size:12px">
            真源目录：<span class="mono">state/memory/</span>（可直接用外部编辑器修改，读取或检索时自动同步索引；聊天原文保留在只读 QQ 数据库，不重复拷贝）。
          </div>
        </div>

        <div class="card" style="grid-column:1 / -1">
          <h3>全文检索（支持中文 3 字以上 trigram 索引与 1～2 字子串回退）</h3>
          <div style="display:grid;grid-template-columns:2fr 1fr auto auto;gap:8px;margin-top:8px">
            <input
              placeholder="输入关键词（空格分隔多词）…"
              value=${query}
              onInput=${(e) => setQuery(e.target.value)}
              onKeyDown=${(e) => { if (e.key === 'Enter') runSearch(); }}
            />
            <input
              class="mono"
              placeholder="可选作用域：self / group:群号 / private:QQ号"
              value=${scopeFilter}
              onInput=${(e) => setScopeFilter(e.target.value)}
              onKeyDown=${(e) => { if (e.key === 'Enter') runSearch(); }}
            />
            <button class="btn primary" disabled=${busy || !query.trim()} onClick=${runSearch}>检索</button>
            ${searchResult ? html`<button class="btn" onClick=${() => setSearchResult(null)}>清空</button>` : null}
          </div>
          ${searchResult ? html`
            <div style="margin-top:10px;display:flex;flex-direction:column;gap:6px;max-height:240px;overflow:auto">
              <div class="msg-meta mono">
                关键词「${searchResult.query}」${searchResult.scope ? ` · 作用域 ${searchResult.scope}` : ''} · 命中 ${(searchResult.hits || []).length} 篇
              </div>
              ${!(searchResult.hits || []).length
                ? html`<div class="empty">没有匹配的记忆片段</div>`
                : searchResult.hits.map((hit) => html`
                  <div
                    style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;cursor:pointer"
                    onClick=${() => openTarget(hit.target)}
                  >
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                      <strong style="font-size:12.5px">
                        ${titleByTarget[hit.target] ? html`${titleByTarget[hit.target]} <span class="mono" style="opacity:0.7;font-weight:400">(${hit.relPath})</span>` : html`<span class="mono">${hit.relPath}</span>`}
                      </strong>
                      <span class="pill mono">${hit.target}</span>
                    </div>
                    ${(hit.snippets || []).map((line) => html`
                      <div style="font-size:12px;margin-top:4px;opacity:0.9;line-height:1.45">${line}</div>
                    `)}
                  </div>
                `)}
            </div>
          ` : null}
        </div>

        <div class="card" style="grid-column:1 / -1">
          <div style="display:grid;grid-template-columns:280px 1fr;gap:14px;min-height:420px">
            <div style="display:flex;flex-direction:column;gap:8px;border:1px solid var(--border);border-radius:8px;padding:8px;max-height:600px;overflow:auto">
              <div style="display:flex;gap:6px">
                <input
                  class="mono"
                  style="font-size:12px"
                  placeholder="新建/打开，如 group:12345"
                  value=${newTargetInput}
                  onInput=${(e) => setNewTargetInput(e.target.value)}
                  onKeyDown=${(e) => { if (e.key === 'Enter') handleOpenNewTarget(); }}
                />
                <button class="btn sm" disabled=${busy || !newTargetInput.trim()} onClick=${handleOpenNewTarget}>打开</button>
              </div>
              ${KIND_GROUPS.map((grp) => {
                const list = docs.filter((d) => d.kind === grp.kind);
                return html`
                  <div>
                    <div class="msg-meta" style="font-size:11.5px;margin:4px 2px"><strong>${grp.label}</strong>（${list.length}）</div>
                    ${!list.length
                      ? html`<div style="font-size:11.5px;color:var(--muted);padding:2px 6px">暂无文件</div>`
                      : list.map((d) => {
                        const overSoft = d.softLimitBytes > 0 && d.bytes > d.softLimitBytes;
                        return html`
                          <button
                            class="btn sm ${selectedTarget === d.target ? 'primary' : ''}"
                            style="width:100%;justify-content:space-between;margin-bottom:4px;text-align:left;gap:6px"
                            title=${d.title ? `${d.title} (${d.target})` : d.target}
                            onClick=${() => openTarget(d.target)}
                          >
                            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0">
                              ${d.title
                                ? html`<span>${d.title}</span> <span class="mono" style="opacity:0.65;font-size:11px">${d.target}</span>`
                                : html`<span class="mono">${d.target}</span>`}
                            </span>
                            <span class="mono" style="font-size:11px;flex-shrink:0;opacity:${overSoft ? '1' : '0.75'};color:${overSoft ? 'var(--warn, #e0a030)' : 'inherit'}">
                              ${fmtBytes(d.bytes)}${d.softLimitBytes > 0 ? `/${fmtBytes(d.softLimitBytes)}` : ''}
                            </span>
                          </button>
                        `;
                      })}
                  </div>
                `;
              })}
            </div>

            <div style="display:flex;flex-direction:column;gap:8px;border:1px solid var(--border);border-radius:8px;padding:10px 12px">
              ${activeDoc ? html`
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                  <div>
                    ${activeTitle ? html`<strong style="margin-right:8px">${activeTitle}</strong>` : null}
                    <strong class="mono" style=${activeTitle ? 'opacity:0.75;font-weight:500' : ''}>${activeDoc.relPath}</strong>
                    <span class="msg-meta mono" style="margin-left:8px;font-size:12px">
                      ${fmtBytes(liveBytes)}${activeDoc.softLimitBytes > 0 ? ` / 软上限 ${fmtBytes(activeDoc.softLimitBytes)}` : ''}
                      ${activeDoc.found ? ` · 更新于 ${fmtDateTime(activeDoc.updatedAt)}` : ' · 尚未创建（保存即新建）'}
                    </span>
                    ${isDirty ? html`<span class="pill warn" style="margin-left:6px">未保存</span>` : null}
                  </div>
                  <div class="topbar-group">
                    <button class="btn sm primary" disabled=${busy || !isDirty} onClick=${saveDoc}>保存</button>
                    <button class="btn sm" disabled=${busy || !isDirty} onClick=${() => setEditText(activeDoc.content || '')}>还原</button>
                    ${activeDoc.found ? html`<button class="btn sm danger" disabled=${busy} onClick=${deleteDoc}>删除</button>` : null}
                  </div>
                </div>
                <textarea
                  class="mono"
                  style="width:100%;flex:1;min-height:380px;resize:vertical;padding:10px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font-size:12.5px;line-height:1.6"
                  value=${editText}
                  placeholder=${activeDoc.kind === 'person'
                    ? '可选顶部身份栏：\n---\nname: 常用称呼\naliases: 外号1, 外号2\nrelation: 简短关系\nuserIds: 关联小号QQ\n---\n# 人物笔记\n\n## 基本印象\n...\n\n## group:群号\n...'
                    : '在此编写或修订 Markdown 活页纸笔记…'}
                  onInput=${(e) => setEditText(e.target.value)}
                ></textarea>
              ` : html`
                <div class="empty" style="margin:auto">点击左侧活页纸查看或编辑，也可在左上角输入目标（如 self、group:群号、private:QQ号、person:QQ号、diary:YYYY-MM）新建。</div>
              `}
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}
