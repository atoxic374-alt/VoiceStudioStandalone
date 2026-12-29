// The card that changes the nickname, the bio or the status of the chosen accounts.
// All three work alike and each has a list of its own. The rows show what every
// account gets, and exactly that is sent: the server makes nothing up.
import { findClient, guildList, on, post, readStorage, refresh, store, titleOf, writeStorage } from './core.js';
import { count, isolate, serverText, t } from './i18n.js';
import { loadSnapshot } from './live.js';
import { fillMenu } from './menu.js';
import { runOperation } from './operations.js';
import { createPicker } from './picker.js';
import { KINDS, quotesOf, suggestTexts } from './profile-ideas.js';
import { rotationOf } from './profile-rotation.js';
import { guildOptions } from './sections/voice.js';
import { avatar, byId, confirmAction, empty, errorText, feedback, h, iconButton, nameLine, renderList, setDisabled, setText, showFailure, withBusy } from './ui.js';

const FIELDS = ['nickname', 'bio', 'status'];
const KINDS_KEY = 'profile-kinds';
const state = Object.fromEntries(FIELDS.map((name) => [name, {
  root: null,
  picker: null, // the owner's own list
  adding: '', // what is written in the box and not in the list yet
  texts: new Map(), // account → its new text; an empty one leaves the account as it is
  typed: new Set(), // the accounts whose text was written by hand
  kinds: KINDS, // which quotes a bio or a status is taken from when nothing is ticked
  source: '', // what they were taken from when the texts were dealt out
  replaced: new Map(), // account → what the last change took away, as a change that puts it back
}]));
let field = FIELDS[0];
let accounts = [];

// A nickname can be the one of a single server. Bio and status are the same everywhere.
const IN_ROOM = 'room'; // for each account the server whose room it is in now
const EVERYWHERE = 'discord'; // the display name
let place = IN_ROOM; // or the id of a server
let servers = new Map(); // id → server

const tabs = () => document.querySelectorAll('[data-text-field]');
/** The server in which the text of an account changes: '' for all of Discord, null when it is in none. */
function serverOf(name) {
  if (field !== 'nickname' || place === EVERYWHERE) return '';
  if (place === IN_ROOM) return findClient(name)?.voice?.guildId || null;
  return servers.get(place)?.accounts.has(name) ? place : null;
}
const reachable = () => accounts.filter((name) => serverOf(name) !== null);
function textNow(name) {
  const client = findClient(name);
  const server = serverOf(name);
  return server && client?.serverNicknames ? client.serverNicknames[server] || '' : client?.texts?.[field];
}
const allTextsNow = () => store.clients.flatMap(({ texts, serverNicknames }) => [texts?.[field] || '', ...(field === 'nickname' ? Object.values(serverNicknames || {}) : [])]);
const linesOf = (text) => [...new Set(text.split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean))];

// --- The new texts ---------------------------------------------------------
// Every chosen account gets a text. Other ticks in the list deal out anew, but
// what was written by hand stays until new texts are asked for.
function fillIn({ again = false } = {}) {
  const own = state[field];
  const { texts, typed } = own;
  const ticked = own.picker.value();
  const source = (ticked.length ? ticked : own.kinds).join('\n');
  if (again) typed.clear();
  if (again || source !== own.source) for (const name of [...texts.keys()]) if (!typed.has(name)) texts.delete(name);
  own.source = source;
  const names = reachable();
  const missing = names.filter((name) => !texts.has(name));
  if (!missing.length) return;
  const given = names.filter((name) => texts.has(name)).map((name) => texts.get(name));
  suggestTexts(field, missing.length, { own: ticked, kinds: own.kinds, given, taken: allTextsNow() }).forEach((text, index) => texts.set(missing[index], text));
}
function another(name) {
  const { picker, kinds, texts, typed } = state[field];
  const present = texts.get(name) || '';
  const ticked = picker.value();
  const others = ticked.filter((text) => text !== present);
  const given = reachable().filter((other) => other !== name).map((other) => texts.get(other) || '');
  const [text] = suggestTexts(field, 1, { own: others.length ? others : ticked, kinds, given, taken: [present, ...allTextsNow()] });
  texts.set(name, text);
  typed.delete(name);
  refresh();
}
const changes = () => reachable()
  .map((account) => ({ account, text: (state[field].texts.get(account) || '').trim(), guildId: serverOf(account) }))
  .filter(({ account, text }) => text && text !== textNow(account));

