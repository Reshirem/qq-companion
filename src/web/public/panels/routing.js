import { h } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import htm from 'htm';
import { apiFetch, fmtDateTime } from '../api.js';
import { engines, embeddedEffort, modelEffort, profileLabel, sceneNames, useRouting } from './channels.js';

const html = htm.bind(h);
const inherits = { delegate:'foreground', solo:'delegate', memory:'delegate' };
const actions = { use:'继续使用', next:'切换到下一级', pause:'暂停等待' };
const statusNames = { selected:'已选定', running:'运行中', ok:'成功', failed:'失败', paused:'暂停', canceled:'已取消' };
const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function RouteStatus({ data, statusData, refresh }) {
  const rt = statusData.runtime;
  return html`<div class="runtime-grid stack">
    <section class="card">
      <div class="spread">
        <h3>最近调用</h3>
        <button class="btn sm" onClick=${refresh}>刷新状态</button>
      </div>
      ${Object.entries(sceneNames).map(([key, name]) => {
        const {resolved, last} = data.scenes[key];
        return html`<article class="list-row">
          <div class="spread">
            <div class="topbar-group">
              <strong>${name}</strong>
              ${key === 'evolution' && statusData.evolution?.paused && html`<span class="pill warn">成长已暂停</span>`}
              ${last && html`<span class=${'pill ' + (last.status === 'failed' ? 'danger' : last.status === 'ok' ? 'ok' : 'warn')}>
                ${statusNames[last.status] || last.status}
              </span>`}
              <small>${last ? fmtDateTime(last.at, {compact:true}) : '暂无调用记录'}</small>
            </div>
            <a href=${'#/settings/routing/' + key}>模型分配 ›</a>
          </div>
          <div class="msg-meta">主选　${profileLabel(resolved)}</div>
          ${key === 'foreground' && rt && html`<div class="msg-meta">当前连接　${profileLabel(rt)} · ${rt.state}</div>`}
          ${last && html`
            <div class="topbar-group"><span class="pill">${last.index > 0 ? '备用 ' + last.index : '主选'}</span>${profileLabel(last.profile)}</div>
            ${last.reason && html`<small>${last.reason}</small>`}
          `}
        </article>`;
      })}
    </section>
  </div>`;
}

export function ModelField({ value, onChange, models, placeholder, loading, error, refresh,
  list = 'memory-models', label = '整理模型', gate = false }) {
  const choices = models.filter(m => m.id && m.type !== 'embedding' && (gate || !['decision','systemone'].includes(m.type)));
  return html`<div>
    <label class="field">${label}
      <input list=${list} required value=${value} placeholder=${placeholder} onInput=${e => onChange(e.target.value)} />
    </label>
    <datalist id=${list}>
      ${choices.map(m => html`<option key=${m.id} value=${m.id}>${m.label || m.name || m.id}</option>`)}
    </datalist>
    <div class="msg-meta" aria-live="polite">
      ${loading ? '加载中…' : error ? error + '，可手动输入' : choices.length ? '可选 ' + choices.length + ' 个模型，也可手填 ID' : '可手填模型 ID'}
      ${refresh && html`<button type="button" class="btn sm" disabled=${loading} onClick=${refresh}>刷新列表</button>`}
    </div>
  </div>`;
}

function useModels(channel, engine, available) {
  const [catalog, setCatalog] = useState(null);
  const [revision, setRevision] = useState(0);
  const api = channel?.kind === 'api';
  const url = api ? '/api/providers/models?id=' + encodeURIComponent(channel.id) :
    channel?.kind === 'agy' ? '/api/brain/agy-catalog' : '';
  useEffect(() => {
    if (!url || !channel.enabled) return;
    let current = true;
    setCatalog(null);
    apiFetch(url + (!revision ? '' : api ? '&refresh=1' : '?refresh=true')).then(result => {
      if (result.ok === false || result.models?.ok === false) throw new Error(result.message || '目录不可用');
      if (current) setCatalog({url, models:api ? result.models : result.models?.items});
    }).catch(error => {
      if (current) setCatalog({url, error:error.message});
    });
    return () => { current = false; };
  }, [url, channel?.enabled, revision]);
  const active = catalog?.url === url ? catalog : null;
  const current = channel && engine === available?.engine && (channel.kind === 'api' ? channel.id : '') === (available.providerId || '');
  return {
    models: active?.error ? [] : active?.models || channel?.models || (current ? available.availableModels : null) || [],
    loading: Boolean(url && channel?.enabled && !active),
    error: active?.error,
    refresh: url && channel?.enabled ? () => setRevision(n => n + 1) : null,
  };
}

