import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, formatRoleProfileNotice } from '../api.js';

const html = htm.bind(h);

const MODEL_PRESETS = [
  { id: 'gemini-decision-1', label: 'gemini-decision-1（推荐 · 精准读空气）' },
  { id: 'jev-1.14', label: 'jev-1.14（极速省流 · 推荐兜底）' },
  { id: 'gpt-6-luna-decision', label: 'gpt-6-luna-decision（备选）' },
];

const DISTILL_PRESETS = [
  { id: 'gemini-4-argon', label: 'gemini-4-argon（推荐 · 0风控）' },
  { id: 'qwen3.8-flash', label: 'qwen3.8-flash' },
  { id: 'glm-5.3-flash', label: 'glm-5.3-flash' },
];

const EMPTY_PROVIDER = {
  id: '',
  name: '',
  preset: 'custom',
  baseUrl: '',
  systemOneUrl: '',
  apiKey: '',
  apiKeyEnv: '',
  clearApiKey: false,
  isNew: true,
};

export function ProvidersPanel({ statusData, onRefresh, onError }) {
  const [gateDraft, setGateDraft] = useState(null);
  const [webDraft, setWebDraft] = useState(null);
  const [webTestResult, setWebTestResult] = useState(null);
  const [provForm, setProvForm] = useState(EMPTY_PROVIDER);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [testResult, setTestResult] = useState(null);
  const [distillResult, setDistillResult] = useState(null);

  const providers = statusData?.config?.providers || [];
  const gs = statusData?.scheduler?.gateStats || {};
  const rp = statusData?.decisionRoleProfile || null;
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
      roleProfileEnabled: g.roleProfileEnabled !== false,
      roleProfileProviderId: g.roleProfileProviderId || '',
      roleProfileModel: g.roleProfileModel || 'gemini-4-argon',
      roleWakeHint: g.roleWakeHint || '',
    });
  }, [statusData?.config?.decisionGate]);

  function selectProviderForEdit(p) {
    setProvForm({
      id: p.id,
      name: p.name,
      preset: p.preset,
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
          id: provForm.id,
          name: provForm.name,
          preset: provForm.preset,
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
          fallbackModel: gateDraft.fallbackModel,
          ignoreConfidence: Number(gateDraft.ignoreConfidence),
          contextMessages: Number(gateDraft.contextMessages),
          timeoutMs: Number(gateDraft.timeoutMs),
          includeImages: gateDraft.includeImages,
          ignoreIdleLoneSticker: gateDraft.ignoreIdleLoneSticker,
          roleProfileEnabled: gateDraft.roleProfileEnabled,
          roleProfileProviderId: gateDraft.roleProfileProviderId,
          roleProfileModel: gateDraft.roleProfileModel,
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

  async function runRoleDistill() {
    if (!gateDraft) return;
    setBusy(true);
    setDistillResult(null);
    try {
      const res = await apiFetch('/api/scheduler/gate/distill', {
        method: 'POST',
        body: {
          providerId: gateDraft.roleProfileProviderId || gateDraft.providerId,
          model: gateDraft.roleProfileModel,
        },
      });
      setDistillResult(res);
      await onRefresh();
    } catch (err) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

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

        ${gateDraft ? html`
          <div class="card" style="grid-column: 1 / -1">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <h3>轻量决策守门员（decision-gate · 挡 P2/P3 无效唤醒，全部写留底）</h3>
              <div class="msg-meta mono">
                <span>评估 ${gs.evaluated ?? 0}</span>
                <span>拦截 ${gs.suppressed ?? 0}</span>
                <span>影子 ${gs.shadowIgnored ?? 0}</span>
                <span>放行 ${gs.woke ?? 0}</span>
                <span>故障放行 ${gs.failOpen ?? 0}</span>
              </div>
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
                给守门员附带最近图片（最多 2 张，切 jev 时自动剥离）
              </label>
              <label>
                <input type="checkbox" checked=${gateDraft.ignoreIdleLoneSticker} onChange=${(e) => setGateDraft({ ...gateDraft, ignoreIdleLoneSticker: e.target.checked })} />
                冷群单张孤立贴纸/图零成本快滤
              </label>
            </div>

            <div class="form-grid">
              <label class="field">
                <span>选用供应商</span>
                <select value=${gateDraft.providerId} onChange=${(e) => setGateDraft({ ...gateDraft, providerId: e.target.value })}>
                  ${providers.map((p) => html`
                    <option value=${p.id}>
                      ${p.name} (${p.id})${p.hasApiKey ? ' · Key已就绪' : ' · 未配Key'}
                    </option>
                  `)}
                </select>
              </label>
              <label class="field">
                <span>主决策模型（支持自由填写或点下方快捷填入）</span>
                <input class="mono" value=${gateDraft.model} onInput=${(e) => setGateDraft({ ...gateDraft, model: e.target.value })} />
              </label>
              <label class="field">
                <span>兜底决策模型（400 风控 / 429 限流时自动切换，留空禁用）</span>
                <input class="mono" placeholder="例如 jev-1.14" value=${gateDraft.fallbackModel} onInput=${(e) => setGateDraft({ ...gateDraft, fallbackModel: e.target.value })} />
              </label>
              <label class="field">
                <span>忽略置信度阈值 / 上下文条数 / 超时(ms)</span>
                <div class="topbar-group">
                  <input class="mono" style="width:82px" type="number" step="0.01" min="0.4" max="0.99" value=${gateDraft.ignoreConfidence} onInput=${(e) => setGateDraft({ ...gateDraft, ignoreConfidence: e.target.value })} />
                  <input class="mono" style="width:74px" type="number" min="3" max="30" value=${gateDraft.contextMessages} onInput=${(e) => setGateDraft({ ...gateDraft, contextMessages: e.target.value })} />
                  <input class="mono" style="width:90px" type="number" min="1000" max="30000" step="500" value=${gateDraft.timeoutMs} onInput=${(e) => setGateDraft({ ...gateDraft, timeoutMs: e.target.value })} />
                </div>
              </label>
            </div>

            <div class="topbar-group">
              <span style="font-size:12px;color:var(--muted)">推荐模型快捷填：</span>
              ${MODEL_PRESETS.map((m) => html`
                <button class="btn sm" onClick=${() => setGateDraft({ ...gateDraft, model: m.id })}>${m.label}</button>
              `)}
            </div>

            <div class="check-row" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border)">
              <label>
                <input type="checkbox" checked=${gateDraft.roleProfileEnabled} onChange=${(e) => setGateDraft({ ...gateDraft, roleProfileEnabled: e.target.checked })} />
                启用角色卡唤醒画像（手动提炼，修改角色卡 / core.md 时仅提醒不自动消耗额度，缓存至 state/decision-role-profile.json）
              </label>
              ${rp ? html`
                <span class="pill ${rp.state === 'fresh' ? 'ok' : rp.state === 'disabled' ? '' : 'warn'}">
                  ${rp.state === 'fresh'
                    ? `画像已同步 · ${rp.roleName} (${rp.chars}字)`
                    : rp.state === 'stale'
                      ? `待手动更新 · ${rp.roleName}`
                      : rp.state === 'pending'
                        ? `待手动提炼 · ${rp.roleName}`
                        : rp.state === 'disabled'
                          ? '画像已关闭'
                          : '无活跃角色卡'}
                </span>
              ` : null}
            </div>

            ${gateDraft.roleProfileEnabled && formatRoleProfileNotice(rp) ? html`
              <div class="warn-banner" style="margin:6px 0">${formatRoleProfileNotice(rp)}</div>
            ` : null}

            ${gateDraft.roleProfileEnabled ? html`
              <div class="form-grid">
                <label class="field">
                  <span>画像提炼供应商</span>
                  <select value=${gateDraft.roleProfileProviderId} onChange=${(e) => setGateDraft({ ...gateDraft, roleProfileProviderId: e.target.value })}>
                    <option value="">自动复用守门员供应商（${gateDraft.providerId || 'opencode-go'}）</option>
                    ${providers.map((p) => html`
                      <option value=${p.id}>
                        ${p.name} (${p.id})${p.hasApiKey ? ' · Key已就绪' : ' · 未配Key'}
                      </option>
                    `)}
                  </select>
                </label>
                <label class="field">
                  <span>画像提炼模型（需支持 OpenAI Chat Completions）</span>
                  <input class="mono" value=${gateDraft.roleProfileModel} onInput=${(e) => setGateDraft({ ...gateDraft, roleProfileModel: e.target.value })} />
                </label>
              </div>
              <div class="topbar-group">
                <span style="font-size:12px;color:var(--muted)">提炼模型快捷填：</span>
                ${DISTILL_PRESETS.map((m) => html`
                  <button class="btn sm" onClick=${() => setGateDraft({ ...gateDraft, roleProfileModel: m.id })}>${m.label}</button>
                `)}
              </div>
              ${rp?.profileText ? html`
                <details style="margin:6px 0">
                  <summary style="cursor:pointer;font-size:12px;color:var(--muted)">查看当前喂给守门员的唤醒画像缓存（${rp.chars} 字 · 模型 ${rp.model}${rp.state === 'stale' ? ' · 旧缓存待更新' : ''}）</summary>
                  <pre class="mono" style="white-space:pre-wrap;font-size:12px;margin-top:6px;padding:8px;border-radius:6px;background:var(--bg);border:1px solid var(--border)">${rp.profileText}</pre>
                </details>
              ` : null}
              ${rp?.lastError ? html`<div class="error-banner">最近提炼失败：${rp.lastError}</div>` : null}
            ` : null}

            <label class="field">
              <span>额外手动补充偏好（可选，会附在自动画像之后）</span>
              <input placeholder="例如：最近对某新游戏特别感兴趣；纯早安晚安水群忽略" value=${gateDraft.roleWakeHint} onInput=${(e) => setGateDraft({ ...gateDraft, roleWakeHint: e.target.value })} />
            </label>

            <div class="topbar-group">
              <button class="btn primary" disabled=${busy} onClick=${saveGate}>保存守门员配置</button>
              <button class="btn" disabled=${busy} onClick=${runGateTest}>测试当前供应商与模型连通性</button>
              <button class="btn ${rp?.enabled && (rp.state === 'stale' || rp.state === 'pending') ? 'primary' : ''}" disabled=${busy} onClick=${runRoleDistill}>
                ${rp?.state === 'pending' ? '手动提炼画像' : '手动重新提炼画像'}
              </button>
            </div>

            ${distillResult ? html`
              <div class=${distillResult.ok ? 'ok-banner' : 'error-banner'}>
                ${distillResult.ok
                  ? `${distillResult.message}（耗时 ${distillResult.latencyMs}ms）`
                  : `画像提炼失败（${distillResult.latencyMs}ms）：${distillResult.message}${distillResult.stale ? '（暂沿用旧缓存）' : ''}`}
              </div>
            ` : null}

            ${testResult ? html`
              <div class=${testResult.ok ? 'ok-banner' : 'error-banner'}>
                ${testResult.ok
                  ? `连通正常（协议 ${testResult.protocol} · 模型 ${testResult.model} · 耗时 ${testResult.latencyMs}ms · 样例判定 ${testResult.action} / conf=${Number(testResult.confidence).toFixed(2)}）`
                  : `连通失败（协议 ${testResult.protocol} · 模型 ${testResult.model} · ${testResult.latencyMs}ms）：${testResult.message}`}
              </div>
            ` : null}
          </div>
        ` : null}

        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <h3>已配置供应商（llmProviders）</h3>
            <button class="btn sm" onClick=${() => setProvForm(EMPTY_PROVIDER)}>+ 新建供应商</button>
          </div>
          <div class="role-grid">
            ${providers.map((p) => html`
              <div class="role-btn ${provForm.id === p.id ? 'active' : ''}" onClick=${() => selectProviderForEdit(p)}>
                <div>
                  <div style="font-weight:500">${p.name} <span class="mono" style="color:var(--muted);font-size:12px">(${p.id})</span></div>
                  <div style="font-size:12px;color:var(--muted)">预设：${p.preset}${p.baseUrl ? ` · ${p.baseUrl}` : ''}</div>
                </div>
                <div class="topbar-group">
                  <span class="pill ${p.hasApiKey ? 'ok' : 'warn'}">
                    ${p.hasApiKey ? `Key就绪(${p.keySource === 'env' ? p.matchedEnv : '已存'})` : '未配Key'}
                  </span>
                  <button
                    class="btn sm danger"
                    disabled=${busy || providers.length <= 1}
                    onClick=${(e) => { e.stopPropagation(); deleteProvider(p.id); }}
                  >删</button>
                </div>
              </div>
            `)}
          </div>
        </div>

        <div class="card">
          <h3>${provForm.isNew ? '新增供应商' : `编辑供应商：${provForm.id}`}</h3>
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
              <span>OpenAI 兼容接口地址（baseUrl，自动补 /chat/completions）</span>
              <input class="mono" placeholder="https://api.example.com/v1" value=${provForm.baseUrl} onInput=${(e) => setProvForm({ ...provForm, baseUrl: e.target.value })} />
            </label>
            <label class="field">
              <span>System One 接口地址（可选，填写时优先走 System One）</span>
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
        </div>

        ${webDraft ? html`
          <div class="card" style="grid-column: 1 / -1">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
              <h3>联网查资料（聚合 Web MCP：web_search + web_fetch，独立于官方订阅）</h3>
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
