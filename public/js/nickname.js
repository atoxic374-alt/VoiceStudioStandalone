// The card that changes what the chosen accounts show in a server: nickname, bio and
// status, all at once or one of them. The three work alike and each has a list of its own.
// The rows show what every account gets, and exactly that is sent: the server makes nothing up.
import { findClient, guildList, on, post, profileText, readStorage, refresh, store, titleOf, writeStorage } from './core.js';
import { count, t } from './i18n.js';
import { drawCooldown, fillMenu, initCooldown } from './menu.js';
import { createPicker } from './picker.js';
import { KINDS, quotesOf, suggestTexts } from './profile-ideas.js';
import { rotationOf } from './profile-rotation.js';
import { drawRun, initRun, startRun } from './profile-run.js';
import { guildOptions } from './sections/voice.js';
import { avatar, byId, confirmAction, empty, errorText, feedback, h, iconButton, nameLine, renderList, setDisabled, setText, showFailure, withBusy } from './ui.js';

const FIELDS = ['nickname', 'bio', 'status'];
const KINDS_KEY = 'profile-kinds';
const PLACE_KEY = 'profile-place';
const state = Object.fromEntries(FIELDS.map((name) => [name, {
  root: null,
  picker: null, // the owner's own list
  adding: '', // what is written in the box and not in the list yet
  texts: new Map(), // account → its new text; an empty one leaves the account as it is
  typed: new Set(), // the accounts whose text was written by hand
  kinds: KINDS, // which quotes a bio or a status is taken from when nothing is ticked
  source: '', // what they were taken from when the texts were dealt out
}]));
let field = FIELDS[0];
let accounts = [];

const IN_ROOM = 'room'; // for each account the server whose room it is in now
let chosenPlace = IN_ROOM; // or the id of a server; this browser remembers it
let place = IN_ROOM; // the same as long as an account is in that server
let servers = new Map(); // id → server

const tabs = () => document.querySelectorAll('[data-text-field]');
/** The chosen server as far as the account is in it, otherwise null. */
function serverOf(name) {
  if (place === IN_ROOM) return findClient(name)?.voice?.guildId || null;
  return servers.get(place)?.accounts.has(name) ? place : null;
}
/** Where a text of the account changes: the id of a server, '' for all of Discord, null for nowhere. */
function whereOf(kind, name) {
  // Discord gives an account only one status, and without Nitro only one bio.
  const everywhere = kind === 'status' || (kind === 'bio' && !findClient(name)?.serverBio);
  return everywhere ? '' : serverOf(name);
}
const reachable = (kind) => accounts.filter((name) => whereOf(kind, name) !== null);
const textNow = (kind, name) => profileText(name, kind, whereOf(kind, name) || '');
const allTextsNow = (kind) => store.clients.flatMap(({ texts, serverTexts }) => [texts, ...Object.values(serverTexts || {})].map((shown) => shown?.[kind] || ''));
const linesOf = (text) => [...new Set(text.split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean))];

// --- The new texts ---------------------------------------------------------
// Every chosen account gets a text. Other ticks in the list deal out anew, but
// what was written by hand stays until new texts are asked for.
function fillIn(kind, { again = false } = {}) {
  const own = state[kind];
  const { texts, typed } = own;
  const ticked = own.picker.value();
  const source = (ticked.length ? ticked : own.kinds).join('\n');
  if (again) typed.clear();
  if (again || source !== own.source) for (const name of [...texts.keys()]) if (!typed.has(name)) texts.delete(name);
  own.source = source;
  const names = reachable(kind);
  const missing = names.filter((name) => !texts.has(name));
  if (!missing.length) return;
  const given = names.filter((name) => texts.has(name)).map((name) => texts.get(name));
  suggestTexts(kind, missing.length, { own: ticked, kinds: own.kinds, given, taken: allTextsNow(kind) }).forEach((text, index) => texts.set(missing[index], text));
}
function another(name) {
  const { picker, kinds, texts, typed } = state[field];
  const present = texts.get(name) || '';
  const ticked = picker.value();
  const others = ticked.filter((text) => text !== present);
  const given = reachable(field).filter((other) => other !== name).map((other) => texts.get(other) || '');
  const [text] = suggestTexts(field, 1, { own: others.length ? others : ticked, kinds, given, taken: [present, ...allTextsNow(field)] });
  texts.set(name, text);
  typed.delete(name);
  refresh();
}
const changesOf = (kind) => reachable(kind)
  .map((account) => ({ account, field: kind, text: (state[kind].texts.get(account) || '').trim(), guildId: whereOf(kind, account) }))
  .filter(({ account, text }) => text && text !== textNow(kind, account));
/** All three together, only for the accounts that are in the chosen server. */
const allChanges = () => FIELDS.flatMap((kind) => changesOf(kind).filter(({ account }) => serverOf(account)));

/** What a rotation starts with: the texts of the rows, and all those that it takes from later. */
export function rotationSource() {
  const { picker, kinds, texts, typed } = state[field];
  const changes = accounts.map((account) => ({ account, text: (texts.get(account) || '').trim(), guildId: whereOf(field, account) || '' }));
  const ticked = picker.value();
  const byHand = changes.filter(({ account, text }) => text && typed.has(account)).map(({ text }) => text);
  return { field, accounts, changes, texts: [...new Set([...byHand, ...(ticked.length ? ticked : quotesOf(kinds))])] };
}

