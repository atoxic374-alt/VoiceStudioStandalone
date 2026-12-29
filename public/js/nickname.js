// The card that changes what the chosen accounts show in a server: nickname, bio and
// status, all at once or one of them. The three work alike and each has a list of its own.
// The rows show what every account gets, and exactly that is sent: the server makes nothing up.
import { findClient, guildList, on, post, profileText, readStorage, refresh, store, titleOf, writeStorage } from './core.js';
import { count, isolate, list, serverText, t } from './i18n.js';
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

const IN_ROOM = 'room'; // for each account the server whose room it is in now
let place = IN_ROOM; // or the id of a server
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
  .map((account) => ({ account, text: (state[kind].texts.get(account) || '').trim(), guildId: whereOf(kind, account) }))
  .filter(({ account, text }) => text && text !== textNow(kind, account));
/** All three together, only for the accounts that are in the chosen server. */
const allChanges = () => FIELDS.map((kind) => [kind, changesOf(kind).filter(({ account }) => serverOf(account))]).filter(([, wanted]) => wanted.length);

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
function describe(result) {
  if (result?.ok) return { tone: 'success', text: result.text ? isolate(result.text) : t('nickname.removed') };
  if (result?.error) return { tone: 'error', text: serverText(result.error) };
  return { tone: 'pending', text: serverText(result?.message) || t('nickname.running') };
}
/** One account: its new text, or with several kinds what has changed and what has not. */
function describeAll(answers) {
  const all = [...answers].map(([kind, result]) => ({ what: t(`nickname.tab.${kind}`), ...describe(result) }));
  if (all.length === 1) return all[0];
  const changed = all.filter(({ tone }) => tone === 'success');
  const failed = all.filter(({ tone }) => tone === 'error');
  const open = all.find(({ tone }) => tone === 'pending');
  return {
    tone: open ? 'pending' : failed.length ? 'error' : 'success',
    text: [
      changed.length && t('nickname.changed', { what: list(changed.map(({ what }) => what)) }),
      ...failed.map(({ what, text }) => `${what}: ${text}`),
      open?.text,
    ].filter(Boolean).join(' — '),
  };
}
const isFinal = (result) => !!(result?.ok || result?.error);
/** Sends one kind after the other. `parts` are [kind, its changes]; returns [kind, the answers that say it is changed]. */
async function send(title, parts) {
  const answers = new Map(); // account → kind → the last answer
  for (const [kind, wanted] of parts) for (const { account } of wanted) answers.set(account, (answers.get(account) || new Map()).set(kind, null));
  await runOperation({
    title,
    accounts: [...answers.keys()],
    describe: ({ name }) => describeAll(answers.get(name)),
    run: async (update) => {
      const show = (result) => {
        const own = answers.get(result.account);
        if (!own?.has(result.field)) return;
        if (isFinal(own.get(result.field)) && !isFinal(result)) return; // It arrived late.
        own.set(result.field, result);
        update({ name: result.account });
      };
      const stop = on('text-progress', show);
      try {
        for (const [kind, wanted] of parts) {
          try {
            (await post('/api/profile/texts/apply', { field: kind, changes: wanted })).results.forEach(show);
          } catch (error) { // The other kinds are sent all the same.
            for (const { account } of wanted) if (!isFinal(answers.get(account).get(kind))) show({ account, field: kind, error: errorText(error) });
          }
        }
      } finally { stop(); }
    },
  });
  loadSnapshot().catch(() => {}); // The names of the accounts are on the whole page.
  return parts.map(([kind, wanted]) => [kind, wanted.map(({ account }) => answers.get(account).get(kind)).filter((result) => result?.ok)]);
}
async function change(title, parts) {
  for (const [kind, done] of await send(title, parts)) {
    // Discord may have tidied a text up; the row then shows what became of it.
    for (const { account, text } of done) if (text) state[kind].texts.set(account, text);
    // Without knowing what was there before, there is nothing to put back.
    const before = done.filter((result) => result.before !== undefined && result.before !== result.text);
    if (before.length) state[kind].replaced = new Map(before.map(({ account, before: text, guildId = '' }) => [account, { account, text, guildId }]));
  }
}
async function putBack() {
  const { replaced } = state[field];
  const [[, done]] = await send(t('nickname.undoing'), [[field, [...replaced.values()]]]);
  for (const { account } of done) replaced.delete(account); // The others can be tried again.
}
async function remove() {
  const kind = field;
  const wanted = reachable(kind).map((account) => ({ account, text: '', guildId: whereOf(kind, account) }));
  const title = t(`nickname.remove.${kind}`);
  const text = t(`nickname.removeText.${kind}`, { count: count(wanted.length, 'account') });
  if (await confirmAction({ title, text, action: t('nickname.removeNow') })) await change(title, [[kind, wanted]]);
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
  byId('nicknameShuffle').addEventListener('click', () => { fillIn(field, { again: true }); refresh(); });
  const press = (id, action) => byId(id).addEventListener('click', (event) => withBusy(event.currentTarget, action).finally(refresh));
  press('nicknameAddButton', addToList);
  press('nicknameDelete', deleteFromList);
  press('nicknameApplyAll', () => change(t('nickname.applyAll'), allChanges()));
  press('nicknameApply', () => change(t(`nickname.apply.${field}`), [[field, changesOf(field)]]));
  press('nicknameUndo', putBack);
  press('nicknameRemove', remove);
}

function drawPlace() {
  servers = new Map(guildList().map((guild) => [guild.id, guild]));
  if (place !== IN_ROOM && !servers.has(place)) place = IN_ROOM;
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
  const together = new Set(allChanges().flatMap(([, wanted]) => wanted.map(({ account }) => account))).size;
  setText(byId('nicknameApplyAll').lastElementChild, label(t('nickname.applyAll'), together));
  setDisabled(byId('nicknameApplyAll'), !together);
  setText(byId('nicknameApply').lastElementChild, label(t(`nickname.apply.${field}`), ready));
  setDisabled(byId('nicknameApply'), !ready);
  byId('nicknameUndo').hidden = !own.replaced.size;
  setText(byId('nicknameUndo').lastElementChild, t('nickname.undo', { count: count(own.replaced.size, 'account') }));
  setText(byId('nicknameRemove').lastElementChild, t(`nickname.remove.${field}`));
  setDisabled(byId('nicknameRemove'), !reachable(field).length);
}
