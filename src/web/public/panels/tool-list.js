import { h } from 'preact';
import htm from 'htm';

const html = htm.bind(h);
const labels = { running:'执行中', pending:'等待中', completed:'完成', success:'成功', failed:'失败', error:'错误', canceled:'已取消' };

export function ToolList({ tools }) {
  return tools.map((tool, i) => html`<details class="tool-item" key=${tool?.id || i}>
    <summary>${tool?.name || tool?.toolName || '调用 ' + (i + 1)}
      <small>${labels[tool?.status] || tool?.status}</small>
    </summary>
    <pre class="pre-box">${JSON.stringify(tool, null, 2)}</pre>
  </details>`);
}
