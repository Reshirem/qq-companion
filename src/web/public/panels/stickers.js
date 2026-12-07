import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, getToken } from '../api.js';

const html = htm.bind(h);

function previewUrl(packId, faceId) {
  return `/api/market-stickers/preview?packId=${encodeURIComponent(packId)}&faceId=${encodeURIComponent(faceId)}&token=${encodeURIComponent(getToken())}`;
}

export function StickersPanel({ statusData, onError }) {
  const [packs, setPacks] = useState([]);
  const [localIds, setLocalIds] = useState([]);
  const [query, setQuery] = useState('');
  const [previewPack, setPreviewPack] = useState(null);
  const [selectedPackId, setSelectedPackId] = useState('');
  const [editId, setEditId] = useState('');
  const [editDraft, setEditDraft] = useState({ desc: '', tags: '', usage: '' });
  const [visionProvider, setVisionProvider] = useState('opencode-go');
  const [visionModel, setVisionModel] = useState('gemini-4-argon');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const providers = statusData?.config?.providers || [{ id: 'opencode-go', name: 'OpenCode Go' }];

  async function loadPacks() {
    try {
      const data = await apiFetch('/api/market-stickers/packs');
      setPacks(data.packs || []);
      setLocalIds(data.localCandidateIds || []);
      if (!selectedPackId && data.packs?.length) setSelectedPackId(data.packs[0].id);
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => { loadPacks(); }, []);

  async function lookupPack(ref = query) {
    const clean = String(ref || '').trim();
    if (!clean) return;
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch(`/api/market-stickers/lookup?q=${encodeURIComponent(clean)}`);
      setPreviewPack(res.pack);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function installPack(packId) {
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/market-stickers/install', { method: 'POST', body: { packId } });
      await loadPacks();
      setPreviewPack(null);
      setSelectedPackId(res.pack?.id || packId);
      setNotice(`已安装商城包「${res.pack?.name || packId}」（${res.pack?.count || 0} 张）`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function removePack(packId, name) {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/market-stickers/remove', { method: 'POST', body: { packId } });
      await loadPacks();
      if (selectedPackId === packId) setSelectedPackId('');
      setNotice(`已移除商城包「${name || packId}」`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function annotatePack(packId) {
    setBusy(true);
    setNotice('');
    try {
      const res = await apiFetch('/api/market-stickers/annotate', {
        method: 'POST',
        body: { packId, providerId: visionProvider, model: visionModel },
      });
      await loadPacks();
      setNotice(`AI 视觉补全完成：已更新 ${res.annotated}/${res.total} 张表情的画面与用法说明`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveStickerEdit(stickerId) {
    setBusy(true);
    try {
      await apiFetch('/api/market-stickers/edit', {
        method: 'POST',
        body: { stickerId, desc: editDraft.desc, tags: editDraft.tags, usage: editDraft.usage },
      });
      setEditId('');
      await loadPacks();
      setNotice('表情说明已更新');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const activePack = packs.find((p) => p.id === selectedPackId) || packs[0] || null;
  const installedSet = new Set(packs.map((p) => p.id));
  const uninstalledLocal = localIds.filter((id) => !installedSet.has(id));

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        ${notice ? html`<div class="ok-banner" style="grid-column:1 / -1">${notice}</div>` : null}

        <div class="card" style="grid-column:1 / -1">
          <h3>导入 QQ 商城表情包（纯商城模式 · 原生 mface 优先发送，缺包自动原图兜底）</h3>
          <div class="topbar-group">
            <input
              style="flex:1;min-width:260px"
              placeholder="粘贴商城包 ID（如 249046）或 QQ 商城详情链接…"
              value=${query}
              onInput=${(e) => setQuery(e.target.value)}
              onKeyDown=${(e) => { if (e.key === 'Enter') lookupPack(); }}
            />
            <button class="btn" disabled=${busy || !query.trim()} onClick=${() => lookupPack()}>预览清单</button>
            <button class="btn primary" disabled=${busy || !query.trim()} onClick=${() => installPack(query.trim())}>直接安装</button>
          </div>
          ${uninstalledLocal.length ? html`
            <div class="topbar-group" style="font-size:12px">
              <span style="color:var(--muted)">检测到本机商城包 ID（点击预览）：</span>
              ${uninstalledLocal.slice(0, 12).map((id) => html`
                <button class="btn sm mono" disabled=${busy} onClick=${() => { setQuery(id); lookupPack(id); }}>${id}</button>
              `)}
            </div>
          ` : null}

          ${previewPack ? html`
            <div style="border-top:1px solid var(--border);padding-top:10px;display:flex;flex-direction:column;gap:10px">
              <div class="topbar-group" style="justify-content:space-between">
                <span><strong>${previewPack.name}</strong> <span class="mono" style="color:var(--muted)">(#${previewPack.id} · ${previewPack.count} 张)</span></span>
                <div class="topbar-group">
                  ${previewPack.installed
                    ? html`<span class="pill ok">已安装</span>`
                    : html`<button class="btn primary sm" disabled=${busy} onClick=${() => installPack(previewPack.id)}>安装此包</button>`}
                  <button class="btn sm" onClick=${() => setPreviewPack(null)}>关闭预览</button>
                </div>
              </div>
              <div class="sticker-grid">
                ${(previewPack.items || []).slice(0, 16).map((item) => html`
                  <div class="sticker-card">
                    <img src=${previewUrl(previewPack.id, item.faceId)} loading="lazy" alt=${item.name} />
                    <div style="font-size:12px;text-align:center">${item.name || item.desc}</div>
                  </div>
                `)}
              </div>
            </div>
          ` : null}
        </div>

        <div class="card" style="grid-column:1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <h3>已安装商城表情包（${packs.length} 个）</h3>
            ${activePack ? html`
              <div class="topbar-group">
                <select value=${visionProvider} onChange=${(e) => setVisionProvider(e.target.value)}>
                  ${providers.map((p) => html`<option value=${p.id}>${p.name}</option>`)}
                </select>
                <input class="mono" style="width:150px" value=${visionModel} placeholder="视觉模型" onInput=${(e) => setVisionModel(e.target.value)} />
                <button class="btn sm" disabled=${busy} onClick=${() => annotatePack(activePack.id)}>AI 视觉补全注解</button>
                <button class="btn sm danger" disabled=${busy} onClick=${() => removePack(activePack.id, activePack.name)}>移除此包</button>
              </div>
            ` : null}
          </div>

          ${!packs.length
            ? html`<div class="empty">尚未安装商城表情包，可在上方输入包 ID 或点本机检测到的包一键安装。</div>`
            : html`
              <div class="topbar-group">
                ${packs.map((p) => html`
                  <button
                    class="btn ${activePack?.id === p.id ? 'primary' : ''}"
                    onClick=${() => { setSelectedPackId(p.id); setEditId(''); }}
                  >${p.name} (${p.count})</button>
                `)}
              </div>
              ${activePack ? html`
                <div class="sticker-grid">
                  ${(activePack.items || []).map((item) => html`
                    <div class="sticker-card">
                      <img src=${previewUrl(activePack.id, item.faceId)} loading="lazy" alt=${item.name} />
                      <div style="font-size:12px;font-weight:500">${item.desc}</div>
                      ${item.usage ? html`<div style="font-size:11px;color:var(--muted)">用法：${item.usage}</div>` : null}
                      <div style="display:flex;gap:4px;flex-wrap:wrap">
                        ${(item.tags || []).map((t) => html`<span class="pill">${t}</span>`)}
                      </div>
                      ${editId === item.id ? html`
                        <input placeholder="画面描述" value=${editDraft.desc} onInput=${(e) => setEditDraft({ ...editDraft, desc: e.target.value })} />
                        <input placeholder="标签（逗号分隔）" value=${editDraft.tags} onInput=${(e) => setEditDraft({ ...editDraft, tags: e.target.value })} />
                        <input placeholder="适用聊天场景" value=${editDraft.usage} onInput=${(e) => setEditDraft({ ...editDraft, usage: e.target.value })} />
                        <div class="topbar-group">
                          <button class="btn sm primary" disabled=${busy} onClick=${() => saveStickerEdit(item.id)}>存</button>
                          <button class="btn sm" onClick=${() => setEditId('')}>取消</button>
                        </div>
                      ` : html`
                        <button
                          class="btn sm"
                          onClick=${() => {
                            setEditId(item.id);
                            setEditDraft({ desc: item.desc || '', tags: (item.tags || []).join(', '), usage: item.usage || '' });
                          }}
                        >编辑说明</button>
                      `}
                    </div>
                  `)}
                </div>
              ` : null}
            `}
        </div>
      </div>
    </div>
  `;
}