function ProfileFields({ scene, index, profile, channels, runtime, onChange }) {
  const options = channels.flatMap(channel => channel.engines
    .filter(engine => scene !== 'gate' || engine === 'native')
    .map(engine => ({
      channel, engine, providerId:channel.kind === 'api' ? channel.id : '',
      label:channel.kind === 'api' ? [channel.name, engines[engine], channel.wireApi].filter(Boolean).join(' · ') : engines[engine],
    })));
  const selected = options.findIndex(o => o.engine === profile.engine && o.providerId === profile.providerId);
  const channel = options[selected]?.channel;
  const catalog = useModels(channel, profile.engine, runtime);
  const model = catalog.models.find(m => m.id === profile.model);
  const available = model?.efforts?.length ? model.efforts : efforts;
  const embedded = embeddedEffort(profile.engine,profile.model);
  return html`<div class="route-fields">
    <label class="field">渠道与接入方式
      <select value=${String(selected)} required onChange=${e => {
        const {engine, providerId} = options[e.target.value];
        onChange({...profile, engine, providerId, model:''});
      }}>
        ${selected < 0 && html`<option value="-1" disabled>${profile.providerId || '请选择渠道'}</option>`}
        ${options.map(({channel, label}, i) => html`
          <option value=${String(i)} disabled=${!channel.enabled}>${label}${!channel.enabled && ' · 已停用'}</option>
        `)}
      </select>
    </label>
    <${ModelField} ...${catalog} label="模型 ID" list=${'models-' + index} gate=${scene === 'gate'}
      placeholder="输入或从目录选择" value=${profile.model}
      onChange=${id => onChange({...profile, model:id,
        reasoningEffort:modelEffort(profile.engine,id,profile.reasoningEffort,catalog.models.find(m => m.id === id)?.efforts)})} />
    <label class="field">思考档
      ${embedded ? html`<span class="pill">随模型 ID · ${embedded}</span>` :
        html`<select value=${profile.reasoningEffort}
          onChange=${e => onChange({...profile,reasoningEffort:e.target.value})}>
          ${!available.includes(profile.reasoningEffort) && html`<option value=${profile.reasoningEffort}>${profile.reasoningEffort || '默认'}</option>`}
          ${available.map(value => html`<option value=${value}>${value}</option>`)}
        </select>`}
    </label>
  </div>`;
}

function PolicyFields({ policy, onChange }) {
  const number = (key, label, max) => html`<label class="field">${label}
    <input type="number" min="0" max=${max} required value=${policy[key]}
      onInput=${e => onChange({...policy, [key]:e.target.value === '' ? '' : Number(e.target.value)})} />
  </label>`;
  const action = (key, label) => html`<label class="field">${label}
    <select value=${policy[key]} onChange=${e => onChange({...policy,[key]:e.target.value})}>
      ${Object.entries(actions).map(([id,name]) => html`<option value=${id}>${name}</option>`)}
    </select>
  </label>`;
  return html`
    <div class="route-policy">
      ${number('reserve5hPct','5 小时预留 (%)',100)}
      ${number('reserveWeeklyPct','周预留 (%)',100)}
      ${action('onLow','低于预留时')}
      ${action('onUnknown','额度未知时')}
      ${number('retries','重试次数',5)}
      ${number('retryDelayMs','重试间隔 (ms)',60000)}
      <label class="field">额度恢复后
        <select value=${policy.autoReturn ? 'auto' : 'keep'}
          onChange=${e => onChange({...policy,autoReturn:e.target.value === 'auto'})}>
          <option value="auto">自动切回</option><option value="keep">保持当前渠道</option>
        </select>
      </label>
    </div>
  `;
}

