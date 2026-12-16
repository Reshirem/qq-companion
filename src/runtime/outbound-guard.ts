const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const MD_LINK_RE = /\[[^\]\r\n]{1,120}\]\(https?:\/\/[^\s)]+\)/;
const MD_BOLD_RE = /\*\*[^*\r\n]{1,120}\*\*/;
const MD_FENCE_RE = /```/;

export interface OutboundCheckResult {
  ok: boolean;
  reason: string;
}

export function checkKnownSecretLeak(text: string, secrets: readonly string[]): OutboundCheckResult {
  if (PEM_KEY_RE.test(text)) {
    return { ok: false, reason: '检测到 PEM 私钥片段，已拦截' };
  }
  for (const raw of secrets) {
    const secret = String(raw ?? '').trim();
    if (secret.length < 12) continue;
    if (text.includes(secret)) {
      return { ok: false, reason: '检测到内部敏感凭据，已拦截' };
    }
  }
  return { ok: true, reason: '' };
}

export function checkQQOutboundText(
  text: string,
  secrets: readonly string[] = [],
  options: { allowMarkdown?: boolean } = {},
): OutboundCheckResult {
  const secretCheck = checkKnownSecretLeak(text, secrets);
  if (!secretCheck.ok) return secretCheck;
  if (text.includes('\uFFFD')) {
    return { ok: false, reason: '文本包含乱码替换字符 (U+FFFD)，请重新组织文字发送' };
  }
  if (!options.allowMarkdown && (MD_FENCE_RE.test(text) || MD_LINK_RE.test(text) || MD_BOLD_RE.test(text))) {
    return { ok: false, reason: 'QQ 消息请使用纯文本，不要带 Markdown 粗体、代码块或 [文字](链接) 语法' };
  }
  return { ok: true, reason: '' };
}

export function redactText(text: string, secrets: readonly string[]): string {
  let out = String(text ?? '');
  for (const raw of secrets) {
    const secret = String(raw ?? '').trim();
    if (secret.length < 12) continue;
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[PEM_REDACTED]');
  out = out.replace(/\bdata:image\/[A-Za-z0-9.+-]+(?:;[^,\s]*)?,[^\s"'<>)]*/gi, '[IMAGE_DATA_OMITTED]');
  return out;
}
