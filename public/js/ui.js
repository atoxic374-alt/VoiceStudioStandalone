// Small building blocks for the page: elements, lists, dialogs and messages.
import { logActivity } from './activity-log.js';
import { accountTitle, findClient, refresh, titleOf } from './core.js';
import { formatDuration, serverText, t } from './i18n.js';

export const byId = (id) => document.getElementById(id);

// Text always goes in as text, so names from Discord can never become markup.
export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (typeof value === 'boolean' && key in node) node[key] = value;
    else if (key === 'value') node.value = value;
    else if (value !== false) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

export function button(label, { icon: iconName, tone = '', ...props } = {}) {
  return h('button', { type: 'button', class: `button ${tone}`.trim(), ...props }, iconName && icon(iconName), h('span', {}, label));
}

// Only an icon; the label is read aloud and shown on hover.
export const iconButton = (label, iconName, props = {}) => h('button', { type: 'button', class: 'icon-button', 'aria-label': label, title: label, ...props }, icon(iconName));

function image(url, fallback) {
  if (!url) return fallback;
  const node = h('img', { src: url, alt: '', loading: 'lazy' });
  node.addEventListener('error', () => node.replaceWith(fallback), { once: true });
  return node;
}
export function avatar(client, name = '') {
  const letter = [...(accountTitle(client) || name || '?')][0].toUpperCase();
  return h('span', { class: 'avatar', 'aria-hidden': 'true' }, image(client?.avatar, document.createTextNode(letter)));
}
export function guildIcon(guild) {
  const letter = [...(guild?.name || '?')][0].toUpperCase();
  return h('span', { class: 'avatar avatar-square', 'aria-hidden': 'true' }, image(guild?.icon, document.createTextNode(letter)));
}

// A name on a line of its own. If it is too long, its beginning stays visible,
// whatever the language of the name and of the page.
export const nameLine = (text) => h('bdi', { class: 'name', title: text }, text);

export const chip = (text, tone = '') => h('span', { class: `chip ${tone}`.trim() }, text);
export const empty = (text, iconName) => h('div', { class: 'empty' }, iconName && icon(iconName), h('p', {}, text));

// Draws a list and touches only what changed: rows keep their place, the focus,
// open text and the scroll position while live updates arrive.
export function renderList(container, items, { key, signature = JSON.stringify, render, emptyNode = null }) {
  const previous = new Map([...container.children].filter((node) => node.dataset.key !== undefined).map((node) => [node.dataset.key, node]));
  const wanted = items.map((item, index) => {
    const id = String(key(item, index));
    const mark = String(signature(item, index));
    const old = previous.get(id);
    if (old && old.renderMark === mark) return old;
    const fresh = render(item, index);
    fresh.dataset.key = id;
    fresh.renderMark = mark;
    if (old) {
      const focused = old.contains(document.activeElement) ? document.activeElement.dataset.act || document.activeElement.tagName : null;
      old.replaceWith(fresh);
      if (focused) (fresh.querySelector(`[data-act="${focused}"]`) || fresh.querySelector(focused) || fresh).focus?.();
    }
    return fresh;
  });
  if (!wanted.length && emptyNode) wanted.push(emptyNode);
  const keep = new Set(wanted);
  for (const node of [...container.children]) if (!keep.has(node)) node.remove();
  let at = container.firstElementChild;
  for (const node of wanted) {
    if (node === at) at = at.nextElementSibling;
    else container.insertBefore(node, at);
  }
}

// After a language change every row has to be drawn again.
export function forgetDrawn() {
  for (const node of document.querySelectorAll('[data-key], select')) node.renderMark = '';
}

export function setText(node, text) {
  if (node && node.textContent !== String(text)) node.textContent = text;
}

// How something stands now. Whoever draws it also changes it or takes it away.
export function showMessage(node, text = '', tone = '') {
  node.hidden = !text;
  node.className = `feedback ${tone}`.trim();
  setText(node, text);
}
// A message next to the control it belongs to. A result goes away by itself: after
// the time it takes to read, with the next change in its form, or when the section is
// left. In a window it waits for the change, because it says why that is still open.
const results = new Map(); // the message → how many seconds it still stays
export function feedback(node, text = '', tone = '', seconds = Math.min(40, 8 + Math.round(text.length / 15))) {
  showMessage(node, text, tone);
  if (text && tone !== 'pending') results.set(node, node.closest('dialog') ? Infinity : seconds);
  else results.delete(node);
}
export function clearFeedback(around) {
  const gone = [...results.keys()].filter((node) => around.contains(node));
  for (const node of gone) feedback(node);
  if (gone.length) refresh();
}
export function initFeedback() {
  document.addEventListener('input', ({ target }) => clearFeedback(target.closest('form, section, dialog') || target));
  setInterval(() => {
    for (const [node, seconds] of results) {
      if (document.hidden || !node.offsetParent) continue; // Nobody can read it now.
      if (seconds > 1) results.set(node, seconds - 1); else clearFeedback(node);
    }
  }, 1000);
}
export const errorText = (error) => serverText(error?.message || String(error || ''));
/** What went wrong in an action. It goes away here, but it stays in the log. */
export function showFailure(node, title, text) {
  feedback(node, text, 'error');
  logActivity({ title, detail: text, tone: 'error' });
}

