// The first line of a partner-outreach call. Dograh speaks it the moment the call is answered (the Start node's
// greeting, no AI round-trip), so it is written out per language here and passed in as the `opening_line` call
// variable. Calls without it fall back to the Hindi line in scripts/setup-outreach.mjs.
const LINES = {
  gujarati: a => `Hello, shu hu ${a} sathe vaat kari rahi chu?`,
  hindi: a => `Hello, main Kiara, RecruitX se. Kya ${a} se baat ho rahi hai?`,
  english: a => `Hello, am I speaking with ${a}?`,
};

export function openingLine(language, agencyName) {
  const lang = String(language || '').trim().toLowerCase();
  const agency = String(agencyName || '').replace(/[{}]/g, '').trim();
  const make = LINES[lang] || LINES.hindi; // outreach is Hindi/Hinglish unless a lead says otherwise
  return make(agency || (lang === 'english' ? 'your agency' : lang === 'hindi' ? 'aapki agency' : 'tamari agency'));
}
