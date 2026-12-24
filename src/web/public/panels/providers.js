import { CliChannel, ChannelTest, useRouting } from './channels.js';
import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

const MODEL_PRESETS = [
  { id: 'gemini-decision-1', label: 'gemini-decision-1（推荐 · 精准读空气）' },
  { id: 'jev-1.14', label: 'jev-1.14（极速省流 · 推荐兜底）' },
  { id: 'gpt-6-luna-decision', label: 'gpt-6-luna-decision（备选）' },
];

const EMPTY_PROVIDER = {
  enabled: true,
  id: '',
  name: '',
  preset: 'custom',
  wireApi: 'openai-completions',
  baseUrl: '',
  systemOneUrl: '',
  apiKey: '',
  apiKeyEnv: '',
  clearApiKey: false,
  isNew: true,
};

export function localGateProvider(providers) {
  let id = 'local-gate';
  for (let n = 2; providers.some(p => p.id === id); n++) id = 'local-gate-' + n;
  return { ...EMPTY_PROVIDER, id, name: '本机纯文本门卫', baseUrl: 'http://127.0.0.1:11434/v1' };
}

export function isLocalGateProvider(p) {
  if (p?.preset !== 'custom' || p.wireApi !== 'openai-completions' || p.systemOneUrl) return false;
  try {
    const url = new URL(p.baseUrl);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export function localGateDraft(gate, provider) {
  return { ...gate, providerId: provider.id, model: '', fallbackModel: '', includeImages: false };
}

export function ProvidersPanel({ view, statusData, onRefresh, onError }) {
  const [gateDraft, setGateDraft] = useState(null);
  const [webDraft, setWebDraft] = useState(null);
  const [webTestResult, setWebTestResult] = useState(null);
  const [provForm, setProvForm] = useState(EMPTY_PROVIDER);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [testResult, setTestResult] = useState(null);
  const [gateModels, setGateModels] = useState({ providerId: '', loading: false, models: [], error: '' });

  const providers = statusData?.config?.providers || [];
  const [routing, setRouting, refreshRouting] = useRouting(view === 'providers', JSON.stringify(providers), onError);
  const hasGateRoute = Boolean(statusData?.config?.brain?.routes?.gate);
  const localProviders = providers.filter(p => p.enabled !== false && isLocalGateProvider(p));
  const localSelected = localProviders.some(p => p.id === gateDraft?.providerId);
  const gs = statusData?.scheduler?.gateStats || {};
  const baseRole = statusData?.decisionBaseRole || null;
  const ws = statusData?.webSearch || null;

  useEffect(() => {
    if (!ws) return;
    setWebDraft({
      enabled: Boolean(ws.enabled),
      priority: ws.priority || 'tavily-first',
      tavilyApiKey: '',
      tavilyApiKeyEnv: ws.tavilyApiKeyEnv || 'TAVILY_API_KEY',
      clearTavilyApiKey: false,
      deepseekApiKey: '',
      deepseekApiKeyEnv: ws.deepseekApiKeyEnv || 'DEEPSEEK_API_KEY',
      clearDeepseekApiKey: false,
      deepseekBaseUrl: ws.deepseekBaseUrl || 'https://api.deepseek.com/anthropic/v1',
      deepseekModel: ws.deepseekModel || 'deepseek-v4-flash',
      bingFallback: ws.bingFallback !== false,
      maxResults: Number(ws.maxResults ?? 5),
      maxFetchChars: Number(ws.maxFetchChars ?? 5000),
    });
  }, [ws?.enabled, ws?.priority, ws?.hasSavedTavilyKey, ws?.hasSavedDeepseekKey, ws?.tavilyApiKeyEnv, ws?.deepseekApiKeyEnv, ws?.deepseekBaseUrl, ws?.deepseekModel, ws?.bingFallback, ws?.maxResults, ws?.maxFetchChars]);

  useEffect(() => {
    const g = statusData?.config?.decisionGate;
    if (!g) return;
    setGateDraft({
      enabled: Boolean(g.enabled),
      dryRun: g.dryRun !== false,
      providerId: g.providerId || 'opencode-go',
      model: g.model || 'gemini-decision-1',
      fallbackModel: g.fallbackModel || '',
      ignoreConfidence: Number(g.ignoreConfidence ?? 0.78),
      contextMessages: Number(g.contextMessages ?? 10),
      timeoutMs: Number(g.timeoutMs ?? 5000),
      includeImages: g.includeImages !== false,
      ignoreIdleLoneSticker: g.ignoreIdleLoneSticker !== false,
      useBaseRoleCard: g.useBaseRoleCard !== false,
      roleWakeHint: g.roleWakeHint || '',
    });
  }, [JSON.stringify(statusData?.config?.decisionGate)]);

  async function loadGateModels(providerId, force = false) {
    const pid = String(providerId || '').trim();
    if (!pid) return;
    setGateModels((prev) => ({
      providerId: pid,
      loading: true,
      models: prev.providerId === pid ? prev.models : [],
      error: '',
    }));
    try {
      const res = await apiFetch(`/api/providers/models?id=${encodeURIComponent(pid)}${force ? '&refresh=1' : ''}`);
      setGateModels((prev) => {
        if (prev.providerId !== pid) return prev;
        return {
          providerId: pid,
          loading: false,
          models: Array.isArray(res?.models) ? res.models : [],
          error: res?.ok ? '' : (res?.message || '拉取失败'),
        };
      });
    } catch (err) {
      setGateModels((prev) => (prev.providerId === pid ? { ...prev, loading: false, error: err.message } : prev));
    }
  }

  useEffect(() => {
    if (view === 'gate' && gateDraft?.providerId) void loadGateModels(gateDraft.providerId);
  }, [gateDraft?.providerId]);

  function selectProviderForEdit(p) {
    setProvForm({
      enabled: p.enabled !== false,
      id: p.id,
      name: p.name,
      preset: p.preset,
      wireApi: p.wireApi || 'openai-completions',
      baseUrl: p.baseUrl || '',
      systemOneUrl: p.systemOneUrl || '',
      apiKey: '',
      apiKeyEnv: p.apiKeyEnv || '',
      clearApiKey: false,
      hasSavedConfigKey: Boolean(p.hasSavedConfigKey),
      isNew: false,
    });
    setNotice('');
  }

  async function saveProvider() {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/providers', {
        method: 'POST',
        body: {
          enabled: provForm.enabled,
          id: provForm.id,
          createOnly: provForm.isNew,
          name: provForm.name,
          preset: provForm.preset,
          wireApi: provForm.wireApi,
          baseUrl: provForm.baseUrl,
          systemOneUrl: provForm.systemOneUrl,
          apiKey: provForm.apiKey,
          apiKeyEnv: provForm.apiKeyEnv,
          clearApiKey: provForm.clearApiKey,
        },
      });
      await onRefresh();
      setProvForm((prev) => ({ ...prev, apiKey: '', clearApiKey: false, isNew: false }));
      setNotice(`供应商「${provForm.id}」已保存`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteProvider(id) {
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/providers/delete', { method: 'POST', body: { id } });
      await onRefresh();
      if (provForm.id === id) setProvForm(EMPTY_PROVIDER);
      setNotice(`已删除供应商「${id}」`);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveGate() {
    if (!gateDraft) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/scheduler/gate', {
        method: 'POST',
        body: {
          enabled: gateDraft.enabled,
          dryRun: gateDraft.dryRun,
          providerId: gateDraft.providerId,
          model: gateDraft.model,
          ...(!hasGateRoute && {fallbackModel:gateDraft.fallbackModel}),
          ignoreConfidence: Number(gateDraft.ignoreConfidence),
          contextMessages: Number(gateDraft.contextMessages),
          timeoutMs: Number(gateDraft.timeoutMs),
          includeImages: gateDraft.includeImages,
          ignoreIdleLoneSticker: gateDraft.ignoreIdleLoneSticker,
          useBaseRoleCard: gateDraft.useBaseRoleCard,
          roleWakeHint: gateDraft.roleWakeHint,
        },
      });
      await onRefresh();
      setNotice('决策守门员配置已保存');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => setTestResult(null), [gateDraft?.providerId, gateDraft?.model]);

  async function runGateTest() {
    if (!gateDraft) return;
    setBusy(true);
    setTestResult(null);
    try {
      const res = await apiFetch('/api/scheduler/gate/test', {
        method: 'POST',
        body: {
          providerId: gateDraft.providerId,
          model: gateDraft.model,
          timeoutMs: Number(gateDraft.timeoutMs),
        },
      });
      setTestResult(res);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveWebSearch() {
    if (!webDraft) return;
    setBusy(true);
    setNotice('');
    try {
      await apiFetch('/api/web/config', {
        method: 'POST',
        body: {
          enabled: webDraft.enabled,
          priority: webDraft.priority,
          tavilyApiKey: webDraft.tavilyApiKey,
          tavilyApiKeyEnv: webDraft.tavilyApiKeyEnv,
          clearTavilyApiKey: webDraft.clearTavilyApiKey,
          deepseekApiKey: webDraft.deepseekApiKey,
          deepseekApiKeyEnv: webDraft.deepseekApiKeyEnv,
          clearDeepseekApiKey: webDraft.clearDeepseekApiKey,
          deepseekBaseUrl: webDraft.deepseekBaseUrl,
          deepseekModel: webDraft.deepseekModel,
          bingFallback: webDraft.bingFallback,
          maxResults: Number(webDraft.maxResults),
          maxFetchChars: Number(webDraft.maxFetchChars),
        },
      });
      await onRefresh();
      setWebDraft((prev) => (prev ? { ...prev, tavilyApiKey: '', deepseekApiKey: '', clearTavilyApiKey: false, clearDeepseekApiKey: false } : prev));
      setNotice('联网查资料（Web MCP）配置已保存');
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function runWebTest() {
    if (!webDraft) return;
    setBusy(true);
    setWebTestResult(null);
    try {
      const res = await apiFetch('/api/web/test', {
        method: 'POST',
        body: {
          priority: webDraft.priority,
          tavilyApiKey: webDraft.tavilyApiKey,
          tavilyApiKeyEnv: webDraft.tavilyApiKeyEnv,
          deepseekApiKey: webDraft.deepseekApiKey,
          deepseekApiKeyEnv: webDraft.deepseekApiKeyEnv,
          deepseekBaseUrl: webDraft.deepseekBaseUrl,
          deepseekModel: webDraft.deepseekModel,
          bingFallback: webDraft.bingFallback,
        },
      });
      setWebTestResult(res);
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return html`
    <div class="runtime-wrap">
      <div class="runtime-grid">
        ${notice ? html`<div class="ok-banner" style="grid-column:1 / -1">${notice}</div>` : null}

        ${view === 'gate' && gateDraft ? html`
          <div class="card" style="grid-column: 1 / -1">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <h3>群聊唤醒决策</h3>
              <a href="#/settings/routing/gate">配置渠道、备用和额度 ›</a>
              <div class="msg-meta mono">
                <span>评估 ${gs.evaluated ?? 0}</span>
                <span>拦截 ${gs.suppressed ?? 0}</span>
                <span>影子 ${gs.shadowIgnored ?? 0}</span>
                <span>放行 ${gs.woke ?? 0}</span>
                <span>故障放行 ${gs.failOpen ?? 0}</span>
              </div>
            </div>
            <div class="topbar-group">
              ${localProviders.map(p => html`<button class="btn sm" disabled=${busy}
                onClick=${() => setGateDraft(localGateDraft(gateDraft, p))}>套用本机纯文本预设 · ${p.id}</button>`)}
              <span class="msg-meta">${localProviders.length
                ? (hasGateRoute ? '预设关闭附图，保留已配置的备用链。' : '预设关闭附图并清空兜底。') + '填写本机模型名后测试，保存才生效。'
                : '如需本机纯文本门卫，请先在渠道中心新增本机预设。'}</span>
            </div>

            <div class="check-row">
              <label>
                <input type="checkbox" checked=${gateDraft.enabled} onChange=${(e) => setGateDraft({ ...gateDraft, enabled: e.target.checked })} />
                启用决策守门员
              </label>
              <label>
                <input type="checkbox" checked=${gateDraft.dryRun} onChange=${(e) => setGateDraft({ ...gateDraft, dryRun: e.target.checked })} />
                Dry-Run 模式（只记录留底，不实际拦截）
              </label>
              <label>
                <input type="checkbox" checked=${gateDraft.includeImages} onChange=${(e) => setGateDraft({ ...gateDraft, includeImages: e.target.checked })} />
                给支持图片的 System One 模型附图（最多 2 张，Jev 仅文本）
              </label>
              <label>
                <input type="checkbox" checked=${gateDraft.ignoreIdleLoneSticker} onChange=${(e) => setGateDraft({ ...gateDraft, ignoreIdleLoneSticker: e.target.checked })} />
                冷群单张孤立贴纸/图零成本快滤
              </label>
            </div>

            <div class="form-grid">
              <label class="field">
                <span>选用供应商</span>
                <select value=${gateDraft.providerId} onChange=${(e) => setGateDraft({ ...gateDraft, providerId: e.target.value, model: '', fallbackModel: '' })}>
                  ${providers.map((p) => html`
                    <option value=${p.id} disabled=${p.enabled === false}>
                      ${p.name} (${p.id})${p.enabled === false ? ' · 已停用' : ''}${p.hasApiKey ? ' · Key已就绪' : ' · 未配Key'}
                    </option>
                  `)}
                </select>
              </label>
              <label class="field">
                <span>主决策模型（按模型类型自动选择协议）</span>
                <input class="mono" list="gate-provider-models" value=${gateDraft.model} onInput=${(e) => setGateDraft({ ...gateDraft, model: e.target.value })} />
              </label>
              ${!hasGateRoute && html`<label class="field">
                <span>兜底模型（主模型失败时按自身协议调用，留空禁用）</span>
                <input class="mono" list="gate-provider-models" placeholder="例如 jev-1.14" value=${gateDraft.fallbackModel} onInput=${(e) => setGateDraft({ ...gateDraft, fallbackModel: e.target.value })} />
              </label>`}
              <datalist id="gate-provider-models">
                ${[
                  ...gateModels.models.filter((m) => m.type === 'decision'),
                  ...gateModels.models.filter((m) => m.type !== 'decision' && m.type !== 'embedding'),
                ].map((m) => html`
                  <option value=${m.id}>
                    ${m.type === 'decision' ? '[决策] ' : ''}${m.name && m.name !== m.id ? m.name : m.id}
                  </option>
                `)}
              </datalist>
              <label class="field">
                <span>System One 忽略阈值 / 上下文条数 / 超时(ms)</span>
                <div class="topbar-group">
                  <input class="mono" style="width:82px" type="number" step="0.01" min="0.4" max="0.99" value=${gateDraft.ignoreConfidence} onInput=${(e) => setGateDraft({ ...gateDraft, ignoreConfidence: e.target.value })} />
                  <input class="mono" style="width:74px" type="number" min="3" max="30" value=${gateDraft.contextMessages} onInput=${(e) => setGateDraft({ ...gateDraft, contextMessages: e.target.value })} />
                  <input class="mono" style="width:90px" type="number" min="1000" max="30000" step="500" value=${gateDraft.timeoutMs} onInput=${(e) => setGateDraft({ ...gateDraft, timeoutMs: e.target.value })} />
                </div>
              </label>
            </div>

            <div class="topbar-group">
              ${(() => {
                const liveDecision = gateModels.providerId !== gateDraft.providerId ? [] :
                  gateModels.models.filter((m) => localSelected ? m.type === 'chat' : m.type === 'decision');
                const quickList = liveDecision.length
                  ? liveDecision.map((m) => ({ id: m.id, label: m.name && m.name !== m.id ? `${m.id}（${m.name}）` : m.id }))
                  : localSelected ? [] : MODEL_PRESETS;
                return html`
                  <span style="font-size:12px;color:var(--muted)">
                    ${localSelected ? '本机聊天模型' : liveDecision.length ? '已拉取决策模型：' : '推荐模型快捷填：'}
                  </span>
                  ${quickList.map((m) => html`
                    <button class="btn sm" onClick=${() => setGateDraft({ ...gateDraft, model: m.id })}>${m.label}</button>
                  `)}
                  <button
                    class="btn sm"
                    disabled=${gateModels.loading}
                    onClick=${() => loadGateModels(gateDraft.providerId, true)}
                  >
                    ${gateModels.loading ? '拉取中…' : `刷新模型列表${gateModels.models.length ? ` (${gateModels.models.filter((m) => m.type !== 'embedding').length})` : ''}`}
                  </button>
                `;
              })()}
            </div>
            ${gateModels.error ? html`
              <div class="msg-meta" style="font-size:11.5px;color:var(--warn, #e0a030);margin-top:4px">
                模型列表自动拉取失败（仍可手动填写）：${gateModels.error}
              </div>
            ` : null}

            <div class="check-row" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border)">
              <label>
                <input type="checkbox" checked=${gateDraft.useBaseRoleCard} onChange=${(e) => setGateDraft({ ...gateDraft, useBaseRoleCard: e.target.checked })} />
                注入活跃角色基础卡（直读 roles/&lt;名&gt;.md，不含 .ext.md，上限 ${baseRole?.maxChars ?? 3000} 字）
              </label>
              ${baseRole ? html`
                <span class="pill ${!baseRole.enabled ? '' : !baseRole.roleName ? 'warn' : baseRole.truncated ? 'warn' : 'ok'}">
                  ${!baseRole.enabled
                    ? '基础卡已关闭'
                    : !baseRole.roleName
                      ? '无活跃角色卡'
                      : `${baseRole.roleName} · ${baseRole.chars} 字${baseRole.truncated ? '（已截断）' : ''}${baseRole.hasExtended ? ' · 扩展卡已隔离' : ''}`}
                </span>
              ` : null}
            </div>

            <label class="field">
              <span>额外手动补充偏好（可选，上限 600 字，会附在基础角色卡之后）</span>
              <input placeholder="例如：最近对某新游戏特别感兴趣；纯早安晚安水群忽略" value=${gateDraft.roleWakeHint} onInput=${(e) => setGateDraft({ ...gateDraft, roleWakeHint: e.target.value })} />
            </label>

            <div class="topbar-group">
              <button class="btn primary" disabled=${busy || !gateDraft.model.trim()} onClick=${saveGate}>保存守门员配置</button>
              <button class="btn" disabled=${busy || !gateDraft.model.trim()} onClick=${runGateTest}>测试当前供应商与模型连通性</button>
            </div>

            ${testResult ? html`
              <div class=${testResult.ok ? 'ok-banner' : 'error-banner'}>
                ${testResult.ok
                  ? (testResult.protocol !== 'systemone'
                      ? `连通正常（协议 ${testResult.protocol} · 模型 ${testResult.model} · 耗时 ${testResult.latencyMs}ms · 样例判定 ${testResult.action}${testResult.reason ? `（${testResult.reason}）` : ''}${testResult.summary ? ` · 摘要：${testResult.summary}` : ''}）`
                      : `连通正常（协议 ${testResult.protocol} · 模型 ${testResult.model} · 耗时 ${testResult.latencyMs}ms · 样例判定 ${testResult.action} / conf=${Number(testResult.confidence).toFixed(2)}）`)
                  : `连通失败（协议 ${testResult.protocol} · 模型 ${testResult.model} · ${testResult.latencyMs}ms）：${testResult.message}`}
              </div>
            ` : null}
          </div>
        ` : null}

        ${view === 'providers' && html`
        <div class="spread wide"><h3>渠道中心</h3><a href="#/settings/routing">分配场景模型 ›</a></div>
        ${routing?.channels.filter(c => c.kind !== 'api').map(channel => html`
          <${CliChannel} key=${channel.kind} channel=${channel} cli=${routing[channel.kind + 'Cli']}
            onError=${onError} onRefresh=${refreshRouting} onSubmit=${next => { setRouting(next); onRefresh(); }} />
        `)}
        <div class="card">
          <div class="spread">
            <h3>API 供应商</h3>
            <button class="btn sm" disabled=${busy} onClick=${() => {
              setProvForm(localGateProvider(providers));
              setNotice('核对本机 OpenAI 兼容地址和端口，无需认证可留空密钥。保存后去守门员页面套用预设。');
            }}>+ 本机纯文本门卫</button>
            <button class="btn sm" onClick=${() => setProvForm(EMPTY_PROVIDER)}>+ 新建供应商</button>
          </div>
          <div class="role-grid">
            ${providers.map((p) => html`
              <div class="provider-row">
              <div class="role-btn ${provForm.id === p.id ? 'active' : ''}">
                <div>
                  <div style="font-weight:500">${p.name} <span class="mono" style="color:var(--muted);font-size:12px">(${p.id})</span></div>
                  <div style="font-size:12px;color:var(--muted)">预设：${p.preset}${p.preset === 'custom' ? ` · ${p.wireApi || 'openai-completions'}` : ''}${p.baseUrl ? ` · ${p.baseUrl}` : ''}</div>
                </div>
                <div class="topbar-group">
                  ${p.enabled === false && html`<span class="pill warn">已停用</span>`}
                  <span class="pill ${p.hasApiKey ? 'ok' : 'warn'}">
                    ${p.hasApiKey ? `Key就绪(${p.keySource === 'env' ? p.matchedEnv : '已存'})` : '未配Key'}
                  </span>
                  <button class="btn sm" disabled=${busy} onClick=${() => selectProviderForEdit(p)}>编辑</button>
                  <button
                    class="btn sm danger"
                    disabled=${busy || providers.length <= 1}
                    onClick=${(e) => { e.stopPropagation(); deleteProvider(p.id); }}
                  >删</button>
                </div>
              </div>
              <${ChannelTest} key=${JSON.stringify(p)} channel=${routing?.channels.find(c => c.kind === 'api' && c.id === p.id) || {...p,enabled:p.enabled !== false,kind:'api'}} onRefresh=${refreshRouting} />
              </div>
            `)}
          </div>
        </div>

        <div class="card">
          <h3>${provForm.isNew ? '新增供应商' : `编辑供应商：${provForm.id}`}</h3>
          <label><input type="checkbox" checked=${provForm.enabled} onChange=${e => setProvForm({...provForm,enabled:e.target.checked})} /> 启用此渠道</label>
          <div class="form-grid">
            <label class="field">
              <span>供应商 ID（小写字母/数字/-/_）</span>
              <input class="mono" disabled=${!provForm.isNew} placeholder="例如 opencode-go 或 my-llm" value=${provForm.id} onInput=${(e) => setProvForm({ ...provForm, id: e.target.value })} />
            </label>
            <label class="field">
              <span>显示名称</span>
              <input placeholder="例如 OpenCode Go" value=${provForm.name} onInput=${(e) => setProvForm({ ...provForm, name: e.target.value })} />
            </label>
          </div>
          <label class="field">
            <span>协议预设</span>
            <select value=${provForm.preset} onChange=${(e) => setProvForm({ ...provForm, preset: e.target.value })}>
              <option value="opencode-go">opencode-go（内置 OpenCode Go System One / OpenAI 地址）</option>
              <option value="opencode-console">opencode-console（内置 OpenCode Console 按量地址）</option>
              <option value="custom">custom（自定义 OpenAI 兼容或 System One 端点）</option>
            </select>
          </label>
          ${provForm.preset === 'custom' ? html`
            <label class="field">
              <span>接口协议（Native Pi 引擎使用）</span>
              <select value=${provForm.wireApi || 'openai-completions'} onChange=${(e) => setProvForm({ ...provForm, wireApi: e.target.value })}>
                <option value="openai-completions">openai-completions（标准 /chat/completions）</option>
                <option value="openai-responses">openai-responses（OpenAI Responses /responses）</option>
                <option value="anthropic-messages">anthropic-messages（Anthropic /messages）</option>
                <option value="google-generative-ai">google-generative-ai（Google Gemini）</option>
              </select>
            </label>
            <label class="field">
              <span>接口基础地址（baseUrl，如 https://api.example.com/v1）</span>
              <input class="mono" placeholder="https://api.example.com/v1" value=${provForm.baseUrl} onInput=${(e) => setProvForm({ ...provForm, baseUrl: e.target.value })} />
            </label>
            <label class="field">
              <span>System One 接口地址（供决策模型使用）</span>
              <input class="mono" placeholder="https://.../systemone/v1/systemone" value=${provForm.systemOneUrl} onInput=${(e) => setProvForm({ ...provForm, systemOneUrl: e.target.value })} />
            </label>
          ` : null}
          <div class="form-grid">
            <label class="field">
              <span>API Key（留空保持不变，绝不回显）</span>
              <input type="password" placeholder="粘贴新的 API Key…" value=${provForm.apiKey} onInput=${(e) => setProvForm({ ...provForm, apiKey: e.target.value, clearApiKey: false })} />
            </label>
            <label class="field">
              <span>环境变量名回退（可选）</span>
              <input class="mono" placeholder="OPENCODE_API_KEY" value=${provForm.apiKeyEnv} onInput=${(e) => setProvForm({ ...provForm, apiKeyEnv: e.target.value })} />
            </label>
          </div>
          ${provForm.hasSavedConfigKey ? html`
            <div class="check-row">
              <label>
                <input type="checkbox" checked=${provForm.clearApiKey} onChange=${(e) => setProvForm({ ...provForm, clearApiKey: e.target.checked, apiKey: e.target.checked ? '' : provForm.apiKey })} />
                清除已保存在 config.json 中的 API Key（改用环境变量）
              </label>
            </div>
          ` : null}
          <div class="topbar-group">
            <button class="btn primary" disabled=${busy || !provForm.id.trim()} onClick=${saveProvider}>保存供应商</button>
          </div>
        </div>`}
        ${view === 'web' && webDraft ? html`
          <div class="card" style="grid-column: 1 / -1">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <h3>联网搜索与网页读取</h3>
              <div class="topbar-group">
                <span class="pill ${ws?.enabled && ws?.activeChain?.length ? 'ok' : 'warn'}">
                  路由：${ws?.enabled ? (ws?.activeChain?.length ? ws.activeChain.join(' → ') : '无可用源') : '已关闭'}
                </span>
              </div>
            </div>
            <div class="check-row">
              <label>
                <input type="checkbox" checked=${webDraft.enabled} onChange=${(e) => setWebDraft({ ...webDraft, enabled: e.target.checked })} />
                启用聚合联网搜索与网页读取
              </label>
              <label>
                <input type="checkbox" checked=${webDraft.bingFallback} onChange=${(e) => setWebDraft({ ...webDraft, bingFallback: e.target.checked })} />
                开启免 Key Bing RSS 最终兜底
              </label>
            </div>
            <div class="form-grid">
              <label class="field">
                <span>搜索优先顺序</span>
                <select value=${webDraft.priority} onChange=${(e) => setWebDraft({ ...webDraft, priority: e.target.value })}>
                  <option value="tavily-first">Tavily 优先（免费 1000 次/月 + 网页深度提取）→ DeepSeek 备援</option>
                  <option value="deepseek-first">DeepSeek 优先（中文国内站更强）→ Tavily 备援</option>
                </select>
              </label>
              <label class="field">
                <span>单次最多条数 / 网页正文截断字数</span>
                <div class="topbar-group">
                  <input class="mono" style="width:84px" type="number" min="1" max="10" value=${webDraft.maxResults} onInput=${(e) => setWebDraft({ ...webDraft, maxResults: e.target.value })} />
                  <input class="mono" style="width:110px" type="number" min="1000" max="12000" step="500" value=${webDraft.maxFetchChars} onInput=${(e) => setWebDraft({ ...webDraft, maxFetchChars: e.target.value })} />
                </div>
              </label>
              <label class="field">
                <span>Tavily API Key（留空保持不变 · 当前：${ws?.tavilyReady ? (ws.tavilySource === 'env' ? ws.tavilyMatchedEnv : '已保存') : '未配置'}）</span>
                <input type="password" placeholder="tvly-…" value=${webDraft.tavilyApiKey} onInput=${(e) => setWebDraft({ ...webDraft, tavilyApiKey: e.target.value, clearTavilyApiKey: false })} />
              </label>
              <label class="field">
                <span>DeepSeek API Key（可选备援 · 当前：${ws?.deepseekReady ? (ws.deepseekSource === 'env' ? ws.deepseekMatchedEnv : '已保存') : '未配置'}）</span>
                <input type="password" placeholder="sk-…" value=${webDraft.deepseekApiKey} onInput=${(e) => setWebDraft({ ...webDraft, deepseekApiKey: e.target.value, clearDeepseekApiKey: false })} />
              </label>
            </div>
            ${(ws?.hasSavedTavilyKey || ws?.hasSavedDeepseekKey) ? html`
              <div class="check-row">
                ${ws?.hasSavedTavilyKey ? html`
                  <label>
                    <input type="checkbox" checked=${webDraft.clearTavilyApiKey} onChange=${(e) => setWebDraft({ ...webDraft, clearTavilyApiKey: e.target.checked, tavilyApiKey: e.target.checked ? '' : webDraft.tavilyApiKey })} />
                    清除已存 Tavily Key
                  </label>
                ` : null}
                ${ws?.hasSavedDeepseekKey ? html`
                  <label>
                    <input type="checkbox" checked=${webDraft.clearDeepseekApiKey} onChange=${(e) => setWebDraft({ ...webDraft, clearDeepseekApiKey: e.target.checked, deepseekApiKey: e.target.checked ? '' : webDraft.deepseekApiKey })} />
                    清除已存 DeepSeek Key
                  </label>
                ` : null}
              </div>
            ` : null}
            <div class="topbar-group">
              <button class="btn primary" disabled=${busy} onClick=${saveWebSearch}>保存联网配置</button>
              <button class="btn" disabled=${busy} onClick=${runWebTest}>测试联网搜索</button>
            </div>
            ${webTestResult ? html`
              <div class=${webTestResult.ok ? 'ok-banner' : 'error-banner'}>
                ${webTestResult.ok ? `${webTestResult.message}（耗时 ${webTestResult.latencyMs}ms）` : `测试失败（${webTestResult.latencyMs}ms）：${webTestResult.message}`}
              </div>
            ` : null}
          </div>
        ` : null}
      </div>
    </div>
  `;
}
