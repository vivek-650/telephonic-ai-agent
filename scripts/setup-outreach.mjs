// Creates or updates the RecruitX partner-outreach voice agent in Dograh (dograh/outreach/partner-outreach-prompt.txt).
// Calls are capped at 3 minutes; every call keeps Dograh's recording and transcript. It runs on the named model
// configuration given by --stack (default: Deepgram + Dograh AI + Rumik, see scripts/setup-voice-stack.mjs).
//   node scripts/setup-outreach.mjs                 create the agent (prints its id and uuid)
//   node scripts/setup-outreach.mjs --workflow=12   update that agent in place
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, DOGRAH } from '../lib/config.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnvFile(ROOT);
const arg = k => process.argv.find(a => a.startsWith(`--${k}=`))?.split('=').slice(1).join('=');
const NAME = 'RecruitX partner outreach';
const STACK = arg('stack') || process.env.OUTREACH_STACK || 'Hirevox voice: Deepgram + Dograh AI + Oogam';

async function call(method, p, body) {
  const r = await fetch(`${DOGRAH.base}${p}`, { method, headers: { 'Content-Type': 'application/json', 'X-API-Key': DOGRAH.apiKey }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} failed (${r.status}): ${t.slice(0, 400)}`);
  return t ? JSON.parse(t) : null;
}

const v = (name, type, prompt) => ({ name, type, prompt });
const definition = {
  nodes: [
    {
      id: 'start', type: 'startCall', position: { x: 0, y: 0 },
      data: {
        // spoken the moment the call is answered, without waiting for an AI reply
        name: 'Outreach', greeting_type: 'text', greeting: 'Hello, main Kiara, RecruitX se. Kya {{agency_name}} se baat ho rahi hai?', // who is calling, then the agency's own name (a lead without one is refused at import); 7 of 76 callers asked "kaun?" after the old line, which named only them
        allow_greeting_interrupt: true, greeting_interrupt_min_words: 2,
        prompt: readFileSync(path.join(ROOT, 'dograh', 'outreach', 'partner-outreach-prompt.txt'), 'utf8').trim(),
        allow_interrupt: true, add_global_prompt: false, extraction_enabled: true,
        // The agent's lines are what it generated, not what was heard: callers often hung up mid-line, and the old prompt
        // read those cut-off introductions as interest. RecruitX Voice re-checks every outcome against the timeline anyway.
        extraction_prompt: 'Extract only what the OTHER PERSON actually said in their own words. The agent lines show what the agent tried to say; the caller may have hung up before hearing them, so never treat the agent words as the caller answer. Replies like haan, ji, yes, boliye, bataiye or hello only mean they are listening, never interest. Use an empty value or false when it was not said; never guess.',
        extraction_variables: [
          v('reached_agency', 'boolean', 'True only if the person said this is the agency or that they speak for it.'),
          v('interested', 'string', 'One of: yes, maybe, no, not_reached. yes = in their own words they agreed to a meeting or a demo after hearing why we called; maybe = in their own words they asked for details or said to call later; no = they said no; not_reached = everything else, including only haan, ji, yes or hello, hanging up, or the call ending before they answered.'),
          v('meeting_time', 'string', 'The day and time agreed for the 15-minute meeting, in their words. Empty if none.'),
          v('contact_name', 'string', 'Name of the person to meet or who spoke, if given.'),
          v('contact_role', 'string', 'Their role at the agency (owner, HR manager...), if given.'),
          v('callback_time', 'string', 'When to call back if they were busy, in their words. Empty if none.'),
          v('email_or_whatsapp', 'string', 'Email or WhatsApp number they gave for details. Empty if none.'),
          v('objection', 'string', 'The main question or doubt they raised. Empty if none.'),
          v('not_interested_reason', 'string', 'Why they are not interested, in their words (for example: already use another software, no time, not their business). Empty if interested or not asked.'),
          v('current_software', 'string', 'The HR, recruitment or HRMS software they said they use now, and what they like about it. Empty if not mentioned.'),
          v('do_not_call', 'boolean', 'True if they asked not to be called again.'),
          v('language_used', 'string', 'Main language the other person spoke: hindi, gujarati or english.'),
          v('summary', 'string', 'One or two sentences on what the other person actually said and how the call ended (for example: they said haan, then hung up during the introduction). Never describe what the agent planned to say as having happened.'),
        ],
      },
    },
    { id: 'end', type: 'endCall', position: { x: 0, y: 200 }, data: { name: 'End call', prompt: 'The conversation is over and you have already said goodbye. Reply with only this word: "Bye!" Say nothing else.' /* test call 320 read the old wording aloud */, add_global_prompt: false } },
  ],
  edges: [{ id: 'start-end', source: 'start', target: 'end', data: { label: 'End call', condition: 'Call this right after your goodbye, or whenever the call flow says to end the call (wrong number, busy, not interested, do not call, voicemail).' } }],
};

const configs = await call('GET', '/api/v1/model-connections/model-configurations');
const stack = configs.find(c => c.name === STACK);
if (!stack) throw new Error(`No model configuration named "${STACK}". Run scripts/setup-voice-stack.mjs first.`);
const workflow_configurations = {
  max_call_duration: 180, max_user_idle_timeout: 10,
  // End the caller's turn after 0.45 s of quiet instead of 0.6 s: about 0.15 s off every reply.
  user_speech_timeout: 0.45,
  voicemail_detection: { enabled: true, voicemail_action: 'hangup' },
  model_configuration_override: { model_configuration_uuid: stack.uuid },
};

let wid = arg('workflow');
if (!wid) wid = (await call('POST', '/api/v1/workflow/create/definition', { name: NAME, workflow_definition: definition })).id;
await call('POST', `/api/v1/workflow/${wid}/create-draft`).catch(() => {});
await call('PUT', `/api/v1/workflow/${wid}`, { name: NAME, workflow_definition: definition, workflow_configurations });
await call('POST', `/api/v1/workflow/${wid}/publish`).catch(e => { if (!/No draft to publish/i.test(String(e.message))) throw e; });
const live = await call('GET', `/api/v1/workflow/fetch/${wid}`);
console.log(`"${live.name}": workflow ${wid}, uuid ${live.workflow_uuid}, stack "${STACK}", limits ${JSON.stringify({ max_call_duration: 180, max_user_idle_timeout: 10 })}`);
