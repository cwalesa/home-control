/*
 * Home: the private half of the app. Runs in Google Apps Script in the owner's account.
 * The phone page sends it short requests with a private key, and it passes them to Alexa through Voice Monkey.
 * Nothing secret is in this file. The key and the Voice Monkey token are kept in Script Properties.
 */

const VM = 'https://api-v3.voicemonkey.io';

function prop(name, value) {
  const store = PropertiesService.getScriptProperties();
  if (value === undefined) return store.getProperty(name);
  if (value === null) store.deleteProperty(name);
  else store.setProperty(name, String(value));
  return value;
}

// One property holds at most 9 KB, so longer settings are split across several.
function saveBig(name, data) {
  const text = JSON.stringify(data), size = 2800, parts = Math.ceil(text.length / size);
  const old = Number(prop(name + '_PARTS') || 0);
  for (let i = 0; i < parts; i++) prop(name + '_' + i, text.slice(i * size, (i + 1) * size));
  prop(name + '_PARTS', parts);
  for (let i = parts; i < old; i++) prop(name + '_' + i, null);
}
function loadBig(name) {
  const parts = Number(prop(name + '_PARTS') || 0);
  let text = '';
  for (let i = 0; i < parts; i++) text += prop(name + '_' + i);
  return text ? JSON.parse(text) : null;
}

/* ---------- Pairing ---------- */

// Run this from the editor, then open the app and tap Connect within 15 minutes.
function setup() {
  prop('PAIR_UNTIL', Date.now() + 15 * 60 * 1000);
  Logger.log('Ready. Open the app and tap Connect within 15 minutes.');
}

function pair(key) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (Number(prop('PAIR_UNTIL') || 0) < Date.now()) throw new Error('Pairing is closed. Run setup in the script, then try again.');
    if (!/^[0-9a-f]{32}$/.test(key || '')) throw new Error('That key is not valid.');
    prop('KEY', key);
    prop('PAIR_UNTIL', null);
    return { paired: true };
  } finally { lock.releaseLock(); }
}

/* ---------- Requests from the app ---------- */

