// What every account has now: nickname, bio and status side by side.
import { accountStatus, accountTitle, findClient, isOnline, refresh, store } from './core.js';
import { alphabetical, t } from './i18n.js';
import { shownInServer } from './nickname.js';
import { rotationOf } from './profile-rotation.js';
import { avatar, byId, chip, countdown, empty, h, icon, iconButton, nameLine, renderList } from './ui.js';

const FIELDS = ['nickname', 'bio', 'status'];
const PAGE = 20;
let shown = PAGE;
let edit = () => {};

function rowData(client, tagsOf) {
  const online = isOnline(client);
  const { server, texts } = shownInServer(client.name);
  return {
    name: client.name, title: accountTitle(client), avatar: client.avatar,
    tags: online ? tagsOf(client) : [{ text: t(`status.${accountStatus(client)}`), tone: 'warn' }],
    cells: FIELDS.map((field) => {
      const rotation = rotationOf(client.name, field);
      return {
        field, text: client.texts?.[field], rotation: rotation && { paused: rotation.paused, nextAt: rotation.nextAt },
        here: texts[field] ? { server, text: texts[field] } : null, // what the server shows instead
      };
    }),
  };
}
// Without a text there is none; a dash says that it is not known.
function cell({ field, text, rotation, here }) {
  return h('div', { class: 'now-cell' },
    h('small', {}, t(`nickname.tab.${field}`),
      rotation && h('span', { class: 'now-next', title: t(`rotation.title.${field}`) }, icon('rotate'), rotation.paused ? t('task.paused') : countdown(rotation.nextAt))),
    text ? h('p', {}, h('bdi', {}, text)) : h('p', { class: 'is-none' }, text === '' ? t('current.none') : '—'),
    here && h('small', {}, t('nickname.nowIn', here)));
}
function currentRow({ name, title, tags, cells }) {
  return h('div', { class: 'row now-row' },
    h('div', { class: 'now-who' },
      h('div', { class: 'row-who' }, avatar(findClient(name), name),
        h('span', { class: 'row-text' }, h('strong', {}, nameLine(title)), title !== name && h('small', {}, nameLine(name)))),
      h('div', { class: 'row-tags' }, tags.map(({ text, tone }) => chip(text, tone)))),
    cells.map(cell),
    iconButton(t('current.edit', { account: title }), 'edit', { dataset: { act: 'edit' }, onclick: () => edit(name) }));
}
const matches = (client, query) => [accountTitle(client), client.name, client.username, ...FIELDS.map((field) => client.texts?.[field]), ...Object.values(shownInServer(client.name).texts)]
  .some((value) => String(value || '').toLocaleLowerCase().includes(query));

/** `onEdit` gets the account whose texts should be changed. */
export function initCurrent(onEdit) {
  edit = onEdit;
  byId('currentSearch').addEventListener('input', () => { shown = PAGE; refresh(); });
  byId('currentMore').addEventListener('click', () => { shown += PAGE; refresh(); });
}
export function drawCurrent(tagsOf) {
  const query = byId('currentSearch').value.trim().toLocaleLowerCase();
  const found = alphabetical(store.clients.filter((client) => matches(client, query)), accountTitle);
  renderList(byId('currentList'), found.slice(0, shown).map((client) => rowData(client, tagsOf)), {
    key: ({ name }) => name,
    render: currentRow,
    emptyNode: empty(t(!store.loaded ? 'common.loading' : store.clients.length ? 'common.noMatch' : 'common.noAccounts'), 'users'),
  });
  byId('currentMore').hidden = found.length <= shown;
}
