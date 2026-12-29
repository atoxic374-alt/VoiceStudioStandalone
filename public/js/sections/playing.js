// Playing: presses chosen buttons in a text room and can answer with a phrase.
import { logActivity } from '../activity-log.js';
import { chooseAccounts } from '../choose.js';
import { accountTitle, api, findClient, on, post, readStorage, refresh, store, titleOf, writeStorage } from '../core.js';
import { count, formatInterval, formatTime, isolate, list, ltr, serverText, t } from '../i18n.js';
import { loadPlaying } from '../live.js';
import { runOperation } from '../operations.js';
import { accountItems, createPicker } from '../picker.js';
import {
  accountHeading, avatar, button, byId, chip, confirmAction, empty, errorText, feedback, fillSelect, h, icon, nameLine, renderList, setDisabled, setText, toast, withBusy,
} from '../ui.js';

const DRAFT_KEY = 'playing-draft';
const CHOSEN_KEY = 'playing-restart-accounts';
const EVENTS_PAGE = 40;
const MAX_STEPS = 30;
const DEFAULT_INTERVAL = 60; // seconds
const DRAFT_VERSION = 2; // 2: the check is made every minute; before it was every 5 seconds
let tab = null;
let accounts = null;
let rooms = null;
let editing = ''; // the account whose saved setup is open in the form
let guilds = null;
let channels = { guildId: '', list: [], at: 0 };
let events = [];
let eventsShown = EVENTS_PAGE;
let stepIds = 0;
const phrases = new Map(); // account → step id → its own phrase
const chosenSessions = new Set();

// --- The form --------------------------------------------------------------
const newStep = ({ button: name = '', phrase = '' } = {}) => ({ id: stepIds += 1, button: name, phrase });
const emptyDraft = () => ({ scenarioName: '', guildId: '', channelId: '', interval: DEFAULT_INTERVAL, accountDelay: 0, steps: [newStep()] });
let draft = emptyDraft();

function loadDraft() {
  const saved = readStorage(DRAFT_KEY, null);
  if (!saved || typeof saved !== 'object') return;
  const steps = Array.isArray(saved.steps) && saved.steps.length ? saved.steps.map(newStep) : [newStep()];
  const hasOldDefault = Number(saved.interval) === 5 && saved.version !== DRAFT_VERSION;
  const interval = (!hasOldDefault && Number(saved.interval)) || DEFAULT_INTERVAL;
  draft = { ...emptyDraft(), scenarioName: saved.scenarioName || '', guildId: saved.guildId || '', channelId: saved.channelId || '', interval, accountDelay: Number(saved.accountDelay) || 0, steps };
}
const saveDraft = () => writeStorage(DRAFT_KEY, { ...draft, version: DRAFT_VERSION, steps: draft.steps.map(({ button: name, phrase }) => ({ button: name, phrase })) });
const readySteps = () => draft.steps.filter((step) => step.button.trim());
const channel = () => channels.list.find((item) => item.id === draft.channelId);

function fillForm() {
  byId('playingName').value = draft.scenarioName;
  byId('playingInterval').value = draft.interval;
  byId('playingDelay').value = draft.accountDelay;
  rooms.set(draft.channelId ? [draft.channelId] : []);
}
// A list that could not be loaded says why, and is tried again while the section is open.
let retry = 0;
function loadFailed(note, error) {
  feedback(note, errorText(error), 'error');
  clearTimeout(retry);
  retry = setTimeout(() => { if (byId('playing').offsetParent) loadPlaces(); }, 5000);
}
async function loadGuilds() {
  try {
    guilds = (await api('/api/playing/channels')).guilds || [];
    feedback(byId('playingGuildFeedback'));
  } catch (error) { loadFailed(byId('playingGuildFeedback'), error); }
  refresh();
}
async function loadChannels() {
  const { guildId } = draft;
  if (!guildId || (channels.guildId === guildId && channels.at)) return;
  if (channels.guildId !== guildId) channels = { guildId, list: [], at: 0 };
  channels.loading = true;
  try {
    const answer = await api(`/api/playing/channels?guildId=${encodeURIComponent(guildId)}`);
    if (draft.guildId !== guildId) return;
    channels = { guildId, list: answer.channels || [], at: Date.now() };
    feedback(byId('playingRoomsFeedback'));
  } catch (error) {
    if (draft.guildId !== guildId) return;
    channels.loading = false;
    loadFailed(byId('playingRoomsFeedback'), error);
  }
  refresh();
}
const loadPlaces = () => { loadGuilds(); loadChannels(); };
function changed() { saveDraft(); refresh(); }

