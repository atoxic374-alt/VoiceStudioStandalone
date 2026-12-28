// Processor, memory and storage of the server, while this page is open.
import { api } from '../core.js';
import { count, formatBytes, formatTime, ltr, t } from '../i18n.js';
import { byId, errorText, setText } from '../ui.js';

const EVERY_MS = 2000;
let timer = null;
let latest = null;
let failure = '';

const percent = (value) => (Number.isFinite(Number(value)) ? ltr(`${Number(value).toFixed(1)}%`) : '—');
function meter(name, value, text, detail) {
  byId(`${name}Bar`).value = Math.max(0, Math.min(100, Number(value) || 0));
  setText(byId(`${name}Value`), text);
  setText(byId(`${name}Detail`), detail);
}
async function measure() {
  try { latest = await api('/api/resources'); failure = ''; } catch (error) { failure = errorText(error); }
  resources.render();
}

export const resources = {
  init() {},
  show() {
    measure();
    timer = setInterval(() => { if (!document.hidden) measure(); }, EVERY_MS);
  },
  hide() { clearInterval(timer); },
  render() {
    const note = byId('resourcesUpdated');
    note.classList.toggle('text-error', !!failure);
    if (!latest) { setText(note, failure || t('common.loading')); return; }
    const { cpu = {}, memory = {}, storage = {} } = latest;
    const disk = storage.filesystem;
    const share = (part, whole) => (whole ? part / whole * 100 : 0);
    const ram = share(memory.rssBytes, memory.limitBytes);
    meter('cpu', cpu.processPercent, percent(cpu.processPercent), t('resources.cpuDetail', { cores: cpu.cores || '—' }));
    meter('ram', ram, formatBytes(memory.rssBytes), t('resources.ramDetail', { percent: percent(ram), limit: formatBytes(memory.limitBytes) }));
    meter('disk', share(storage.dataDirectoryBytes, disk?.totalBytes), formatBytes(storage.dataDirectoryBytes),
      disk ? t('resources.diskDetail', { used: formatBytes(disk.usedBytes), total: formatBytes(disk.totalBytes) }) : t('resources.noDisk'));
    setText(note, failure || t('resources.updated', { time: formatTime(latest.sampledAt) }));
    setText(byId('resourcesEvery'), t('resources.every', { interval: count(EVERY_MS / 1000, 'second') }));
  },
};