function doPost(e) {
  let out;
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.action === 'pair') out = { ok: true, data: pair(req.key) };
    else {
      const key = prop('KEY');
      if (!key || req.key !== key) throw new Error('This phone is not connected to the house anymore. Connect it again in Settings.');
      if (!Object.prototype.hasOwnProperty.call(ACTIONS, req.action)) throw new Error('The app asked for something this version does not know.');
      out = { ok: true, data: ACTIONS[req.action](req) };
    }
  } catch (err) {
    out = { ok: false, error: err.message || String(err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return ContentService.createTextOutput('This address is used by the Home app. There is nothing to see here.');
}

const ACTIONS = {
  state: () => state(),
  trigger: r => { trigger([r.id]); return { sent: true }; },
  say: r => { say(r.text, r.to); return { sent: true }; },
  scene: r => runScene(r.id),
  tryScene: r => runSteps(cleanScene(r.scene, 0)),
  cancelLater: r => cancelLater(r.uid),
  saveConfig: r => saveConfig(r.config),
  saveToken: r => saveToken(r.token),
  usage: () => vm('/usage', {}).data
};

function state() {
  const out = { alexaReady: !!prop('VM_TOKEN'), alexaError: null, speakers: [], triggers: [], config: null, waiting: waiting() };
  if (out.alexaReady) {
    try {
      const list = vm('/devices', {}).data || [];
      const pick = kind => list.filter(d => d.capability === kind).map(d => ({ id: d.id, name: d.name }));
      out.speakers = pick('speakers');
      out.triggers = pick('routines');
    } catch (err) { out.alexaError = err.message; }
  }
  out.config = loadBig('CONFIG') || { scenes: [], hidden: [], morning: { on: false, time: '05:45', scene: '', speak: true, to: [] } };
  return out;
}

/* ---------- Alexa, through Voice Monkey ---------- */

const VM_ERRORS = {
  UNAUTHORIZED: 'Alexa is not connected yet.',
  INVALID_TOKEN: 'Voice Monkey did not accept the token.',
  USER_NOT_FOUND: 'Voice Monkey did not accept the token.',
  DEVICE_NOT_FOUND: 'That button or speaker no longer exists in Voice Monkey.',
  MONTHLY_QUOTA_EXCEEDED: 'This month\'s free Alexa requests are used up.',
  THROTTLED: 'Too many taps at once. Wait a minute and try again.',
  ALEXA_TRIGGER_FAILED: 'Alexa did not take the request. Try again.'
};
const vmError = e => VM_ERRORS[String(e).split(':')[0]] || 'Alexa did not take the request (' + e + ').';

function vm(path, body, token) {
  token = token || prop('VM_TOKEN');
  if (!token) throw new Error(VM_ERRORS.UNAUTHORIZED);
  const res = UrlFetchApp.fetch(VM + path, { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token }, payload: JSON.stringify(body) });
  let out;
  try { out = JSON.parse(res.getContentText()); } catch (err) { out = { error: 'error ' + res.getResponseCode() }; }
  if (!out.success) throw new Error(vmError(out.error || 'error ' + res.getResponseCode()));
  const bad = (out.devices || []).filter(d => !d.ok);
  if (bad.length) throw new Error(vmError(bad[0].error));
  return out;
}

function saveToken(token) {
  token = String(token || '').trim();
  if (!token) throw new Error('Paste the token first.');
  vm('/devices', {}, token); // stops here if Voice Monkey refuses it
  prop('VM_TOKEN', token);
  return { saved: true };
}

function inTens(ids, send) {
  for (let i = 0; i < ids.length; i += 10) send(ids.slice(i, i + 10));
}
function trigger(ids) {
  ids = idList(ids).filter(Boolean);
  if (!ids.length) throw new Error('Pick an Alexa button.');
  inTens(ids, some => vm('/trigger', { device: some }));
}
function say(text, to) {
  const words = String(text || '').trim().slice(0, 300);
  if (!words) throw new Error('Type something to announce.');
  to = idList(to);
  if (!to.length) throw new Error('Pick at least one room.');
  inTens(to, some => vm('/announce', { device: some, speech: words }));
}

/* ---------- Scenes and actions ---------- */
// Both are a list of steps run in order. show decides where the app puts it: 'scene' or 'action'.
// Steps: { do: 'press', ids }, { do: 'say', text, to }, { do: 'wait', min }

const idList = a => (Array.isArray(a) ? a : []).map(String).slice(0, 40);

function cleanStep(x) {
  if (x.do === 'press') return { do: 'press', ids: idList(x.ids) };
  if (x.do === 'say') return { do: 'say', text: String(x.text || '').slice(0, 300), to: idList(x.to) };
  if (x.do === 'wait') return { do: 'wait', min: Math.min(180, Math.max(1, Math.round(Number(x.min)) || 5)) };
  return null;
}
function cleanScene(x, i) {
  return { id: String(x.id || 'scene' + i), name: String(x.name || 'Scene').slice(0, 30), show: x.show === 'action' ? 'action' : 'scene',
    icon: String(x.icon || '').slice(0, 12), steps: (x.steps || []).slice(0, 15).map(cleanStep).filter(Boolean) };
}
function saveConfig(c) {
  const m = c.morning || {};
  const clean = {
    scenes: (c.scenes || []).slice(0, 40).map(cleanScene),
    hidden: idList(c.hidden),
    morning: { on: !!m.on, time: /^([01]\d|2[0-3]):[0-5]\d$/.test(m.time) ? m.time : '05:45', scene: String(m.scene || ''), speak: !!m.speak, to: idList(m.to) }
  };
  saveBig('CONFIG', clean);
  installMorning(clean.morning);
  return clean;
}

function runScene(id) {
  const scene = ((loadBig('CONFIG') || {}).scenes || []).filter(x => x.id === id)[0];
  if (!scene) throw new Error('That one no longer exists.');
  return runSteps(scene);
}

// Every step is tried, even if an earlier one fails, and each result is reported.
// At a wait, the remaining steps are put aside and a one-time timer picks them up.
function runSteps(scene) {
  const done = [];
  let later = 0;
  const attempt = (what, run) => {
    try { run(); done.push({ what: what, ok: true }); } catch (err) { done.push({ what: what, ok: false, error: err.message }); }
  };
  for (let i = 0; i < scene.steps.length; i++) {
    const x = scene.steps[i];
    if (x.do === 'press') attempt('Alexa', () => trigger(x.ids));
    else if (x.do === 'say') attempt('Announcement', () => say(x.text, x.to));
    else if (x.do === 'wait') {
      const rest = scene.steps.slice(i + 1);
      if (rest.length) attempt('Wait', () => { putAside(scene.name, rest, x.min); later = x.min; });
      break;
    }
  }
  if (!done.length) throw new Error('There is nothing to do yet. Add a step.');
  return { steps: done, later: later, waiting: waiting() };
}

const waiting = () => (loadBig('QUEUE') || []).filter(q => q.due > Date.now() - 600000).map(q => ({ uid: q.uid, name: q.name, due: q.due }));

function withQueue(change) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const q = (loadBig('QUEUE') || []).filter(x => x.due > Date.now() - 3600000);
    const out = change(q);
    saveBig('QUEUE', q);
    return out;
  } finally { lock.releaseLock(); }
}
function putAside(name, steps, minutes) {
  withQueue(q => {
    if (q.length >= 10) throw new Error('Too many things are already waiting. Cancel one first.');
    const t = ScriptApp.newTrigger('laterRun').timeBased().after(minutes * 60000).create();
    q.push({ uid: t.getUniqueId(), name: name, due: Date.now() + minutes * 60000, steps: steps });
  });
}
function takeOut(uid) {
  ScriptApp.getProjectTriggers().filter(t => t.getUniqueId() === uid).forEach(t => ScriptApp.deleteTrigger(t));
  return withQueue(q => {
    const at = q.findIndex(x => x.uid === uid);
    return at < 0 ? null : q.splice(at, 1)[0];
  });
}
function cancelLater(uid) {
  takeOut(String(uid));
  return { waiting: waiting() };
}
function laterRun(e) {
  const item = e && e.triggerUid ? takeOut(String(e.triggerUid)) : null;
  return item ? runSteps(item) : null;
}

