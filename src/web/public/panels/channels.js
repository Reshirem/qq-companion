import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch } from '../api.js';

const html = htm.bind(h);

export const engines = { native:'Native', 'agy-acp':'agy ACP', agy:'agy Print', grok:'Grok ACP' };
export const sceneNames = {
  foreground:'前台会话', delegate:'日常委派', solo:'自由独处', evolution:'自主成长',
  memory:'记忆整理', gate:'群聊门禁', drawing:'绘图',
};

export function embeddedEffort(engine, id) {
  if (engine !== 'agy' && engine !== 'agy-acp') return '';
  return id?.trim().match(/-(none|minimal|low|medium|high|xhigh|max)$/i)?.[1].toLowerCase() || '';
}

export function modelEffort(engine, id, effort, choices) {
  return embeddedEffort(engine,id) || (choices?.length && !choices.includes(effort) ? choices[0] : effort);
}

export function profileLabel(profile) {
  if (!profile) return '未配置';
  const { engine, providerId, model, reasoningEffort } = profile;
  const prefix = engine === 'grok' && providerId ? providerId + '--' : '';
  const id = prefix && model?.startsWith(prefix) ? model.slice(prefix.length) : model;
  return [providerId, engines[engine] || engine, id, !embeddedEffort(engine,id) && reasoningEffort].filter(Boolean).join(' · ');
}

export function useRouting(active, refreshKey, onError) {
  const [data, setData] = useState(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!active) return;
    let current = true;
    apiFetch('/api/brain/routing').then(value => {
      if (current) setData(value);
    }).catch(error => {
      if (current) onError(error.message);
    });
    return () => { current = false; };
  }, [active, refreshKey, revision]);
  return [data, setData, () => setRevision(n => n + 1)];
}

function Capabilities({ entries }) {
  const labels = { text:'文本', image:'图片', audio:'音频', tools:'工具', resume:'会话恢复' };
  const state = { supported:'支持', accepted:'已接收', unsupported:'不支持', unknown:'未知' };
  return html`<details>
    <summary>模型能力 · ${entries.length} 条记录</summary>
    ${entries.map(entry => html`<div class="list-row">
      <div class="mono">${entry.model} · ${engines[entry.engine] || entry.engine} · ${entry.protocol}</div>
      <div class="msg-meta">${Object.entries(labels).map(([key, label]) => {
        const value = entry.values?.[key];
        return html`<span class=${'pill ' + (value === 'supported' ? 'ok' : value === 'unsupported' ? 'warn' : '')}>
          ${label} ${key === 'audio' && value === 'supported' ? '听辨通过' : state[value] || '未知'}
        </span>`;
      })}</div>
    </div>`)}
  </details>`;
}

export function ChannelTest({ channel, dirty, onRefresh }) {
  const [result, setResult] = useState(null);
  const [testing, setTesting] = useState(false);
  async function test() {
    setTesting(true);
    setResult(null);
    try {
      const qs = new URLSearchParams({kind:channel.kind, id:channel.id});
      const status = await apiFetch('/api/brain/channel-test?' + qs);
      setResult(status);
      onRefresh();
    } catch (error) { setResult({ok:false, message:error.message}); }
    finally { setTesting(false); }
  }
  return html`
    <div class="topbar-group">
      <button type="button" class="btn sm" disabled=${testing || dirty || !channel.enabled}
        onClick=${test}>${testing ? '连接中…' : '测试连接'}</button>
      ${dirty ? html`<small>保存后可测试</small>` : !channel.enabled ? html`<small>已停用</small>` :
        result && html`<span role="status" class=${result.ok ? 'pill ok' : 'pill danger'}>${result.message}</span>`}
    </div>
    ${!dirty && result?.models?.length > 0 && html`<details>
      <summary>模型目录 · ${result.models.length} 个模型</summary>
      <div class="catalog-list mono">${result.models.map(m => html`<div>${m.id}${m.label && m.label !== m.id ? ' · ' + m.label : ''}</div>`)}</div>
    </details>`}
    ${channel.capabilities?.length > 0 && html`<${Capabilities} entries=${channel.capabilities} />`}
  `;
}

export function CliChannel({ channel, cli, onSubmit, onRefresh, onError }) {
  const [command, setCommand] = useState(cli);
  const [enabled, setEnabled] = useState(channel.enabled);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [usage, setUsage] = useState(null);
  const dirty = command !== cli || enabled !== channel.enabled;
  const {kind} = channel;
  async function save() {
    setBusy(true);
    setNotice('');
    try {
      const body = { [kind + 'Cli']:command.trim(), [kind + 'Enabled']:enabled };
      const next = await apiFetch('/api/brain/routing', {method:'POST', body});
      setCommand(next[kind + 'Cli']);
      setUsage(null);
      onSubmit(next);
      setNotice('已保存');
    } catch (error) { onError(error.message); }
    finally { setBusy(false); }
  }
  async function refreshQuota() {
    setBusy(true);
    setUsage(null);
    try { setUsage((await apiFetch('/api/brain/agy-catalog?refresh=true')).usage || {}); }
    catch (error) { onError(error.message); }
    finally { setBusy(false); }
  }
  return html`<section class="card" data-unsaved=${dirty || null}>
    <div class="spread">
      <h3>${channel.engines.map(key => engines[key]).join(' / ')}</h3>
      <label><input type="checkbox" checked=${enabled} disabled=${busy}
        onChange=${e => setEnabled(e.target.checked)} /> 启用</label>
    </div>
    <label class="field">本机 CLI 路径或命令
      <input value=${command} disabled=${busy} onInput=${e => setCommand(e.target.value)} />
    </label>
    <div class="spread">
      <small>沿用本机登录</small>
      <div class="topbar-group">
        ${!dirty && notice && html`<span class="pill ok">${notice}</span>`}
        <button class="btn primary" disabled=${busy || !dirty || !command.trim()} onClick=${save}>保存渠道</button>
      </div>
    </div>
    <${ChannelTest} key=${cli + channel.enabled} channel=${channel} dirty=${dirty} onRefresh=${onRefresh}/>
    ${kind === 'agy' && html`<div class="topbar-group">
      <button class="btn sm" disabled=${busy || dirty || !enabled} onClick=${refreshQuota}>查询额度</button>
      ${usage && (usage.groups?.length ? usage.groups.map(g =>
        html`<small>${g.name} · 5 小时 ${g.pct5h == null ? '未知' : g.pct5h + '%'} · 周 ${g.pctWeekly == null ? '未知' : g.pctWeekly + '%'}</small>`)
        : html`<small>额度未知</small>`)}
    </div>`}
  </section>`;
}
