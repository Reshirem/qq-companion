import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, formatRoleProfileNotice } from '../api.js';

const html = htm.bind(h);

export function RuntimePanel({ statusData, onRefresh, onError }) {
  const [promptPreview, setPromptPreview] = useState(null);
  const [resetOnSwitch, setResetOnSwitch] = useState(false);
  const [busy, setBusy] = useState(false);

  const rt = statusData?.runtime;
  const rp = statusData?.decisionRoleProfile;
  const rpNotice = formatRoleProfileNotice(rp);
  const roles = statusData?.roles || [];
  const meta = statusData?.promptMeta || { coreBytes: 0, roleBytes: 0, coreOverBudget: false };
  const budgetPct = Math.min(100, Math.round((meta.coreBytes / 5120) * 100));

  async function loadPrompt() {
    try {
      setPromptPreview(await apiFetch('/api/prompt'));
    } catch (err) {
      onError(err.message);
    }
  }

  useEffect(() => { loadPrompt(); }, [rt?.roleName]);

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

  async function distillRoleProfile() {
    setBusy(true);
    try {
      const res = await apiFetch('/api/scheduler/gate/distill', { method: 'POST', body: {} });
      await onRefresh();
      if (!res?.ok && res?.message) onError(`唤醒画像提炼失败：${res.message}`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        <div class="card">
          <h3>ACP 常驻引擎状态</h3>
          <div class="msg-meta">
            <span class="pill ${rt?.state === 'ready' ? 'ok' : rt?.state === 'error' ? 'danger' : 'warn'}">
              状态：${rt?.state || 'unknown'}
            </span>
            <span class="pill">PID：${rt?.pid ?? 'n/a'}</span>
          </div>
          <div class="msg-meta mono">Session：${rt?.sessionId || '（未创建）'}</div>
          <div class="msg-meta mono">模型：${rt?.model || '-'} · 思考：${rt?.reasoningEffort || '-'}</div>
          <div class="msg-meta mono">
            当前上下文：${rt?.context?.tokens > 0 ? `${(rt.context.tokens / 1000).toFixed(1)}k tokens` : '尚无统计'}
            ${rt?.context?.chatMessages ? `（${rt.context.chatMessages} 条消息）` : ''}
            ${rt?.context?.lastCompaction
              ? ` · 上次压缩 ${(rt.context.lastCompaction.before / 1000).toFixed(1)}k → ${(rt.context.lastCompaction.after / 1000).toFixed(1)}k`
              : ''}
          </div>
          ${rt?.lastError ? html`<div class="error-banner">${rt.lastError}</div>` : null}
          <div class="topbar-group">
            <button class="btn" disabled=${busy || rt?.state === 'busy'} onClick=${resetSession}>
              重置并新建会话
            </button>
          </div>
        </div>

        <div class="card">
          <h3>核心提示词硬预算（上限 5 KB）</h3>
          <div class="msg-meta">
            <span>prompts/core.md：${meta.coreBytes} B / 5120 B（${budgetPct}%）</span>
            <span class="pill ${meta.coreOverBudget ? 'danger' : 'ok'}">
              ${meta.coreOverBudget ? '超出预算' : '健康'}
            </span>
          </div>
          <div class="bar"><span class=${meta.coreOverBudget ? 'over' : ''} style="width:${budgetPct}%"></span></div>
          <div class="msg-meta">当前角色卡：${rt?.roleName || '无'}（${meta.roleBytes} B）</div>
          ${rpNotice ? html`
            <div class="warn-banner" style="margin-top:8px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
              <span>${rpNotice}</span>
              <button class="btn sm primary" disabled=${busy} onClick=${distillRoleProfile}>手动提炼画像</button>
            </div>
          ` : null}
        </div>

        <div class="card" style="grid-column: 1 / -1">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
            <h3>角色卡切换（读取目录：${statusData?.config?.rolesDir || ''}）</h3>
            <label class="msg-meta" style="cursor:pointer">
              <input
                type="checkbox"
                checked=${resetOnSwitch}
                onChange=${(e) => setResetOnSwitch(e.target.checked)}
              />
              切换角色卡时顺便新开会话
            </label>
          </div>
          <div class="role-grid">
            <button
              class="role-btn ${!rt?.roleName ? 'active' : ''}"
              disabled=${busy || rt?.state === 'busy'}
              onClick=${() => switchRole('')}
            >
              <span>不使用角色卡（仅 core.md）</span>
              <span class="pill">纯净基线</span>
            </button>
            ${roles.map((r) => html`
              <button
                class="role-btn ${rt?.roleName === r.name ? 'active' : ''}"
                disabled=${busy || rt?.state === 'busy'}
                onClick=${() => switchRole(r.name)}
              >
                <span>${r.name}</span>
                <span class="pill mono">${(r.bytes / 1024).toFixed(1)} KB</span>
              </button>
            `)}
          </div>
        </div>

        <div class="card" style="grid-column: 1 / -1">
          <h3>当前注入给 Grok 的完整 systemPromptOverride 预览</h3>
          <details class="msg-details">
            <summary>展开查看完整提示词（共 ${promptPreview?.prompt?.length || 0} 字符）</summary>
            <pre>${promptPreview?.prompt || ''}</pre>
          </details>
        </div>
      </div>
    </div>
  `;
}
