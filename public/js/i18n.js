// Arabic (default) and English. The texts themselves are in messages.js.
import { COUNTS, MESSAGES, SERVER_MESSAGES } from './messages.js';

const STORAGE_KEY = 'voice-language';
let language = 'ar';
try { if (localStorage.getItem(STORAGE_KEY) === 'en') language = 'en'; } catch {}

export const getLanguage = () => language;
export function setLanguage(value) {
  language = value === 'en' ? 'en' : 'ar';
  try { localStorage.setItem(STORAGE_KEY, language); } catch {}
}

// Names and numbers are isolated so that Latin and Arabic text in one line keep
// their own order ("11.6 KB" must not turn into "KB 11.6").
export const isolate = (value) => `\u2068${value}\u2069`;
export const ltr = (value) => `\u2066${value}\u2069`;

export function t(key, values = {}) {
  const pair = MESSAGES[key];
  if (!pair) { console.warn(`[i18n] missing text: ${key}`); return key; }
  return pair[language === 'en' ? 1 : 0].replace(/\{(\w+)\}/g, (match, name) => (name in values ? isolate(values[name]) : match));
}

// "حسابان", "3 حسابات", "11 حسابًا" / "2 accounts"
export function count(number, noun) {
  const forms = COUNTS[noun][language];
  const rule = new Intl.PluralRules(language).select(number);
  return (forms[rule] || forms.other).replace('{n}', ltr(number));
}

export const list = (items) => items.join(language === 'en' ? ', ' : '، ');

// --- Names in order --------------------------------------------------------
// "Room 2" comes before "Room 10", and أ, إ and ا are one letter.
const collator = new Intl.Collator('ar', { numeric: true });
/** A name from its first letter on: without the emoji and lines before it, and without stretched letters. */
export const plainName = (name) => name.replaceAll('ـ', '').replace(/^[^\p{L}\p{N}]+/u, '');
// Numbers, names in the language of the page, other names, and names without any letter.
function groupOf(plain) {
  if (!plain) return 3;
  if (/^\p{N}/u.test(plain)) return 0;
  return /^\p{Script=Arabic}/u.test(plain) === (language === 'ar') ? 1 : 2;
}
/** The items in the order of the alphabet, by the name that `nameOf` gives. */
export function alphabetical(items, nameOf = ({ name }) => name) {
  const named = Array.from(items, (item) => {
    const name = nameOf(item) || '';
    const plain = plainName(name);
    return { item, name, plain, group: groupOf(plain) };
  });
  named.sort((a, b) => a.group - b.group || collator.compare(a.plain, b.plain) || collator.compare(a.name, b.name));
  return named.map(({ item }) => item);
}

export function serverText(message) {
  const text = String(message || '').trim();
  for (const [pattern, translation] of SERVER_MESSAGES[language]) {
    const match = text.match(pattern);
    if (match) return translation.replace(/\$(\d)/g, (_, index) => isolate(serverText(match[index])));
  }
  // The reasons of several accounts: "sara: … | omar: …"
  if (text.includes(' | ')) return text.split(' | ').map(serverText).join(' | ');
  const [, name, reason] = text.match(/^([^:]+): (.+)$/) || [];
  return reason ? `${isolate(name)}: ${serverText(reason)}` : text;
}

export function applyTranslations(root = document) {
  for (const node of root.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  for (const node of root.querySelectorAll('[data-i18n-placeholder]')) node.placeholder = t(node.dataset.i18nPlaceholder);
  for (const node of root.querySelectorAll('[data-i18n-label]')) {
    node.setAttribute('aria-label', t(node.dataset.i18nLabel));
    if (node.matches('button')) node.title = t(node.dataset.i18nLabel);
  }
}

// --- Numbers and times -----------------------------------------------------
const locale = () => (language === 'en' ? 'en-GB' : 'ar-SA-u-ca-gregory-nu-latn');
const validDate = (value) => {
  const date = new Date(value);
  return value && !Number.isNaN(date.getTime()) ? date : null;
};
export function formatDateTime(value) {
  return validDate(value)?.toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' }) || '—';
}
export function formatTime(value) {
  return validDate(value)?.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' }) || '—';
}
export function formatDuration(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000) || 0);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const two = (value) => String(value).padStart(2, '0');
  if (days) return `${count(days, 'day')} ${ltr(`${hours}:${two(minutes)}`)}`;
  return ltr(hours ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`);
}
export function formatInterval(ms) {
  const seconds = Math.round((Number(ms) || 0) / 1000);
  if (seconds && seconds % 86400 === 0) return count(seconds / 86400, 'day');
  if (seconds && seconds % 3600 === 0) return count(seconds / 3600, 'hour');
  if (seconds && seconds % 60 === 0) return count(seconds / 60, 'minute');
  return count(Math.round((Number(ms) || 0) / 100) / 10, 'second');
}
export function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, Number(bytes) || 0);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return ltr(`${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`);
}
