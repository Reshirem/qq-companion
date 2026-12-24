import { loadConfig } from '../src/config.ts';
import { probeAudio, speak } from '../src/runtime/audio-probe.ts';

if (import.meta.main) {
  const [live, providerId, model, route, ...extra] = process.argv.slice(2);
  if (live !== '--live' || !providerId || !model || extra.length ||
      (route !== 'chat' && route !== 'responses' && route !== 'responses-attachment')) {
    console.error('仅显式联网，使用已配额度。node scripts/probe-audio.ts --live <供应商ID> <模型> <chat|responses|responses-attachment>');
    process.exitCode = 2;
  } else {
    const config = loadConfig(process.cwd());
    const provider = config.llmProviders.providers.find(p => p.id === providerId);
    if (!provider) throw Error('找不到指定供应商');
    const report = await probeAudio({ provider, model, route, effort: config.brain.foreground.reasoningEffort,
      synthesize: speak, fetchImpl: fetch });
    console.log(JSON.stringify(report, null, 2));
    if (report.result !== 'passed') process.exitCode = 1;
  }
}