/** What a rotation starts with: the texts of the rows, and all those that it takes from later. */
export function rotationSource() {
  const { picker, kinds, texts, typed } = state[field];
  const changes = accounts.map((account) => ({ account, text: (texts.get(account) || '').trim() }));
  const ticked = picker.value();
  const byHand = changes.filter(({ account, text }) => text && typed.has(account)).map(({ text }) => text);
  return { field, accounts, changes, texts: [...new Set([...byHand, ...(ticked.length ? ticked : quotesOf(kinds))])] };
}

function presentText(name) {
  const now = textNow(name);
  if (now === undefined) return '';
  const server = place === IN_ROOM && serverOf(name) && findClient(name).voice.guildName;
  if (server) return now ? t('nickname.nowIn', { server, text: now }) : t('nickname.nowNoneIn', { server });
  return now ? t('nickname.now', { text: now }) : t('nickname.nowNone');
}
function accountRow(name) {
  const { texts, typed } = state[field];
  const title = titleOf(name);
  const who = (note) => [
    avatar(findClient(name), name),
    h('span', { class: 'row-text' }, h('strong', {}, nameLine(title)), note && h('small', { title: note }, note)),
  ];
  if (serverOf(name) === null) return h('div', { class: 'row text-row' }, who(t(place === IN_ROOM ? 'nickname.noRoom' : 'nickname.notMember')));
  const input = h('input', {
    class: 'input', type: 'text', dir: 'auto', autocomplete: 'off', spellcheck: 'false', maxlength: store.texts.limits[field],
    placeholder: t('nickname.skip'), 'aria-label': t('nickname.newFor', { account: title }), dataset: { account: name },
    oninput: () => { texts.set(name, input.value); typed.add(name); refresh(); },
  });
  return h('div', { class: 'row text-row' },
    who(presentText(name)),
    input,
    iconButton(t('nickname.another'), 'cycle', { onclick: () => another(name) }));
}

// --- Changing the accounts -------------------------------------------------
const describe = (result) => {
  if (result.ok) return { tone: 'success', text: result.text ? isolate(result.text) : t('nickname.removed') };
  if (result.error) return { tone: 'error', text: serverText(result.error) };
  return { tone: 'pending', text: serverText(result.message) || t('nickname.running') };
};
/** Returns what the server answered for every account that was changed. */
async function send(kind, title, wanted) {
  const names = wanted.map(({ account }) => account);
  const done = new Map();
  await runOperation({
    title,
    accounts: names,
    describe,
    run: async (update) => {
      const show = (result) => {
        if (result.ok) done.set(result.account, result);
        update({ ...result, name: result.account });
      };
      const stop = on('text-progress', (event) => { if (event.field === kind && names.includes(event.account)) show(event); });
      try {
        const { results = [] } = await post('/api/profile/texts/apply', { field: kind, changes: wanted });
        results.forEach(show);
      } finally { stop(); }
    },
  });
  loadSnapshot().catch(() => {}); // The names of the accounts are on the whole page.
  return [...done.values()];
}
async function change(kind, title, wanted) {
  const done = await send(kind, title, wanted);
  // Discord may have tidied a text up; the row then shows what became of it.
  for (const { account, text } of done) if (text) state[kind].texts.set(account, text);
  // Without knowing what was there before, there is nothing to put back.
  const before = done.filter((result) => result.before !== undefined && result.before !== result.text);
  if (before.length) state[kind].replaced = new Map(before.map(({ account, before: text, guildId = '' }) => [account, { account, text, guildId }]));
}
async function putBack() {
  const { replaced } = state[field];
  const done = await send(field, t('nickname.undoing'), [...replaced.values()]);
  for (const { account } of done) replaced.delete(account); // The others can be tried again.
}
async function remove() {
  const kind = field;
  const wanted = reachable().map((account) => ({ account, text: '', guildId: serverOf(account) }));
  const title = t(`nickname.remove.${kind}`);
  const text = t(`nickname.removeText.${wanted[0].guildId ? 'server' : kind}`, { count: count(wanted.length, 'account') });
  if (await confirmAction({ title, text, action: t('nickname.removeNow') })) await change(kind, title, wanted);
}

