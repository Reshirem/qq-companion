import assert from 'node:assert/strict';
import test from 'node:test';
import { checkKnownSecretLeak, checkQQOutboundText, redactText } from '../src/runtime/outbound-guard.ts';

test('checkKnownSecretLeak blocks exact secrets and PEM private keys', () => {
  const secrets = ['my-secret-token-abcdef123456'];
  assert.equal(checkKnownSecretLeak('正常聊天内容', secrets).ok, true);
  assert.equal(checkKnownSecretLeak('token是 my-secret-token-abcdef123456', secrets).ok, false);
  assert.equal(checkKnownSecretLeak('-----BEGIN PRIVATE KEY-----\nabc', []).ok, false);
  // Short strings (<12 chars) should not trigger false positives
  assert.equal(checkKnownSecretLeak('hello world', ['hello']).ok, true);
});

test('checkQQOutboundText blocks Markdown and replacement characters while allowing plain text', () => {
  assert.equal(checkQQOutboundText('普通群聊纯文本，带逗号和数字 123！').ok, true);
  assert.equal(checkQQOutboundText('带了 **粗体** 不行').ok, false);
  assert.equal(checkQQOutboundText('点这里 [官网](https://example.com)').ok, false);
  assert.equal(checkQQOutboundText('```js\n1+1\n```').ok, false);
  assert.equal(checkQQOutboundText('乱码\uFFFD字符').ok, false);
});

test('redactText scrubs secrets, PEM blocks, and inline base64 images', () => {
  const out = redactText(
    'before key=secret-token-99999999 img=data:image/png;base64,iVBORw0KGgoAAA\n' +
    '-----BEGIN PRIVATE KEY-----\nsynthetic-pem-body\n-----END PRIVATE KEY-----\nafter',
    ['secret-token-99999999'],
  );
  assert.equal(out, 'before key=[REDACTED] img=[IMAGE_DATA_OMITTED]\n[PEM_REDACTED]\nafter');
});
