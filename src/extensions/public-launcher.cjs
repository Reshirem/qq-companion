// Native and CLI hosts both add their own environment after reading the MCP manifest.
const { spawn } = require('node:child_process');
const [names, command, ...args] = process.argv.slice(2);
const allowed = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'LANG', 'LC_ALL', 'HOME', 'USERPROFILE', ...JSON.parse(names).map(k => k.toUpperCase()),
]);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => allowed.has(k.toUpperCase())));
const child = spawn(command, args, { env, windowsHide: true, stdio: 'inherit' });
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => child.kill(sig));
child.on('error', error => { console.error(error.code); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