function RouteEditor({ data, scene, runtime, onSaved, onError }) {
  const current = data.scenes[scene];
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [carryover, setCarryover] = useState(true);
  const {primary, policy, fallbacks} = draft || current;
  const source = current.inherit || inherits[scene];
  const inherited = data.scenes[source]?.resolved;
  const update = patch => {
    setSaved(false);
    setDraft({primary,policy,fallbacks,...patch});
  };
  function changeFallback(index, patch) {
    update({fallbacks:fallbacks.map((entry,i) => i === index ? {...entry,...patch} : entry)});
  }
  function move(index, by) {
    const next = [...fallbacks];
    next.splice(index + by, 0, ...next.splice(index, 1));
    update({fallbacks:next});
  }
  function add() {
    const profile = {...(primary || inherited), model:''};
    const fresh = {reserve5hPct:0,reserveWeeklyPct:0,onLow:'next',onUnknown:'use',autoReturn:true,retries:0,retryDelayMs:0};
    update({fallbacks:[...fallbacks,{profile,policy:fresh}]});
  }
  async function save(event) {
    event.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    try {
      const body = {scenes:{[scene]:draft}, ...(scene === 'foreground' ? {carryover} : {})};
      const result = await apiFetch('/api/brain/routing', {method:'POST',body});
      setDraft(null);
      setSaved(true);
      onSaved(result);
    } catch (error) { onError(error.message); }
    finally { setSaving(false); }
  }
  const fields = (profile, index, onChange) => html`<${ProfileFields} scene=${scene} index=${index} profile=${profile}
    channels=${data.channels} runtime=${runtime} onChange=${onChange} />`;
  return html`<form class="card route-editor" onSubmit=${save} data-unsaved=${draft ? 'routing' : null}>
    <div class="spread"><h3>${sceneNames[scene]}</h3><a href="#/settings/routes">查看运行状态 ›</a></div>
    ${current.configError && html`<div role="alert" class="pill danger">${current.configError}，检查后重新保存。</div>`}
    <small>各场景独立判断额度。预留填 0 可关闭对应阈值，同一账号的实际用量仍由上游合并计算。</small>
    <fieldset disabled=${saving}>
      <legend>主选</legend>
      ${source && html`<div class="spread">
        <label><input type="checkbox" checked=${!primary}
          onChange=${e => update({primary:e.target.checked ? null : inherited})} /> 跟随${sceneNames[source]}</label>
        ${!primary && html`<small>${profileLabel(inherited)} · 仅继承模型</small>`}
      </div>`}
      ${scene === 'drawing' ? html`<p>agy Print · image-generator</p><small>绘图使用独立策略，余额按“额度未知”处理。</small>` :
        primary && fields(primary,0,value => update({primary:value}))}
      <${PolicyFields} policy=${policy} onChange=${value => update({policy:value})} />
    </fieldset>
    ${fallbacks.map((entry,i) => html`<fieldset disabled=${saving}>
      <legend>备用 ${i + 1}</legend>
      <div class="topbar-group">
        <button class="btn sm" type="button" disabled=${i === 0} onClick=${() => move(i,-1)}>上移</button>
        <button class="btn sm" type="button" disabled=${i === fallbacks.length - 1} onClick=${() => move(i,1)}>下移</button>
        <button class="btn sm danger" type="button" onClick=${() => update({fallbacks:fallbacks.filter((_,j) => i !== j)})}>移除</button>
      </div>
      ${fields(entry.profile,i + 1,value => changeFallback(i,{profile:value}))}
      <${PolicyFields} policy=${entry.policy} onChange=${value => changeFallback(i,{policy:value})} />
    </fieldset>`)}
    ${scene !== 'drawing' && html`<div class="topbar-group">
      <button type="button" class="btn" disabled=${saving} onClick=${add}>＋ 添加备用</button>
      <small>按顺序尝试，已执行外部操作的回合不会整轮重发。</small>
    </div>`}
    <div class="spread route-save">
      <div class="topbar-group">
        <button type="submit" class="btn primary" disabled=${saving || !draft}>${saving ? '应用中…' : '保存' + sceneNames[scene] + '配置'}</button>
        ${draft && html`<button type="button" class="btn" disabled=${saving} onClick=${() => setDraft(null)}>放弃修改</button>`}
        ${saved && html`<span role="status" class="pill ok">已保存</span>`}
      </div>
      ${scene === 'foreground' && html`<label class="msg-meta">
        <input type="checkbox" checked=${carryover} onChange=${e => setCarryover(e.target.checked)} />跨引擎切换时整理接续摘要
      </label>`}
    </div>
  </form>`;
}

export function RoutingPanel({ view, scene, statusData, onRefresh, onError }) {
  const [data, setData, refresh] = useRouting(true, view, onError);
  useEffect(() => {
    if (view !== 'routes') return;
    const timer = setInterval(refresh,15000);
    return () => clearInterval(timer);
  }, [view]);
  if (!data) return html`<div class="empty">正在读取模型分配… <button class="btn sm" onClick=${refresh}>重新读取</button></div>`;
  if (view === 'routes') return html`<div class="runtime-wrap">
    <${RouteStatus} data=${data} statusData=${statusData} refresh=${refresh} />
  </div>`;
  const selected = Object.hasOwn(sceneNames,scene) ? scene : 'foreground';
  return html`<div class="runtime-wrap">
    <div class="runtime-grid route-grid">
      <nav aria-label="使用场景" class="route-scenes">
        ${Object.entries(sceneNames).map(([id,label]) => {
          const item = data.scenes[id];
          return html`<a href=${'#/settings/routing/' + id} class="file-link" aria-current=${id === selected ? 'page' : null}>
            <div class="spread"><strong>${label}</strong>${item.fallbacks.length > 0 && html`<span class="pill">备用 ${item.fallbacks.length}</span>`}</div>
            <small>${profileLabel(item.resolved)}</small>
          </a>`;
        })}
      </nav>
      <${RouteEditor} key=${selected} data=${data} scene=${selected} runtime=${statusData.runtime}
        onSaved=${next => { setData(next); onRefresh(); }} onError=${onError} />
    </div>
  </div>`;
}