export function toast(text, tone = '') {
  const region = byId('toasts');
  const item = h('div', { class: `toast ${tone}`.trim(), role: tone === 'error' ? 'alert' : 'status' },
    icon(tone === 'error' ? 'alert' : tone === 'success' ? 'check' : 'info'),
    h('p', {}, text),
    h('button', { type: 'button', class: 'icon-button', 'aria-label': t('common.close'), onclick: () => item.remove() }, icon('close')));
  region.append(item);
  while (region.children.length > 4) region.firstElementChild.remove();
  // The region has to stay above an open dialog.
  if (region.showPopover) {
    if (region.matches(':popover-open')) region.hidePopover();
    region.showPopover();
  }
  setTimeout(() => item.remove(), tone === 'error' ? 9000 : 4500);
}

// Runs an action once at a time and shows on the button that it is running.
export async function withBusy(node, action) {
  if (node.dataset.busy) return undefined;
  node.dataset.busy = '1';
  node.disabled = true;
  node.setAttribute('aria-busy', 'true');
  try { return await action(); } finally {
    delete node.dataset.busy;
    node.disabled = false;
    node.removeAttribute('aria-busy');
  }
}
// A number field with its unit beside it, as milliseconds.
const UNIT_MS = { minutes: 60_000, hours: 3_600_000 };
export const readInterval = (field, unit) => Math.round(Math.max(1, Number(field.value) || 0) * UNIT_MS[unit.value]);
export function showInterval(field, unit, ms) {
  unit.value = ms % UNIT_MS.hours ? 'minutes' : 'hours';
  field.value = ms / UNIT_MS[unit.value];
}

export function setDisabled(node, disabled) {
  node.disabled = !!disabled || !!node.dataset.busy;
}

export function openDialog(dialog) { if (!dialog.open) dialog.showModal(); }
export function initDialogs() {
  for (const dialog of document.querySelectorAll('dialog')) {
    if (dialog.id === 'loginDialog') continue;
    dialog.addEventListener('click', (event) => { if (event.target === dialog || event.target.closest('[data-close]')) dialog.close(); });
  }
}

export function confirmAction({ title, text, action, danger = true }) {
  const dialog = byId('confirmDialog');
  byId('confirmTitle').textContent = title;
  byId('confirmText').textContent = text;
  const confirm = byId('confirmButton');
  confirm.textContent = action;
  confirm.className = `button ${danger ? 'danger' : 'primary'}`;
  return new Promise((resolve) => {
    let accepted = false;
    confirm.onclick = () => { accepted = true; dialog.close(); };
    dialog.addEventListener('close', () => resolve(accepted), { once: true });
    openDialog(dialog);
  });
}

// "⏱ 3:20" that keeps counting without drawing the list again.
export function countdown(until, doneText = t('common.now')) {
  const node = h('span', { class: 'countdown', dataset: { until: String(Number(until) || 0), done: doneText } });
  tick(node);
  return node;
}
function tick(node) {
  const left = Number(node.dataset.until) - Date.now();
  setText(node, left > 0 ? formatDuration(left) : node.dataset.done);
}
export function startCountdowns() {
  setInterval(() => { if (!document.hidden) document.querySelectorAll('[data-until]').forEach(tick); }, 1000);
}

export function accountHeading(name) {
  const client = findClient(name);
  const title = titleOf(name);
  return [avatar(client, name), h('span', { class: 'row-text' }, h('strong', {}, nameLine(title)), title !== name && h('small', {}, nameLine(name)))];
}

export function fillSelect(select, options, value) {
  const mark = JSON.stringify(options);
  if (select.renderMark !== mark) {
    const build = (item) => (item.options
      ? h('optgroup', { label: item.label }, item.options.map(build))
      : h('option', { value: item.value, disabled: !!item.disabled }, item.label));
    select.replaceChildren(...options.map(build));
    select.renderMark = mark;
  }
  if (select.value !== value) select.value = value;
}
