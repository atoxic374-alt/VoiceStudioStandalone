// The menus of the page. A menu is a button with the class `menu`: it shows what is
// chosen, keeps it in `value` and sends 'input' after a choice. Its list belongs to
// the page, so it looks the same in every browser and on every phone.
import { on, readStorage, titleOf, writeStorage } from './core.js';
import { alphabetical, plainName, t } from './i18n.js';
import { byId, h, icon, nameLine, renderList } from './ui.js';

const GAP = 6; // between a menu and its list
const EDGE = 10; // between the list and the edge of the window
const MOST = 0.6; // of the height of the window
const TYPING_MS = 800; // letters that follow each other faster belong together
const choices = new WeakMap(); // menu → what it offers
let list = null; // one list for all menus, because only one is open at a time
let opened = null; // the menu it belongs to now

/**
 * `options` are `{ value, label }`, or `{ heading }` above the ones that follow. The
 * one that says that nothing is chosen yet has `placeholder` as well.
 */
export function fillMenu(menu, options, value) {
  const chosen = options.find((option) => option.value === value) || options[0];
  choices.set(menu, options);
  menu.value = chosen.value;
  if (menu.textContent !== chosen.label) menu.replaceChildren(nameLine(chosen.label));
}

/** The filter of a list: `everything`, or one of the choices in the order of the alphabet. */
export function fillFilter(menu, everything, options) {
  fillMenu(menu, [{ value: '', label: everything }, ...alphabetical(options, ({ label }) => label)], menu.value);
}
/** The filter of a log by the accounts that are in it. */
export function fillAccounts(menu, entries) {
  const names = [...new Set(entries.map(({ account }) => account).filter(Boolean))];
  fillFilter(menu, t('common.allAccounts'), names.map((name) => ({ value: name, label: titleOf(name) })));
}

// The pause between one account and the next, one setting for all queues. This browser
// remembers it, and a queue that has started keeps the one it got.
const COOLDOWN_KEY = 'account-cooldown';
const COOLDOWN_S = { usual: 10, least: 2, most: 600 };
export const cooldownSeconds = () => Math.min(COOLDOWN_S.most, Math.max(COOLDOWN_S.least, Math.round(Number(readStorage(COOLDOWN_KEY, 0))) || COOLDOWN_S.usual));
export function initCooldown(field) {
  field.addEventListener('input', () => writeStorage(COOLDOWN_KEY, Number(field.value) || 0));
}
export function drawCooldown(field) {
  if (document.activeElement !== field) field.value = cooldownSeconds();
}

// A number field with its unit beside it, as milliseconds.
const UNIT_MS = { minutes: 60_000, hours: 3_600_000 };
export const fillUnits = (unit, value = unit.value || 'minutes') => fillMenu(unit, [
  { value: 'minutes', label: t('common.minutes') },
  { value: 'hours', label: t('common.hours') },
], value);
export const readInterval = (field, unit) => Math.round(Math.max(1, Number(field.value) || 0) * UNIT_MS[unit.value]);
export function showInterval(field, unit, ms) {
  fillUnits(unit, ms % UNIT_MS.hours ? 'minutes' : 'hours');
  field.value = ms / UNIT_MS[unit.value];
}

// --- The list --------------------------------------------------------------
const rows = () => [...list.querySelectorAll('[role="option"]')];
const chosenRow = () => list.querySelector('[aria-selected="true"]');