function move(step, by) {
  const from = draft.steps.indexOf(step);
  const to = from + by;
  if (to < 0 || to >= draft.steps.length) return;
  draft.steps.splice(to, 0, ...draft.steps.splice(from, 1));
  changed();
}
function stepRow(step, index) {
  const field = (label, name, max, placeholder) => h('label', { class: 'field' }, h('span', {}, label),
    h('input', { type: 'text', class: 'input', maxlength: max, placeholder, value: step[name], oninput: (event) => { step[name] = event.target.value; saveDraft(); refresh(); } }));
  const tool = (label, name, action, disabled) => h('button', { type: 'button', class: 'icon-button', 'aria-label': label, title: label, dataset: { act: name }, disabled: !!disabled, onclick: action }, icon(name));
  return h('div', { class: 'step' },
    h('span', { class: 'step-number' }, index + 1),
    field(t('playing.button'), 'button', 80, t('playing.buttonExample')),
    field(t('playing.phrase'), 'phrase', 500, t('playing.phraseExample')),
    h('div', { class: 'step-tools' },
      tool(t('playing.up'), 'up', () => move(step, -1), index === 0),
      tool(t('playing.down'), 'down', () => move(step, 1), index === draft.steps.length - 1),
      tool(t('playing.removeStep'), 'trash', () => { draft.steps = draft.steps.filter((item) => item !== step); if (!draft.steps.length) draft.steps.push(newStep()); changed(); })));
}
function phraseFields(name) {
  const own = phrases.get(name) || new Map();
  const number = chip('', 'gold');
  const showNumber = () => { number.textContent = ltr(own.size); number.hidden = !own.size; };
  showNumber();
  return h('details', { class: 'own-phrases' },
    h('summary', {}, avatar(findClient(name), name), h('bdi', {}, titleOf(name)), number),
    readySteps().map((step) => h('label', { class: 'field' }, h('span', {}, h('bdi', {}, step.button)),
      h('input', {
        type: 'text', class: 'input', maxlength: 500, placeholder: step.phrase || t('playing.noPhrase'), value: own.get(step.id) || '',
        oninput: (event) => {
          if (event.target.value.trim()) own.set(step.id, event.target.value); else own.delete(step.id);
          phrases.set(name, own);
          showNumber();
        },
      }))));
}

function accountProblem(client) {
  if (!draft.channelId || !channel()) return '';
  return channel().accounts.includes(client.name) ? '' : t('playing.noAccess');
}
const sessionOf = (name) => store.playing.find((session) => session.account === name);
function accountNote(client) {
  const session = sessionOf(client.name);
  return t(session?.active ? 'playing.status.running' : session ? 'playing.hasSetup' : 'playing.noSetup');
}
function formProblem() {
  if (!draft.guildId) return t('voice.serverFirst');
  if (!draft.channelId || (channels.at && !channel())) return t('playing.needRoom');
  if (!readySteps().length) return t('playing.needButton');
  return accounts.value().length ? '' : t('voice.needAccounts');
}

async function saveSetup(run) {
  const chosen = accounts.value();
  const steps = readySteps();
  const setup = {
    scenarioName: draft.scenarioName.trim() || t('playing.defaultName'),
    guildId: draft.guildId, channelId: draft.channelId, channelName: channel()?.name || '',
    intervalMs: Math.max(1.5, Number(draft.interval) || DEFAULT_INTERVAL) * 1000,
  };
  await runOperation({
    title: t(run ? 'playing.savingAndRunning' : 'playing.saving'),
    accounts: chosen,
    // One account that fails must not stop the others.
    run: async (update) => {
      const saved = [];
      for (const account of chosen) {
        const own = phrases.get(account);
        try {
          await post('/api/playing/save', { ...setup, account, steps: steps.map((step) => ({ button: step.button.trim(), phrase: (own?.get(step.id) ?? step.phrase).trim() })) });
          saved.push(account);
          if (!run) update({ name: account, ok: true });
        } catch (error) { update({ name: account, ok: false, error: error.message }); }
      }
      if (!run || !saved.length) return {};
      return startAnswer(await post('/api/playing/start', { accounts: saved, accountDelayMs: delayMs() }));
    },
  });
  if (editing && chosen.includes(editing)) editing = '';
  await loadPlaying().catch(() => {});
  if (store.playing.some((session) => chosen.includes(session.account))) tab = 'sessions';
  refresh();
}