// --- The owner's own list --------------------------------------------------
async function addToList() {
  const kind = field;
  const own = state[kind];
  const note = byId('nicknameFeedback');
  const lines = linesOf(own.adding);
  if (!lines.length) {
    byId('nicknameAdd').focus();
    feedback(note, t('nickname.addFirst'), 'warn');
    return;
  }
  try {
    const { list, added, known, tooLong } = await post('/api/profile/texts/list', { field: kind, add: lines });
    store.texts.lists[kind] = list;
    // Whoever adds a name wants to use it, so it is ticked.
    own.picker.set([...own.picker.wanted(), ...lines.filter((text) => !tooLong.includes(text))]);
    own.adding = tooLong.join('\n');
    feedback(note, [
      added && t('nickname.added', { count: added }),
      known && t('nickname.known', { count: known }),
      tooLong.length && t('nickname.tooLong', { count: tooLong.length, limit: store.texts.limits[kind] }),
    ].filter(Boolean).join(' '), tooLong.length ? 'warn' : 'success');
  } catch (error) { showFailure(note, t('nickname.addButton'), errorText(error)); }
}
async function deleteFromList() {
  const kind = field;
  const { picker } = state[kind];
  const ticked = picker.value();
  const agreed = await confirmAction({
    title: t('nickname.delete'),
    text: t('nickname.deleteText', { count: count(ticked.length, 'choice') }),
    action: t('nickname.deleteNow'),
  });
  if (!agreed) return;
  try {
    store.texts.lists[kind] = (await post('/api/profile/texts/list', { field: kind, remove: ticked })).list;
    picker.set([]);
  } catch (error) { showFailure(byId('nicknameFeedback'), t('nickname.delete'), errorText(error)); }
}

const kindBoxes = () => [...byId('nicknameKinds').querySelectorAll('input')];
function chooseKinds() {
  const kinds = kindBoxes().filter((box) => box.checked).map((box) => box.value);
  if (kinds.length) state[field].kinds = kinds; // One of them always stays.
  writeStorage(KINDS_KEY, { bio: state.bio.kinds, status: state.status.kinds });
  refresh();
}

export function initNickname() {
  const saved = readStorage(KINDS_KEY, null) || {};
  for (const name of FIELDS) {
    const root = h('div');
    byId('nicknameLists').append(root);
    state[name].root = root;
    state[name].picker = createPicker(root, { noun: 'choice', label: 'nickname.list', emptyText: 'nickname.listEmpty', onChange: () => refresh() });
    const kinds = KINDS.filter((kind) => Array.isArray(saved[name]) && saved[name].includes(kind));
    if (kinds.length) state[name].kinds = kinds;
  }
  for (const tab of tabs()) {
    tab.addEventListener('click', () => { field = tab.dataset.textField; feedback(byId('nicknameFeedback')); refresh(); });
  }
  byId('nicknamePlace').addEventListener('input', (event) => { place = event.target.value; refresh(); });
  byId('nicknameAdd').addEventListener('input', (event) => { state[field].adding = event.target.value; });
  byId('nicknameKinds').addEventListener('input', chooseKinds);
  byId('nicknameShuffle').addEventListener('click', () => { fillIn({ again: true }); refresh(); });
  const press = (id, action) => byId(id).addEventListener('click', (event) => withBusy(event.currentTarget, action).finally(refresh));
  press('nicknameAddButton', addToList);
  press('nicknameDelete', deleteFromList);
  press('nicknameApply', () => change(field, t(`nickname.apply.${field}`), changes()));
  press('nicknameUndo', putBack);
  press('nicknameRemove', remove);
}