function drawList() {
  const isChosen = ({ value }) => value === opened.value;
  renderList(list, choices.get(opened), {
    key: ({ value, heading }) => heading ?? value,
    signature: (option) => JSON.stringify([option, isChosen(option)]),
    render: (option) => (option.heading
      ? h('p', { class: 'menu-heading', role: 'presentation' }, option.heading)
      : h('button', { type: 'button', class: `menu-option${option.placeholder ? ' is-placeholder' : ''}`, role: 'option', tabindex: '-1', value: option.value, 'aria-selected': String(isChosen(option)) },
        nameLine(option.label), isChosen(option) && !option.placeholder && icon('check'))),
  });
}
// Below the menu, or above it where there is more room.
function place() {
  const field = opened.getBoundingClientRect();
  const { clientWidth, clientHeight } = document.documentElement;
  if (field.bottom < 0 || field.top > clientHeight) { list.hidePopover(); return; }
  list.style.setProperty('--field', `${field.width}px`);
  const most = clientHeight * MOST;
  const below = clientHeight - field.bottom - GAP - EDGE;
  const above = field.top - GAP - EDGE;
  const upwards = above > below && below < Math.min(most, list.scrollHeight);
  list.style.maxHeight = `${Math.min(most, upwards ? above : below)}px`;
  const { offsetWidth, offsetHeight } = list;
  const left = document.documentElement.dir === 'rtl' ? field.right - offsetWidth : field.left;
  list.style.left = `${Math.max(EDGE, Math.min(left, clientWidth - EDGE - offsetWidth))}px`;
  list.style.top = `${upwards ? field.top - GAP - offsetHeight : field.bottom + GAP}px`;
}
function open(menu) {
  opened = menu;
  menu.setAttribute('aria-expanded', 'true');
  list.setAttribute('aria-label', menu.getAttribute('aria-label') || menu.labels[0].firstElementChild.textContent);
  // While a window is open, nothing outside of it can be pressed.
  (menu.closest('dialog') || document.body).append(list);
  drawList();
  menu.focus(); // It gets the focus back when the list closes.
  list.showPopover();
  place();
  const chosen = chosenRow();
  chosen.focus({ preventScroll: true });
  list.scrollTop = chosen.offsetTop - (list.clientHeight - chosen.offsetHeight) / 2;
}
function choose(value) {
  const menu = opened;
  list.hidePopover();
  if (value === menu.value) return;
  fillMenu(menu, choices.get(menu), value);
  menu.dispatchEvent(new Event('input', { bubbles: true }));
}

// --- Keys ------------------------------------------------------------------
let typed = '';
let typedAt = 0;
const isTyping = () => Date.now() - typedAt < TYPING_MS;
function jumpTo(letter) {
  typed = isTyping() ? typed + letter : letter;
  typedAt = Date.now();
  rows().find((row) => plainName(row.textContent).toLocaleLowerCase().startsWith(typed.toLocaleLowerCase()))?.focus();
}
function onListKey(event) {
  const all = rows();
  const at = all.indexOf(document.activeElement);
  const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key];
  if (event.key === 'Tab') { list.hidePopover(); return; } // The focus goes on from the menu.
  if (next !== undefined) all[Math.max(0, Math.min(next, all.length - 1))].focus();
  // A space belongs to the name that is being typed. Otherwise it chooses, like Enter.
  else if (event.key.length === 1 && (event.key !== ' ' || isTyping()) && !event.ctrlKey && !event.metaKey && !event.altKey) jumpTo(event.key);
  else return;
  event.preventDefault();
}

export function initMenus() {
  list = byId('menuList');
  for (const menu of document.querySelectorAll('.menu')) {
    menu.setAttribute('role', 'combobox');
    menu.setAttribute('aria-expanded', 'false');
    menu.setAttribute('aria-controls', list.id);
    menu.addEventListener('click', () => {
      const wasOpen = opened === menu;
      if (opened) list.hidePopover();
      if (!wasOpen) open(menu);
    });
    menu.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      open(menu);
    });
  }
  list.addEventListener('click', ({ target }) => {
    const row = target.closest('[role="option"]');
    if (row) choose(row.value);
  });
  list.addEventListener('keydown', onListKey);
  // The browser closes it as well: with Escape, the back button or a press outside.
  list.addEventListener('beforetoggle', ({ newState }) => {
    if (newState === 'open') return;
    opened.setAttribute('aria-expanded', 'false');
    opened = null;
  });
  // A press outside only closes the list. What lies there is not pressed with it.
  let outside = false;
  document.addEventListener('pointerdown', ({ target }) => { outside = !!opened && !list.contains(target); }, true);
  document.addEventListener('click', (event) => {
    if (!outside || !event.detail) return; // A click from the keyboard has no press before it.
    outside = false;
    event.preventDefault();
    event.stopPropagation();
    if (opened) list.hidePopover();
  }, true);
  // The list stays at its menu and shows what live updates have changed.
  const follow = ({ target }) => { if (opened && target !== list) place(); };
  window.addEventListener('scroll', follow, { capture: true, passive: true });
  window.addEventListener('resize', follow);
  on('render', () => {
    if (!opened) return;
    if (!opened.offsetParent) { list.hidePopover(); return; } // Its section or window is gone.
    drawList();
    place();
    if (opened && !list.contains(document.activeElement)) chosenRow().focus({ preventScroll: true });
  });
}