const serverName = (id, name) => servers.get(id)?.name || findClient(name)?.voice?.guildName || id;
/** What an account shows in the chosen server, or if it is not in it, in the one of its room. */
export function shownInServer(name) {
  const { voice, serverTexts } = findClient(name);
  const id = serverOf(name) || voice?.guildId;
  return { server: serverName(id, name), texts: serverTexts?.[id] || {} };
}
function presentText(name) {
  const now = textNow(field, name);
  const where = whereOf(field, name);
  // The menu names a chosen server already, but not every account has a bio of its own there.
  if (where && (place === IN_ROOM || field === 'bio')) {
    const server = serverName(where, name);
    if (now === undefined) return t('nickname.onlyIn', { server });
    return now ? t('nickname.nowIn', { server, text: now }) : t('nickname.nowNoneIn', { server });
  }
  if (now === undefined) return '';
  return now ? t('nickname.now', { text: now }) : t('nickname.nowNone');
}
function accountRow(name) {
  const { texts, typed } = state[field];
  const title = titleOf(name);
  const who = (note) => [
    avatar(findClient(name), name),
    h('span', { class: 'row-text' }, h('strong', {}, nameLine(title)), note && h('small', { title: note }, note)),
  ];
  if (whereOf(field, name) === null) return h('div', { class: 'row text-row' }, who(t(place === IN_ROOM ? 'nickname.noRoom' : 'nickname.notMember')));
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
async function remove() {
  const kind = field;
  const wanted = reachable(kind).map((account) => ({ account, field: kind, text: '', guildId: whereOf(kind, account) }));
  const text = t(`nickname.removeText.${kind}`, { count: count(wanted.length, 'account') });
  if (await confirmAction({ title: t(`nickname.remove.${kind}`), text, action: t('nickname.removeNow') })) await startRun(wanted);
}
// Discord may have tidied a text up; the row then shows what became of it. After the way
// back it keeps the text that was taken away.
function showTidied() {
  for (const { ok, account, field: kind, text, before } of store.texts.results) {
    const { texts } = state[kind];
    if (ok && text && texts.has(account) && texts.get(account).trim() !== before) texts.set(account, text);
  }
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
  chosenPlace = readStorage(PLACE_KEY, IN_ROOM);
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
  byId('nicknamePlace').addEventListener('input', (event) => { chosenPlace = event.target.value; writeStorage(PLACE_KEY, chosenPlace); refresh(); });
  byId('nicknameAdd').addEventListener('input', (event) => { state[field].adding = event.target.value; });
  byId('nicknameKinds').addEventListener('input', chooseKinds);
  byId('nicknameShuffle').addEventListener('click', () => { fillIn(field, { again: true }); refresh(); });
  const press = (id, action) => byId(id).addEventListener('click', (event) => withBusy(event.currentTarget, action).finally(refresh));
  press('nicknameAddButton', addToList);
  press('nicknameDelete', deleteFromList);
  press('nicknameApplyAll', () => startRun(allChanges()));
  press('nicknameApply', () => startRun(changesOf(field)));
  press('nicknameRemove', remove);
  initCooldown(byId('nicknameCooldown'));
  initRun();
  on('texts-finished', showTidied);
}

function drawPlace() {
  servers = new Map(guildList().map((guild) => [guild.id, guild]));
  place = servers.has(chosenPlace) ? chosenPlace : IN_ROOM;
  const useful = [...servers.values()].filter((guild) => guild.id === place || !accounts.length || accounts.some((name) => guild.accounts.has(name)));
  fillMenu(byId('nicknamePlace'), [
    { value: IN_ROOM, label: t('nickname.place.room') },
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
  drawCooldown(byId('nicknameCooldown'));
  setText(byId('nicknameNote'), t(`nickname.note.${field}`, { limit: limits[field] || '…' }));

  // The other two are kept up to date as well, for the button that changes all three.
  for (const kind of FIELDS) {
    const { root, picker } = state[kind];
    root.hidden = kind !== field;
    picker.setItems((lists[kind] || []).map((text) => ({ id: text, title: text })));
    fillIn(kind);
  }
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

  const ready = changesOf(field).length;
  const source = sourceText(ticked, ready);
  setText(byId('nicknameSource'), source);
  byId('nicknameSource').hidden = !source;
  const rows = byId('nicknameRows');
  renderList(rows, accounts, {
    key: (name) => name,
    signature: (name) => JSON.stringify([field, whereOf(field, name), titleOf(name), findClient(name)?.avatar, presentText(name), limits[field]]),
    render: accountRow,
    emptyNode: empty(t('nickname.needAccounts'), 'users'),
  });
  for (const input of rows.querySelectorAll('input')) {
    const text = own.texts.get(input.dataset.account) || '';
    if (input.value !== text) input.value = text;
  }
  setText(byId('nicknameShuffle').lastElementChild, t(ticked ? 'nickname.dealAgain' : 'nickname.makeOthers'));
  setDisabled(byId('nicknameShuffle'), !reachable(field).length);

  const label = (action, number) => (number ? `${action} (${count(number, 'account')})` : action);
  const together = new Set(allChanges().map(({ account }) => account)).size;
  const running = !!store.texts.run?.active; // One change at a time.
  setText(byId('nicknameApplyAll').lastElementChild, label(t('nickname.applyAll'), together));
  setDisabled(byId('nicknameApplyAll'), running || !together);
  setText(byId('nicknameApply').lastElementChild, label(t(`nickname.apply.${field}`), ready));
  setDisabled(byId('nicknameApply'), running || !ready);
  setText(byId('nicknameRemove').lastElementChild, t(`nickname.remove.${field}`));
  setDisabled(byId('nicknameRemove'), running || !reachable(field).length);
  drawRun();
}
