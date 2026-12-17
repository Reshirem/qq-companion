import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

function fmtKb(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

export function RuntimePanel({ statusData, onRefresh, onError }) {
  const [promptPreview, setPromptPreview] = useState(null);
  const [agyModels, setAgyModels] = useState([]);
  const [resetOnSwitch, setResetOnSwitch] = useState(false);
  const [carryoverOnEngine, setCarryoverOnEngine] = useState(true);
  const [busy, setBusy] = useState(false);

  const rt = statusData?.runtime;
  const roles = statusData?.roles || [];
  const providers = statusData?.config?.providers || [];
  const fgCfg = statusData?.config?.brain?.foreground || { engine: 'grok', providerId: '', model: 'grok-4.7', reasoningEffort: 'low' };
  const delCfg = statusData?.config?.brain?.delegate || null;
  const evoCfg = statusData?.config?.brain?.evolution || { engine: 'agy', providerId: '', model: 'claude-opus-5-5-high', reasoningEffort: 'high' };
  const anchor = statusData?.identityAnchor || {};

  const [engine, setEngine] = useState(fgCfg.engine || 'grok');
  const [providerId, setProviderId] = useState(fgCfg.providerId || '');
  const [model, setModel] = useState(fgCfg.model || 'grok-4.7');
  const [effort, setEffort] = useState(fgCfg.reasoningEffort || 'low');

  const [delEnabled, setDelEnabled] = useState(Boolean(delCfg && delCfg.model));
  const [delEngine, setDelEngine] = useState(delCfg?.engine || 'native');
  const [delProviderId, setDelProviderId] = useState(delCfg?.providerId || fgCfg.providerId || providers[0]?.id || '');
  const [delModel, setDelModel] = useState(delCfg?.model || fgCfg.model || '');
  const [delEffort, setDelEffort] = useState(delCfg?.reasoningEffort || 'medium');

  const [anchorRole, setAnchorRole] = useState(anchor.lockedRoleName || '');
  const [anchorOwner, setAnchorOwner] = useState(anchor.ownerQQ || '');
  const [anchorRel, setAnchorRel] = useState(anchor.ownerRelationSummary || '');

  useEffect(() => {
    setEngine(fgCfg.engine || 'grok');
    setProviderId(fgCfg.providerId || '');
    setModel(fgCfg.model || '');
    setEffort(fgCfg.reasoningEffort || 'low');
  }, [fgCfg.engine, fgCfg.providerId, fgCfg.model, fgCfg.reasoningEffort]);

  useEffect(() => {
    setDelEnabled(Boolean(delCfg && delCfg.model));
    setDelEngine(delCfg?.engine || 'native');
    setDelProviderId(delCfg?.providerId || fgCfg.providerId || providers[0]?.id || '');
    setDelModel(delCfg?.model || fgCfg.model || '');
    setDelEffort(delCfg?.reasoningEffort || 'medium');
  }, [delCfg?.engine, delCfg?.providerId, delCfg?.model, delCfg?.reasoningEffort]);

  useEffect(() => {
    setAnchorRole(anchor.lockedRoleName || '');
    setAnchorOwner(anchor.ownerQQ || '');
    setAnchorRel(anchor.ownerRelationSummary || '');
  }, [anchor.lockedRoleName, anchor.ownerQQ, anchor.ownerRelationSummary]);

  async function loadPrompt() {
    try {
      const [p, agy] = await Promise.all([
        apiFetch('/api/prompt'),
        apiFetch('/api/brain/agy-catalog').catch(() => null),
      ]);
      setPromptPreview(p);
      if (agy?.models?.items) setAgyModels(agy.models.items);
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => { loadPrompt(); }, [rt?.roleName, rt?.engine]);

  async function applyForegroundBrain() {
    setBusy(true);
    try {
      await apiFetch('/api/brain/config', {
        method: 'POST',
        body: {
          foreground: {
            engine,
            providerId: engine === 'agy' ? '' : providerId,
            model: model.trim(),
            reasoningEffort: effort,
          },
          carryover: carryoverOnEngine,
        },
      });
      await onRefresh();
      await loadPrompt();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveDelegateBrain() {
    setBusy(true);
    try {
      await apiFetch('/api/brain/config', {
        method: 'POST',
        body: {
          delegate: delEnabled
            ? {
                engine: delEngine,
                providerId: delEngine === 'agy' ? '' : delProviderId,
                model: delModel.trim(),
                reasoningEffort: delEffort,
              }
            : null,
        },
      });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveAnchor() {
    setBusy(true);
    try {
      await apiFetch('/api/identity-anchor', {
        method: 'POST',
        body: {
          lockedRoleName: anchorRole.trim(),
          ownerQQ: anchorOwner.trim(),
          ownerRelationSummary: anchorRel.trim(),
        },
      });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function switchRole(roleName) {
    setBusy(true);
    try {
      await apiFetch('/api/runtime/role', {
        method: 'POST',
        body: { activeRole: roleName, resetSession: resetOnSwitch },
      });
      await onRefresh();
      await loadPrompt();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function resetSession() {
    setBusy(true);
    try {
      await apiFetch('/api/runtime/session/reset', { method: 'POST' });
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const meta = statusData?.promptMeta || { coreBytes: 0, roleBytes: 0, baseRoleBytes: 0, extendedRoleBytes: 0, hasExtendedRole: false };

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        <div class="card">
          <h3>可插拔前台主脑（支持跨引擎热切）</h3>
          <div class="msg-meta" style="margin-bottom:8px">
            <span class="pill ${rt?.state === 'ready' ? 'ok' : rt?.state === 'error' ? 'danger' : 'warn'}">
              ${rt?.engine || 'grok'} · ${rt?.state || 'unknown'}
            </span>
            <span class="pill mono">Trust：${rt?.trustTier || 'trusted'}</span>
            <span class="pill mono">Git：${rt?.gitCommit || '-'}</span>
            <span class="pill mono">RoleHash：${rt?.roleHash || '-'}</span>
          </div>
          <div class="msg-meta mono">Session：${rt?.sessionId || '（未创建）'}</div>
          <div class="msg-meta mono">
            上下文：${rt?.context?.tokens > 0 ? `${(rt.context.tokens / 1000).toFixed(1)}k tokens` : '尚无统计'}
            ${rt?.context?.chatMessages ? `（${rt.context.chatMessages} 条消息）` : ''}
          </div>
          ${rt?.lastError ? html`<div class="error-banner">${rt.lastError}</div>` : null}

          <div style="display:grid;gap:8px;margin-top:10px">
            <label>前台引擎
              <select value=${engine} onChange=${(e) => {
                const next = e.target.value;
                setEngine(next);
                if (next === 'agy' && (!model || model.startsWith('grok'))) setModel('claude-opus-5-5-medium');
                if (next === 'grok' && (!model || model.startsWith('claude') || model.startsWith('gemini'))) setModel('grok-4.7');
              }}>
                <option value="native">Native（Pi 引擎 · 全协议零折叠推荐）</option>
                <option value="agy">Antigravity CLI（agy · Claude Opus 5.5 / Gemini 4）</option>
                <option value="grok">Grok ACP（兼容旧版，可逐步弃用）</option>
              </select>
            </label>
            ${engine !== 'agy'
              ? html`
                <label>供应商渠道
                  <select value=${providerId} onChange=${(e) => setProviderId(e.target.value)}>
                    ${engine === 'grok' ? html`<option value="">Grok 官方默认</option>` : null}
                    ${providers.map((p) => html`<option value=${p.id}>${p.name} (${p.id})</option>`)}
                  </select>
                </label>`
              : null}
            <label>模型 ID
              ${engine === 'agy' && agyModels.length
                ? html`
                  <select value=${model} onChange=${(e) => setModel(e.target.value)}>
                    ${!agyModels.some((m) => m.id === model) && model ? html`<option value=${model}>${model}</option>` : null}
                    ${agyModels.map((m) => html`<option value=${m.id}>${m.label}</option>`)}
                  </select>`
                : html`<input value=${model} onInput=${(e) => setModel(e.target.value)} />`}
            </label>
            ${engine !== 'agy'
              ? html`
                <label>思考档
                  <select value=${effort} onChange=${(e) => setEffort(e.target.value)}>
                    ${['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((ef) => html`<option value=${ef}>${ef}</option>`)}
                  </select>
                </label>`
              : null}
            <label class="msg-meta">
              <input type="checkbox" checked=${carryoverOnEngine} onChange=${(e) => setCarryoverOnEngine(e.target.checked)} />
              跨引擎切换时自动整理中文接续摘要带入新主脑
            </label>
            <div class="topbar-group">
              <button class="btn primary" disabled=${busy || rt?.state === 'busy'} onClick=${applyForegroundBrain}>应用并热切前台主脑</button>
              <button class="btn" disabled=${busy || rt?.state === 'busy'} onClick=${resetSession}>重置新建会话</button>
            </div>
          </div>
        </div>

        <div class="card">
          <h3>日常委派子 Agent 大脑（与「自主成长」分离）</h3>
          <div class="msg-meta" style="margin-bottom:8px">
            承接前台 <span class="mono">sys_delegate</span>（调查/资料/重活）与 <span class="mono">solo</span> 预约，独立配置后不消耗「自主成长」的 <span class="mono">agy</span> 周配额。
          </div>
          <div style="display:grid;gap:8px">
            <label class="msg-meta">
              <input type="checkbox" checked=${delEnabled} onChange=${(e) => setDelEnabled(e.target.checked)} />
              启用独立委派大脑（关闭时默认跟随演进大脑 ${evoCfg.engine}/${evoCfg.model}）
            </label>
            ${delEnabled
              ? html`
                <label>委派引擎
                  <select value=${delEngine} onChange=${(e) => setDelEngine(e.target.value)}>
                    <option value="native">Native（Pi 引擎 · 全协议零折叠推荐）</option>
                    <option value="agy">Antigravity CLI（agy）</option>
                    <option value="grok">Grok ACP（兼容旧版）</option>
                  </select>
                </label>
                ${delEngine !== 'agy'
                  ? html`
                    <label>供应商渠道
                      <select value=${delProviderId} onChange=${(e) => setDelProviderId(e.target.value)}>
                        ${delEngine === 'grok' ? html`<option value="">Grok 官方默认</option>` : null}
                        ${providers.map((p) => html`<option value=${p.id}>${p.name} (${p.id})</option>`)}
                      </select>
                    </label>`
                  : null}
                <label>模型 ID
                  ${delEngine === 'agy' && agyModels.length
                    ? html`
                      <select value=${delModel} onChange=${(e) => setDelModel(e.target.value)}>
                        ${!agyModels.some((m) => m.id === delModel) && delModel ? html`<option value=${delModel}>${delModel}</option>` : null}
                        ${agyModels.map((m) => html`<option value=${m.id}>${m.label}</option>`)}
                      </select>`
                    : html`<input value=${delModel} onInput=${(e) => setDelModel(e.target.value)} placeholder="例如 gpt-6.3-astra 或 muse-ember-1.1" />`}
                </label>
                ${delEngine !== 'agy'
                  ? html`
                    <label>思考档
                      <select value=${delEffort} onChange=${(e) => setDelEffort(e.target.value)}>
                        ${['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((ef) => html`<option value=${ef}>${ef}</option>`)}
                      </select>
                    </label>`
                  : null}`
              : null}
            <button class="btn primary" disabled=${busy || (delEnabled && !delModel.trim())} onClick=${saveDelegateBrain}>保存委派大脑配置</button>
          </div>
        </div>

        <div class="card">
          <h3>最小身份锚点（号主专属锁定）</h3>
          <div class="msg-meta" style="margin-bottom:8px">
            AI 可自主演进角色细节、工具与源码，但无法越权改写下方核心身份锚点。
          </div>
          <div style="display:grid;gap:8px">
            <label>锁定角色名<input value=${anchorRole} onInput=${(e) => setAnchorRole(e.target.value)} placeholder="留空表示不锁角色切换" /></label>
            <label>锁定号主 QQ<input value=${anchorOwner} onInput=${(e) => setAnchorOwner(e.target.value)} placeholder="与 QQ 配置 ownerQQ 一致" /></label>
            <label>核心关系锚点（≤200字）<textarea rows="2" value=${anchorRel} onInput=${(e) => setAnchorRel(e.target.value)} placeholder="例如：角色与号主的固定归属与核心关系"></textarea></label>
            <button class="btn" disabled=${busy} onClick=${saveAnchor}>更新最小身份锚点</button>
          </div>
          <hr style="margin:12px 0;opacity:0.2" />
          <div class="msg-meta">
            core.md：${fmtKb(meta.coreBytes)} · 活跃角色：${rt?.roleName || '无'}
            ${rt?.roleName ? `（基础 ${fmtKb(meta.baseRoleBytes)}${meta.hasExtendedRole ? ` + 扩展 ${fmtKb(meta.extendedRoleBytes)}` : ''}）` : ''}
          </div>
        </div>

        <div class="card" style="grid-column: 1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
            <h3>角色卡切换（目录：${statusData?.config?.rolesDir || ''}）</h3>
            <label class="msg-meta" style="cursor:pointer">
              <input type="checkbox" checked=${resetOnSwitch} onChange=${(e) => setResetOnSwitch(e.target.checked)} />
              切换角色卡时顺便新开会话
            </label>
          </div>
          <div class="role-grid">
            <button class="role-btn ${!rt?.roleName ? 'active' : ''}" disabled=${busy || rt?.state === 'busy'} onClick=${() => switchRole('')}>
              <span>不使用角色卡（仅 core.md）</span>
              <span class="pill">基线</span>
            </button>
            ${roles.map((r) => html`
              <button class="role-btn ${rt?.roleName === r.name ? 'active' : ''}" disabled=${busy || rt?.state === 'busy'} onClick=${() => switchRole(r.name)}>
                <span>${r.name}</span>
                <span class="pill mono">
                  ${r.hasExtended ? `基础 ${fmtKb(r.baseBytes)} + 扩展 ${fmtKb(r.extendedBytes)}` : `基础 ${fmtKb(r.baseBytes ?? r.bytes)}`}
                </span>
              </button>
            `)}
          </div>
        </div>

        <div class="card" style="grid-column: 1 / -1">
          <h3>当前完整系统提示词预览（含已挂载 extensions/ 技能索引）</h3>
          <details class="msg-details">
            <summary>展开查看完整提示词（共 ${promptPreview?.prompt?.length || 0} 字符）</summary>
            <pre>${promptPreview?.prompt || ''}</pre>
          </details>
        </div>
      </div>
    </div>
  `;
}
