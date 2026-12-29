// A searchable list of choices with native check boxes or radio buttons.
// The choice is kept here and not in the page, so live updates never change it.
import { accountStatus, accountTitle, findClient } from './core.js';
import { alphabetical, count, isolate, t } from './i18n.js';
import { avatar, button, chip, empty, h, icon, nameLine, renderList } from './ui.js';

let pickers = 0;
const SEARCH_FROM = 7;

export function createPicker(root, { multiple = true, noun = 'account', label, emptyText, searchText = 'common.search', onChange = () => {} }) {
  const group = `picker-${pickers += 1}`;
  const selected = new Set();
  let items = [];

  // Enter belongs to the search and must not send the form around the picker.
  const search = h('input', { type: 'search', class: 'input', autocomplete: 'off', oninput: () => draw(), onkeydown: (event) => { if (event.key === 'Enter') event.preventDefault(); } });
  const searchBox = h('label', { class: 'search' }, icon('search'), search);
  const total = h('span', { class: 'picker-total', 'aria-live': 'polite' });
  const all = button('', { tone: 'ghost small', onclick: () => { visible().filter((item) => !item.disabled).forEach((item) => selected.add(item.id)); changed(); } });
  const none = button('', { tone: 'ghost small', onclick: () => { selected.clear(); changed(); } });
  const list = h('div', { class: 'picker-list', role: multiple ? 'group' : 'radiogroup' });
  root.classList.add('picker');
  root.replaceChildren(h('div', { class: 'picker-bar' }, searchBox, multiple && h('div', { class: 'picker-tools' }, total, all, none)), list);

  const available = (item) => item && !item.disabled;
  const value = () => items.filter((item) => available(item) && selected.has(item.id)).map((item) => item.id);
  const visible = () => {
    const query = search.value.trim().toLocaleLowerCase();
    if (!query) return items;
    return items.filter((item) => `${item.title} ${item.subtitle || ''} ${item.id}`.toLocaleLowerCase().includes(query));
  };
  function changed() { draw(); onChange(value()); }

  function option(item) {
    const input = h('input', {
      type: multiple ? 'checkbox' : 'radio', name: group, value: item.id, disabled: !!item.disabled,
      // 'input' and not 'change': the choice has to be stored before a form
      // around the picker reacts to the same click.
      oninput: () => {
        if (!multiple) selected.clear();
        if (input.checked) selected.add(item.id); else selected.delete(item.id);
        changed();
      },
    });
    const note = item.disabled ? item.reason : item.subtitle;
    return h('label', { class: `option${item.disabled ? ' is-disabled' : ''}` },
      input,
      item.account ? avatar(findClient(item.account), item.account) : item.icon && icon(item.icon),
      h('span', { class: 'row-text' }, h('strong', {}, nameLine(item.title)), note && h('small', {}, note)),
      (item.tags || []).map((tag) => chip(tag.text, tag.tone)));
  }

  function draw() {
    list.setAttribute('aria-label', t(label));
    search.placeholder = t(searchText);
    searchBox.hidden = items.length < SEARCH_FROM && !search.value;
    const shown = visible();
    renderList(list, shown, {
      key: (item) => item.id,
      render: option,
      emptyNode: empty(items.length ? t('common.noMatch') : t(typeof emptyText === 'function' ? emptyText() : emptyText)),
    });
    for (const input of list.querySelectorAll('input')) input.checked = !input.disabled && selected.has(input.value);
    if (!multiple) return;
    const chosen = value().length;
    total.textContent = chosen ? t('picker.selected', { count: count(chosen, noun) }) : '';
    all.lastElementChild.textContent = t('common.selectAll');
    none.lastElementChild.textContent = t('common.clear');
    all.disabled = !shown.some((item) => available(item) && !selected.has(item.id));
    none.disabled = !selected.size;
  }

  return {
    value,
    draw,
    setItems(next) { items = next; draw(); },
    set(ids) { selected.clear(); for (const id of ids) selected.add(id); draw(); },
    // What was chosen, even if it cannot be used at the moment.
    wanted: () => [...selected],
  };
}

// The accounts of the studio as choices. `check` returns why one cannot be used.
export function accountItems(clients, { check = () => '', subtitle = null, tags = () => [] } = {}) {
  return alphabetical(clients, accountTitle).map((client) => {
    const reason = client.id ? check(client) : t(`status.${accountStatus(client)}`);
    const title = accountTitle(client);
    return {
      id: client.name,
      account: client.name,
      avatarUrl: client.avatar,
      title,
      subtitle: subtitle ? subtitle(client) : title === client.name ? '' : isolate(client.name),
      tags: tags(client),
      disabled: !!reason,
      reason,
    };
  });
}