function drawPlace() {
  servers = new Map(guildList().map((guild) => [guild.id, guild]));
  if (place !== IN_ROOM && place !== EVERYWHERE && !servers.has(place)) place = IN_ROOM;
  const useful = [...servers.values()].filter((guild) => guild.id === place || !accounts.length || accounts.some((name) => guild.accounts.has(name)));
  byId('nicknamePlaceField').hidden = field !== 'nickname';
  fillMenu(byId('nicknamePlace'), [
    { value: IN_ROOM, label: t('nickname.place.room') },
    { value: EVERYWHERE, label: t('nickname.place.discord') },
    ...(useful.length ? [{ heading: t('nickname.place.servers') }, ...guildOptions(useful, accounts, '').slice(1)] : []),
  ], place);
}
function sourceText(ticked, ready) {
  if (!accounts.length) return '';
  if (!ready) return t('nickname.same');
  if (!ticked) return t(field === 'nickname' ? 'nickname.auto' : 'nickname.quotes');
  return t(ticked < accounts.length ? 'nickname.repeats' : 'nickname.fromList');
}
export function drawNickname(chosen) {
  accounts = chosen;
  const own = state[field];
  const { limits, lists } = store.texts;
  for (const tab of tabs()) tab.setAttribute('aria-pressed', String(tab.dataset.textField === field));
  drawPlace();
  const inServer = field === 'nickname' && place !== EVERYWHERE;
  setText(byId('nicknameNote'), t(`nickname.note.${inServer ? 'server' : field}`, { limit: limits[field] || '…' }));

  for (const name of FIELDS) state[name].root.hidden = name !== field;
  own.picker.setItems((lists[field] || []).map((text) => ({ id: text, title: text })));
  const ticked = own.picker.value().length;
  const box = byId('nicknameAdd');
  if (box.value !== own.adding) box.value = own.adding;
  box.placeholder = t(`nickname.example.${field}`);
  setDisabled(byId('nicknameDelete'), !ticked);
  byId('nicknameKinds').hidden = field === 'nickname';
  for (const box of kindBoxes()) { box.checked = own.kinds.includes(box.value); box.disabled = ticked > 0; }
  const rotating = accounts.filter((name) => rotationOf(name, field)).length;
  byId('nicknameRotates').hidden = !rotating;
  setText(byId('nicknameRotates'), t('nickname.rotates', { count: count(rotating, 'account') }));

  fillIn();
  const ready = changes().length;
  const source = sourceText(ticked, ready);
  setText(byId('nicknameSource'), source);
  byId('nicknameSource').hidden = !source;
  const rows = byId('nicknameRows');
  renderList(rows, accounts, {
    key: (name) => name,
    signature: (name) => JSON.stringify([field, serverOf(name), titleOf(name), findClient(name)?.avatar, presentText(name), limits[field]]),
    render: accountRow,
    emptyNode: empty(t('nickname.needAccounts'), 'users'),
  });
  for (const input of rows.querySelectorAll('input')) {
    const text = own.texts.get(input.dataset.account) || '';
    if (input.value !== text) input.value = text;
  }
  setText(byId('nicknameShuffle').lastElementChild, t(ticked ? 'nickname.dealAgain' : 'nickname.makeOthers'));
  setDisabled(byId('nicknameShuffle'), !reachable().length);

  const action = t(`nickname.apply.${field}`);
  setText(byId('nicknameApply').lastElementChild, ready ? `${action} (${count(ready, 'account')})` : action);
  setDisabled(byId('nicknameApply'), !ready);
  byId('nicknameUndo').hidden = !own.replaced.size;
  setText(byId('nicknameUndo').lastElementChild, t('nickname.undo', { count: count(own.replaced.size, 'account') }));
  setText(byId('nicknameRemove').lastElementChild, t(`nickname.remove.${field}`));
  setDisabled(byId('nicknameRemove'), !reachable().length);
}
