// Pre-flight check before starting or resuming a calling campaign. Changes nothing; exits 1 on any FAIL.
// Every check guards a mistake that cost money in the first campaign (30 Nov 2026): ten calls at once,
// the wrong language, an empty phone balance mid-run, no automatic stop, no calling hours.
//
//   node scripts/campaign-preflight.mjs --campaign=1 [--line=VoiceLink] [--voice=Oogam] [--language=hindi]
import { loadEnvFile, DOGRAH } from '../lib/config.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnvFile(ROOT);
const arg = (k, d) => process.argv.find(a => a.startsWith(`--${k}=`))?.split('=').slice(1).join('=') ?? d;
const CAMPAIGN = Number(arg('campaign', '1'));
const LINE = arg('line', 'VoiceLink');
const VOICE = arg('voice', 'Oogam');
const LANGUAGE = arg('language', 'hindi');
const OPENING = { hindi: 'Hello, main Kiara, RecruitX se. Kya ', gujarati: 'Hello, shu hu ', english: 'Hello, am I speaking' }[LANGUAGE];

if (!DOGRAH.base || !DOGRAH.apiKey) throw new Error('Set DOGRAH_BASE_URL and DOGRAH_API_KEY first.');
const get = async p => {
  const r = await fetch(`${DOGRAH.base}/api/v1${p}`, { headers: { 'X-API-Key': DOGRAH.apiKey }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`GET ${p} failed (${r.status})`);
  return r.json();
};

const results = [];
const check = (level, name, ok, detail) => results.push({ status: ok ? 'PASS' : level, name, detail });

const c = await get(`/campaign/${CAMPAIGN}`);
check('FAIL', 'Campaign is not running yet', ['created', 'paused'].includes(c.state), `state: ${c.state}`);
check('FAIL', 'One call at a time (campaign)', c.max_concurrency === 1, `max_concurrency: ${c.max_concurrency ?? 'not set (inherits the platform limit)'}`);
const defaults = await get('/organizations/campaign-defaults').catch(() => null);
if (defaults) check('FAIL', 'One call at a time (platform cap)', defaults.concurrent_call_limit === 1, `platform limit: ${defaults.concurrent_call_limit}`);
check('FAIL', 'Automatic stop on failures is on', c.circuit_breaker?.enabled === true, JSON.stringify(c.circuit_breaker));
const s = c.schedule_config;
check('FAIL', 'Calling hours are set', s?.enabled === true && s.slots?.length > 0,
  s?.enabled ? `${s.timezone}, ${s.slots.length} days, ${s.slots[0].start_time}-${s.slots[0].end_time}` : 'no schedule: it would call at any hour');
check('FAIL', `Phone line is ${LINE}`, c.telephony_configuration_name === LINE, `line: ${c.telephony_configuration_name}`);
const rc = c.retry_config || {};
check('WARN', 'Retries are limited (at most 1, none for voicemail)', rc.max_retries <= 1 && !rc.retry_on_voicemail, JSON.stringify(rc));

const wf = await get(`/workflow/fetch/${c.workflow_id}`);
const stackId = wf.workflow_configurations?.model_configuration_override?.model_configuration_uuid;
const stacks = await get('/model-connections/model-configurations');
const stack = stacks.find(x => x.uuid === stackId);
check('FAIL', `Agent speaks with ${VOICE}`, !!stack && stack.name.includes(VOICE), `stack: ${stack?.name ?? 'organisation default'}`);
const stt = stack?.configuration?.stt?.settings || {};
check('FAIL', 'Speech recognition is not multi-language (Spanish mishearing)', stt.language && stt.language !== 'multi', `language: ${stt.language}`);
check('WARN', 'AI model is the fast tier', stack?.configuration?.llm?.settings?.model === 'fast', `tier: ${stack?.configuration?.llm?.settings?.model}`);
check('WARN', 'Calls are capped at 3 minutes', (wf.workflow_configurations?.max_call_duration ?? 999) <= 180, `max_call_duration: ${wf.workflow_configurations?.max_call_duration}`);

const leads = await get(`/campaign/${CAMPAIGN}/leads`);
const waiting = leads.leads.filter(l => ['not_called', 'retry_scheduled'].includes(l.status));
// The greeting is spoken the moment the call is answered: it must be in the call language
// and name the agency, so every waiting lead needs a name for it.
const greeting = String(wf.workflow_definition?.nodes?.find(n => n.type === 'startCall')?.data?.greeting || '');
check('FAIL', `Greeting is in ${LANGUAGE} and names the agency`, greeting.startsWith(OPENING) && greeting.includes('{{agency_name'), `greeting: ${greeting}`);
// next_call_details = the row that will actually be dialled (a waiting retry keeps its own copy).
const unnamed = waiting.filter(l => !String((l.next_call_details || l.details)?.agency_name || '').trim());
check('FAIL', 'Every waiting lead has an agency name for the greeting', unnamed.length === 0,
  `${waiting.length} waiting, ${unnamed.length} without a name${unnamed.length ? `: ${unnamed.slice(0, 3).map(l => l.phone_number).join(', ')}` : ''}`);
check('WARN', 'Turn-end wait is short', (wf.workflow_configurations?.user_speech_timeout ?? 0.6) <= 0.5, `user_speech_timeout: ${wf.workflow_configurations?.user_speech_timeout ?? '0.6 (default)'} s`);
check('WARN', 'Lead sheet synced without errors', !leads.source_sync_error, leads.source_sync_error || `last read ${leads.source_last_synced_at}`);

const dograh = await get('/organizations/billing/credits').catch(() => null);
if (dograh) check('WARN', 'Dograh credits left', dograh.remaining_credits > 10, `${dograh.remaining_credits?.toFixed(1)} credits`);
if (process.env.DEEPGRAM_API_KEY) {
  const h = { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}` };
  const p = (await (await fetch('https://api.deepgram.com/v1/projects', { headers: h })).json()).projects?.[0]?.project_id;
  const b = p ? (await (await fetch(`https://api.deepgram.com/v1/projects/${p}/balances`, { headers: h })).json()).balances?.[0]?.amount : null;
  check('WARN', 'Deepgram credit left', b > 5, b == null ? 'could not read' : `$${b.toFixed(2)}`);
}
if (VOICE === 'Oogam' && process.env.OOGAM_API_KEY) {
  const r = await fetch('https://platform.oogam.ai/v1/voices', { headers: { Authorization: `Bearer ${process.env.OOGAM_API_KEY}` } }).catch(() => null);
  check('FAIL', 'Oogam key works', r?.ok, r ? `HTTP ${r.status}` : 'unreachable');
}

// The caller number must still belong to the account: on 8 Dec 2026 VoiceLink refused every dial with
// "DID is not assigned to any client". VoiceLink has no API to list an account's numbers.
const lines = await get('/organizations/telephony-configs').catch(() => null);
const lineId = (lines?.configurations || lines?.items || lines || []).find?.(x => x.name === c.telephony_configuration_name)?.id;
const nums = lineId ? await get(`/organizations/telephony-configs/${lineId}/phone-numbers`).catch(() => null) : null;
const numList = Array.isArray(nums) ? nums : (nums?.phone_numbers || nums?.items || []);
const callerIds = numList.filter(n => n.is_active !== false).map(n => n.address_normalized || n.address);
check('FAIL', 'Phone line has an active caller number', callerIds.length > 0, callerIds.join(', ') || 'none');

const MANUAL = [
  `${LINE} caller number ${callerIds.join(', ') || '(none)'}: check in the ${LINE} dashboard that it is still assigned to your account.`,
  `${LINE} balance: check it is topped up (it cannot be read from here).`,
  `${VOICE} credit: check the dashboard; a voice that runs out mid-call leaves callers in silence.`,
];
const pad = Math.max(...results.map(r => r.name.length));
for (const r of results) console.log(`${r.status.padEnd(4)}  ${r.name.padEnd(pad)}  ${r.detail}`);
for (const m of MANUAL) console.log(`CHECK ${m}`);
const fails = results.filter(r => r.status === 'FAIL').length;
console.log(fails ? `\n${fails} check(s) failed: do not start the campaign.` : '\nAll automatic checks passed. Do the CHECK items, then start.');
process.exit(fails ? 1 : 0);