// --- Saved sessions --------------------------------------------------------
const delayMs = () => Math.max(0, Number(draft.accountDelay) || 0) * 1000;
const startAnswer = (answer) => ({ results: (answer.results || []).map((result) => ({ ...result, name: result.account })) });
async function startSessions(names) {
  await runOperation({ title: t('playing.starting'), accounts: names, run: async () => startAnswer(await post('/api/playing/start', { accounts: names, accountDelayMs: delayMs() })) });
  await loadPlaying().catch(() => {});
}
async function stopSessions(names) {
  await runOperation({ title: t('playing.stopping'), accounts: names, run: async () => startAnswer(await post('/api/playing/stop', { accounts: names })) });
  await loadPlaying().catch(() => {});
}
async function stopEverything() {
  const running = store.playing.filter((session) => session.active).length;
  if (!await confirmAction({ title: t('playing.stopAll'), text: t('playing.stopAllText', { count: count(running, 'session') }), action: t('playing.stopAll') })) return;
  try {
    const answer = await post('/api/playing/emergency-stop');
    toast(t('playing.stoppedAll', { count: count(answer.stopped || 0, 'session') }), 'success');
    logActivity({ title: t('playing.stopAll'), detail: count(answer.stopped || 0, 'session'), tone: 'warn' });
  } catch (error) { toast(errorText(error), 'error'); }
  await loadPlaying().catch(() => {});
}
async function removeSession(name) {
  if (!await confirmAction({ title: t('playing.removeTitle'), text: t('playing.removeText', { account: titleOf(name) }), action: t('playing.remove') })) return;
  try {
    await post('/api/playing/delete', { account: name });
    chosenSessions.delete(name);
    logActivity({ title: t('playing.removeTitle'), tone: 'warn', account: name });
  } catch (error) { toast(errorText(error), 'error'); }
  await loadPlaying().catch(() => {});
}
function copySession(source) {
  chooseAccounts({
    title: t('playing.copy'),
    // The server gives the copies the same running state as the original.
    text: t(source.active ? 'playing.copyRunning' : 'playing.copyStopped', { name: source.scenarioName, account: titleOf(source.account) }),
    action: t(source.active ? 'playing.copyAndStart' : 'playing.copyOnly'),
    load: async () => {
      const answer = source.guildId ? await api(`/api/playing/channels?guildId=${encodeURIComponent(source.guildId)}`) : {};
      const allowed = answer.channels?.find((item) => item.id === source.channelId)?.accounts;
      return accountItems(store.clients.filter((client) => client.name !== source.account), {
        check: (client) => (sessionOf(client.name) ? t('playing.hasSetup') : allowed && !allowed.includes(client.name) ? t('playing.noAccess') : ''),
      });
    },
    confirm: async (chosen) => {
      const answer = await post('/api/playing/add-accounts', { sourceAccount: source.account, accounts: chosen });
      await loadPlaying().catch(() => {});
      const failed = (answer.results || []).filter((result) => !result.ok);
      toast(failed.length ? list(failed.map((result) => `${titleOf(result.account)}: ${serverText(result.error)}`)) : t('playing.copied', { count: count(answer.added || 0, 'account') }), failed.length ? 'error' : 'success');
    },
  });
}
function editSession(session) {
  editing = session.account;
  draft = {
    ...draft, scenarioName: session.scenarioName || '', guildId: session.guildId || '', channelId: session.channelId || '',
    interval: Math.max(1.5, Number(session.intervalMs || DEFAULT_INTERVAL * 1000) / 1000), steps: (session.steps || []).map(newStep),
  };
  if (!draft.steps.length) draft.steps.push(newStep());
  phrases.clear();
  fillForm();
  accounts.set([session.account]);
  tab = 'setup';
  saveDraft();
  loadChannels();
  refresh();
}
function cancelEdit() {
  editing = '';
  draft = { ...emptyDraft(), accountDelay: draft.accountDelay };
  phrases.clear();
  fillForm();
  accounts.set([]);
  changed();
}

