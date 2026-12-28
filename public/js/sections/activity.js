// What was done from this browser, and what happened by itself.
import { clearActivity, readActivity } from '../activity-log.js';
import { findClient, on, refresh, titleOf } from '../core.js';
import { formatDateTime, serverText, t } from '../i18n.js';
import { avatar, byId, chip, confirmAction, empty, fillSelect, h, icon, renderList } from '../ui.js';

const PAGE = 40;
const TONES = ['success', 'warn', 'error'];
let shown = PAGE;

function logRow(entry) {
  return h('div', { class: 'row log-row' },
    entry.account ? avatar(findClient(entry.account), entry.account) : icon('info'),
    h('div', { class: 'row-text' },
      h('strong', {}, entry.title, entry.account && [' — ', h('bdi', {}, titleOf(entry.account))]),
      h('small', {}, serverText(entry.detail))),
    chip(formatDateTime(entry.time), TONES.includes(entry.tone) ? entry.tone : 'faint'));
}

export const activity = {
  init() {
    for (const id of ['activitySearch', 'activityAccount', 'activityTone']) byId(id).addEventListener('input', () => { shown = PAGE; this.render(); });
    byId('activityMore').addEventListener('click', () => { shown += PAGE; this.render(); });
    byId('activityClear').addEventListener('click', async () => {
      if (await confirmAction({ title: t('activity.clear'), text: t('activity.clearText'), action: t('activity.clear') })) clearActivity();
    });
    on('activity', refresh);
  },
  render() {
    const entries = readActivity();
    const names = [...new Set(entries.map((entry) => entry.account).filter(Boolean))].sort();
    fillSelect(byId('activityAccount'), [{ value: '', label: t('common.allAccounts') }, ...names.map((name) => ({ value: name, label: titleOf(name) }))], byId('activityAccount').value);
    fillSelect(byId('activityTone'), ['', ...TONES].map((tone) => ({ value: tone, label: t(`activity.tone.${tone || 'all'}`) })), byId('activityTone').value);
    const query = byId('activitySearch').value.trim().toLocaleLowerCase();
    const account = byId('activityAccount').value;
    const tone = byId('activityTone').value;
    const rows = entries
      .map((entry, index) => ({ ...entry, id: `${entry.time}-${entries.length - index}` }))
      .filter((entry) => (!account || entry.account === account) && (!tone || entry.tone === tone)
        && (!query || `${entry.title} ${entry.detail} ${titleOf(entry.account || '')}`.toLocaleLowerCase().includes(query)));
    renderList(byId('activityList'), rows.slice(0, shown), { key: (row) => row.id, render: logRow, emptyNode: empty(t(entries.length ? 'common.noMatch' : 'activity.none'), 'list') });
    byId('activityMore').hidden = rows.length <= shown;
    byId('activityClear').hidden = !entries.length;
  },
};
