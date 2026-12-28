// What was done and what happened, kept in this browser (newest first).
import { emit, readStorage, writeStorage } from './core.js';

const STORAGE_KEY = 'voice-activity';
const MAX_ENTRIES = 500;

export function readActivity() {
  const entries = readStorage(STORAGE_KEY, []);
  return Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry === 'object') : [];
}
/** `at`: when it happened, if that was earlier. */
export function logActivity({ title, detail = '', tone = '', account = '', at = Date.now() }) {
  const entries = readActivity();
  const last = entries.find((entry) => (entry.account || '') === account);
  const repeated = last && last.title === title && last.detail === detail && at - new Date(last.time).getTime() < 60_000;
  if (repeated) return;
  entries.unshift({ title, detail, tone, account, time: new Date(at).toISOString() });
  entries.sort((a, b) => (a.time < b.time) - (a.time > b.time));
  writeStorage(STORAGE_KEY, entries.slice(0, MAX_ENTRIES));
  emit('activity');
}
export function clearActivity() {
  writeStorage(STORAGE_KEY, []);
  emit('activity');
}