const STATUS_TONES = { running: 'success', starting: 'warn', waiting: 'success', error: 'error' };
function sessionStatus(session) {
  if (session.status === 'error') return 'error';
  if (!session.active) return 'stopped';
  return session.status === 'waiting' || session.status === 'starting' ? session.status : 'running';
}
// The last run counts only while the session goes on, or when it ended the session.
const lastRun = ({ active, status, lastResult }) => ((active || status === 'error') && !lastResult?.stopped && lastResult) || {};
function lastText(session) {
  const { error, waiting, available } = lastRun(session);
  const { lastAction } = session;
  if (error && !waiting) return serverText(error);
  if (waiting && available?.length) return t('playing.available', { buttons: list(available.slice(0, 6)) });
  if (!lastAction?.button) return '';
  const phrase = lastAction.phrase ? ` · ${t('playing.sentPhrase', { phrase: lastAction.phrase })}` : '';
  return `${t('playing.lastButton', { button: lastAction.button })}${phrase}${lastAction.noResponse ? ` · ${t('playing.noAnswer')}` : ''}`;
}
function sessionRow({ session, status, last }) {
  const name = session.account;
  const { ok, waiting } = lastRun(session);
  const checkbox = h('input', {
    type: 'checkbox', checked: chosenSessions.has(name), 'aria-label': t('playing.choose', { account: titleOf(name) }), dataset: { act: 'choose' },
    onchange: () => {
      if (checkbox.checked) chosenSessions.add(name); else chosenSessions.delete(name);
      writeStorage(CHOSEN_KEY, [...chosenSessions]);
      refresh();
    },
  });
  const press = (label, iconName, tone, action) => button(label, { icon: iconName, tone: `${tone} small`, dataset: { act: iconName }, onclick: (event) => withBusy(event.currentTarget, async () => action()) });
  return h('div', { class: 'row session-row' },
    h('div', { class: 'row-who' }, checkbox, accountHeading(name)),
    h('div', { class: 'row-where' },
      h('strong', {}, nameLine(session.scenarioName || t('playing.defaultName'))),
      h('small', {}, session.channelName && h('bdi', {}, `#${session.channelName}`), ' · ', count(session.steps?.length || 0, 'button'), ' · ', t('playing.every', { interval: formatInterval(session.intervalMs) }))),
    chip(t(`playing.status.${status}`), STATUS_TONES[status] || ''),
    h('div', { class: 'row-actions' },
      session.active ? press(t('playing.stop'), 'stop', 'danger', () => stopSessions([name])) : press(t('playing.start'), 'play', 'ghost', () => startSessions([name])),
      press(t('playing.edit'), 'edit', 'ghost', () => editSession(session)),
      press(t('playing.copy'), 'copy', 'ghost', () => copySession(session)),
      press(t('playing.remove'), 'trash', 'ghost', () => removeSession(name))),
    last && h('p', { class: status === 'error' || (ok === false && !waiting) ? 'row-problem' : 'row-info' }, last));
}

// --- Event log -------------------------------------------------------------
const EVENT_KINDS = {
  clicks: /^button\.(click|found)/,
  messages: /^phrase\./,
  waiting: /waiting|cooldown/,
  problems: /failed|invalid|no-response|rate-limited|paused|skipped/,
};
const EVENT_TONES = [[EVENT_KINDS.problems, 'error'], [/completed|started$/, 'success']];
async function loadEvents() {
  try { events = (await api('/api/playing/events')).events || []; } catch (error) { toast(errorText(error), 'error'); }
  refresh();
}
function eventDetail(event) {
  const result = event.result || {};
  const available = event.available?.length ? event.available : result.available;
  const requested = Array.isArray(event.requested) ? list(event.requested) : event.requested;
  return [
    event.label || event.button || requested || result.button,
    event.phrase,
    serverText(event.error || result.error || (event.reason && event.event === 'paused' ? event.reason : '')),
    Array.isArray(event.accounts) && list(event.accounts.map(titleOf)),
    available?.length && t('playing.available', { buttons: list(available.slice(0, 8)) }),
  ].filter(Boolean).join(' · ');
}
// While an account waits there is one entry per scan; they are shown as one
// line, also when the entries of several accounts are mixed.
function eventRows() {
  const query = byId('eventSearch').value.trim().toLocaleLowerCase();
  const kind = byId('eventKind').value;
  const account = byId('eventAccount').value;
  const rows = [];
  const latest = new Map();
  for (const [index, event] of events.entries()) {
    if (event.event === 'action.waiting' || event.event === 'action.completed') continue;
    if ((account && event.account !== account) || (EVENT_KINDS[kind] && !EVENT_KINDS[kind].test(event.event))) continue;
    const detail = eventDetail(event);
    if (query && !`${event.account || ''} ${titleOf(event.account || '')} ${detail}`.toLocaleLowerCase().includes(query)) continue;
    const last = latest.get(event.account);
    if (event.event === 'button.waiting' && last?.event === event.event && last.detail === detail) { last.times += 1; continue; }
    const row = { id: `${event.time}-${events.length - index}`, event: event.event, account: event.account || '', time: event.time, detail, times: 1 };
    latest.set(event.account, row);
    rows.push(row);
  }
  return rows;
}
const eventName = (name) => t(`playing.event.${name}`);
function eventRow(row) {
  return h('div', { class: 'row log-row' },
    row.account ? avatar(findClient(row.account), row.account) : icon('play'),
    h('div', { class: 'row-text' }, h('strong', {}, eventName(row.event), row.account && [' — ', h('bdi', {}, titleOf(row.account))]), h('small', {}, row.detail)),
    row.times > 1 && chip(ltr(`×${row.times}`), 'faint'),
    chip(formatTime(row.time), EVENT_TONES.find(([pattern]) => pattern.test(row.event))?.[1] || 'faint'));
}