/* ---------- School mornings ---------- */

function installMorning(m) {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'morningRun').forEach(t => ScriptApp.deleteTrigger(t));
  if (!m.on) return;
  const at = m.time.split(':').map(Number);
  ScriptApp.newTrigger('morningRun').timeBased().everyDays(1).atHour(at[0]).nearMinute(at[1]).create();
}

function morningRun() {
  const config = loadBig('CONFIG') || {}, m = config.morning || {};
  const now = new Date(), zone = Session.getScriptTimeZone();
  if (!m.on || Number(Utilities.formatDate(now, zone, 'u')) > 5) return 'skipped';
  const events = CalendarApp.getDefaultCalendar().getEventsForDay(now);
  if (events.some(e => e.isAllDayEvent() && /no school|no students|\bbreak\b|holiday|snow day/i.test(e.getTitle()))) return 'no school';
  const scene = config.scenes.filter(x => x.id === m.scene)[0];
  if (scene) { try { runSteps(scene); } catch (err) { Logger.log(err.message); } }
  if (m.speak && m.to.length) {
    const first = events.filter(e => !e.isAllDayEvent() && e.getStartTime() > now).sort((a, b) => a.getStartTime() - b.getStartTime())[0];
    say(first ? 'Good morning. First on your calendar is ' + first.getTitle() + ' at ' + Utilities.formatDate(first.getStartTime(), zone, 'h:mm a') + '.'
      : 'Good morning. Nothing else is on your calendar today.', m.to);
  }
  return 'ran';
}
