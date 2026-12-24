import { h } from 'preact';
import htm from 'htm';

const html = htm.bind(h);

export const pages = {
  home: ['概览', 'M3 3h7v10H3z M14 3h7v6h-7z M3 17h7v4H3z M14 13h7v8h-7z'],
  chat: ['对话', 'M4 4h16v13H9l-5 4z M8 9h8 M8 13h4'],
  life: ['生活', 'M4 20 15 9 M6 18C0 7 12 6 20 3c1 12-4 18-14 15Z',
    { timeline:'生活动态', desk:'私人书桌', plans:'预约', thoughts:'念头', delegates:'后台委派', rhythm:'生活设置' }],
  memory: ['记忆', 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14',
    { library:'记忆库', routine:'每日整理', review:'历史检查' }],
  evolution: ['成长', 'M3 18l7-7 4 4 7-9 M14 6h7v7',
    { goals:'进展与目标', runs:'发布记录', extensions:'扩展模块', engine:'演进设置' }],
  eval: ['记录', 'M3 5h18 M3 12h10 M3 19h8 M20 17a3 3 0 1 0-6 0 3 3 0 1 0 6 0 M20 19l2 2'],
  settings: ['设置', 'M3 7h3m6 0h9M3 17h9m6 0h3M12 7a3 3 0 1 0-6 0 3 3 0 1 0 6 0M18 17a3 3 0 1 0-6 0 3 3 0 1 0 6 0',
    { runtime:'角色与主脑', providers:'渠道中心', routing:'模型分配', routes:'运行状态', gate:'决策', web:'联网搜索', qq:'QQ 通道', stickers:'商城表情' }],
};

export function parseRoute(hash) {
  const [key, section, scene] = hash.replace(/^#\/?/, '').split('/');
  const tab = Object.hasOwn(pages, key) ? key : 'home';
  const sections = pages[tab][2] || {};
  const view = Object.hasOwn(sections, section) ? section : Object.keys(sections)[0];
  const evalId = tab === 'eval' && /^[1-9]\d*$/.test(section) ? Number(section) : null;
  return { tab, view, evalId, scene:view === 'routing' ? scene : undefined };
}

export function Navigation({ tab, view, statusData }) {
  const rt = statusData?.runtime;
  const [label,,sections] = pages[tab];
  return html`
    <aside class="sidebar">
      <div class="brand"><svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true">
        <rect width="32" height="32" rx="10" fill="currentColor"/>
        <path d="M7 17a9 9 0 1 1 15 6l2 4-7-2a9 9 0 0 1-10-8Z" fill="none" stroke="var(--bg)" stroke-width="2"/>
        <circle cx="13" cy="16" r="1.5"/><circle cx="20" cy="16" r="1.5"/>
      </svg>Companion</div>
      <nav class="nav" aria-label="工作台">
        ${Object.entries(pages).map(([id,[title,icon]]) => html`
          <a aria-current=${tab === id ? 'page' : null} href=${'#/' + id}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d=${icon}/></svg>
            ${title}
            ${id === 'evolution' && statusData?.evolution?.paused && html`<small>暂停</small>`}
          </a>`)}
      </nav>
      <div class="side-foot">
        <div class="topbar-group"><span class=${'dot ' + rt?.state}></span>${rt?.roleName || '未选择角色'}</div>
        <small>${rt?.model} ${rt?.reasoningEffort}</small>
        <small>${statusData?.qq?.connected ? 'QQ 已连接' : statusData?.qq?.enabled ? 'QQ 等待连接' : 'QQ 未启用'}${statusData?.scheduler?.sleeping && ' · 睡眠中'}</small>
      </div>
    </aside>
    <header class="page-head">
      <h1>${label}</h1>
      ${sections && html`<nav aria-label=${label}>${Object.entries(sections).map(([id,title]) =>
        html`<a aria-current=${id === view ? 'page' : null} href=${'#/' + tab + '/' + id}>${title}</a>`)}</nav>`}
    </header>`;
}