export const playing = {
  init() {
    loadDraft();
    for (const name of readStorage(CHOSEN_KEY, []) || []) chosenSessions.add(name);
    rooms = createPicker(byId('playingRooms'), {
      multiple: false, noun: 'room', label: 'playing.room', searchText: 'voice.searchRooms',
      emptyText: () => (!draft.guildId ? 'voice.serverFirst' : channels.loading ? 'common.loading' : 'voice.noRooms'),
      onChange: ([id]) => { draft.channelId = id || ''; changed(); },
    });
    accounts = createPicker(byId('playingAccounts'), { label: 'voice.accounts', emptyText: 'common.noAccounts', onChange: () => this.render() });
    fillForm();
    for (const node of document.querySelectorAll('[data-playing-tab]')) {
      node.addEventListener('click', () => { tab = node.dataset.playingTab; if (tab === 'log') loadEvents(); this.render(); });
    }
    byId('playingName').addEventListener('input', (event) => { draft.scenarioName = event.target.value; saveDraft(); });
    byId('playingInterval').addEventListener('input', (event) => { draft.interval = event.target.value; changed(); });
    byId('playingDelay').addEventListener('input', (event) => { draft.accountDelay = event.target.value; saveDraft(); });
    byId('playingGuild').addEventListener('input', (event) => {
      draft.guildId = event.target.value;
      draft.channelId = '';
      rooms.set([]);
      changed();
      loadChannels();
    });
    byId('playingAddStep').addEventListener('click', () => {
      draft.steps.push(newStep());
      changed();
      requestAnimationFrame(() => byId('playingSteps').lastElementChild?.querySelector('input').focus());
    });
    byId('playingForm').addEventListener('submit', (event) => event.preventDefault());
    const press = (id, action) => byId(id).addEventListener('click', (event) => withBusy(event.currentTarget, action).finally(refresh));
    press('playingSave', () => saveSetup(false));
    press('playingRun', () => saveSetup(true));
    press('sessionsStart', () => startSessions(this.chosen(false)));
    press('sessionsStop', () => stopSessions(this.chosen(true)));
    press('sessionsStopAll', stopEverything);
    byId('playingCancelEdit').addEventListener('click', cancelEdit);
    for (const id of ['eventSearch', 'eventKind', 'eventAccount']) byId(id).addEventListener('input', () => { eventsShown = EVENTS_PAGE; this.render(); });
    byId('eventsMore').addEventListener('click', () => { eventsShown += EVENTS_PAGE; this.render(); });
    byId('sessionsNew').addEventListener('click', () => { tab = 'setup'; this.render(); });
    let waiting = null;
    on('playing-event', () => {
      if (tab !== 'log' || !byId('playing').offsetParent || waiting) return;
      waiting = setTimeout(() => { waiting = null; loadEvents(); }, 1000);
    });
    on('catalog', () => { channels.at = 0; if (byId('playing').offsetParent) loadPlaces(); });
  },
  show() {
    loadPlaying().catch(() => {});
    loadPlaces();
    if (tab === 'log') loadEvents();
  },
  chosen: (active) => store.playing.filter((session) => !!session.active === active && chosenSessions.has(session.account)).map((session) => session.account),
  render() {
    if (store.playingLoaded) tab ||= store.playing.length ? 'sessions' : 'setup';
    const current = tab || 'sessions';
    for (const node of document.querySelectorAll('[data-playing-tab]')) node.setAttribute('aria-selected', String(node.dataset.playingTab === current));
    for (const node of document.querySelectorAll('[data-playing-panel]')) node.hidden = node.dataset.playingPanel !== current;
    if (current === 'sessions') this.renderSessions();
    if (current === 'setup') this.renderSetup();
    if (current === 'log') this.renderLog();
  },
  renderSessions() {
    renderList(byId('sessionsList'), store.playing.map((session) => ({ session, status: sessionStatus(session), last: lastText(session) })), {
      key: ({ session }) => session.account,
      signature: ({ session, status, last }) => JSON.stringify([status, last, !!session.active, session.scenarioName, session.channelName, session.steps, session.intervalMs, accountTitle(findClient(session.account)), findClient(session.account)?.avatar]),
      render: sessionRow,
      emptyNode: empty(t('playing.noSessions'), 'play'),
    });
    const start = this.chosen(false).length;
    const stop = this.chosen(true).length;
    setDisabled(byId('sessionsStart'), !start);
    setDisabled(byId('sessionsStop'), !stop);
    setDisabled(byId('sessionsStopAll'), !store.playing.some((session) => session.active));
    setText(byId('sessionsStart').lastElementChild, start ? t('playing.startCount', { count: ltr(start) }) : t('playing.startChosen'));
    setText(byId('sessionsStop').lastElementChild, stop ? t('playing.stopCount', { count: ltr(stop) }) : t('playing.stopChosen'));
  },
  renderSetup() {
    byId('playingEditBar').hidden = !editing;
    setText(byId('playingEditText'), editing ? t('playing.editing', { account: titleOf(editing) }) : '');
    const known = (guilds || []).map((guild) => ({ value: guild.id, label: guild.name }));
    fillSelect(byId('playingGuild'), [{ value: '', label: t(!guilds || known.length ? 'voice.pickServer' : 'voice.noServers') }, ...known], draft.guildId);
    rooms.setItems(channels.guildId === draft.guildId ? channels.list.map((item) => ({ id: item.id, icon: 'hash', title: item.name, tags: [{ text: count(item.accounts.length, 'account'), tone: 'faint' }] })) : []);
    renderList(byId('playingSteps'), draft.steps, { key: (step) => step.id, signature: (step, index) => `${index}/${draft.steps.length}`, render: stepRow });
    setDisabled(byId('playingAddStep'), draft.steps.length >= MAX_STEPS);
    accounts.setItems(accountItems(store.clients, { check: accountProblem, subtitle: accountNote }));
    const chosen = accounts.value();
    const steps = readySteps();
    renderList(byId('playingPhrases'), steps.length ? chosen : [], { key: (name) => name, signature: (name) => JSON.stringify([titleOf(name), findClient(name)?.avatar, steps]), render: phraseFields });
    byId('playingPhrasesGroup').hidden = !steps.length || !chosen.length;
    const problem = formProblem();
    setText(byId('playingHint'), problem || t('playing.ready', { count: count(chosen.length, 'account'), buttons: count(steps.length, 'button'), room: isolate(`#${channel()?.name || ''}`) }));
    setDisabled(byId('playingSave'), problem);
    setDisabled(byId('playingRun'), problem);
  },
  renderLog() {
    const names = [...new Set(events.map((event) => event.account).filter(Boolean))].sort();
    fillSelect(byId('eventAccount'), [{ value: '', label: t('common.allAccounts') }, ...names.map((name) => ({ value: name, label: titleOf(name) }))], byId('eventAccount').value);
    fillSelect(byId('eventKind'), ['', ...Object.keys(EVENT_KINDS)].map((kind) => ({ value: kind, label: t(`playing.kind.${kind || 'all'}`) })), byId('eventKind').value);
    const rows = eventRows();
    renderList(byId('eventsList'), rows.slice(0, eventsShown), { key: (row) => row.id, render: eventRow, emptyNode: empty(t('playing.noEvents'), 'list') });
    byId('eventsMore').hidden = rows.length <= eventsShown;
  },
};
