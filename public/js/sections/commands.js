// The commands that are written in Discord: which exist, and what became of the
// last ones. Discord itself only shows a reaction, not the reason.
import { logActivity } from '../activity-log.js';
import { findClient, on, onlineClients, store, titleOf } from '../core.js';
import { count, formatDateTime, serverText, t } from '../i18n.js';
import { canGather, openTimedRoom } from '../timed-room.js';
import { avatar, byId, chip, empty, h, icon, renderList, setDisabled, setText } from '../ui.js';

const TONES = { done: 'success', partly: 'warn', failed: 'error', ignored: '' };
function outcomeOf({ ok, ignored, skipped }) {
  if (ignored) return 'ignored';
  if (!ok) return 'failed';
  return skipped.length ? 'partly' : 'done';
}
const outcomeText = (record) => t(`commands.${outcomeOf(record)}`, { count: count(record.skipped.length, 'account') });

function commandRow(record) {
  return h('div', { class: 'row' },
    record.account ? avatar(findClient(record.account), record.account) : icon('terminal'),
    h('span', { class: 'row-text' },
      h('code', { dir: 'ltr', title: record.command }, record.command),
      h('small', {}, h('bdi', {}, record.account ? titleOf(record.account) : t('commands.byOwner')), ' · ', formatDateTime(record.at))),
    chip(outcomeText(record), TONES[outcomeOf(record)]),
    record.error && h('p', { class: `row-${record.ignored ? 'info' : 'problem'}` }, serverText(record.error)),
    record.skipped.length > 0 && h('ul', { class: 'row-info' }, record.skipped.map(({ name, error }) => h('li', {}, h('bdi', {}, titleOf(name)), ': ', serverText(error)))));
}

export const commands = {
  init() {
    byId('commandTimed').addEventListener('click', () => openTimedRoom());
    on('command', (record) => logActivity({
      title: t('commands.logged', { command: record.command }),
      detail: record.error ? serverText(record.error) : outcomeText(record),
      tone: record.ignored ? 'warn' : TONES[outcomeOf(record)],
      account: record.account || '',
    }));
  },
  render() {
    const { settings, recent } = store.commands;
    // Nobody hears a command in a channel that no account can see.
    const unseen = !!settings?.channelId && !settings.channelName && onlineClients().length > 0;
    const rules = settings ? [
      !unseen && t(settings.channelId ? 'commands.inChannel' : 'commands.anywhere', { channel: `#${settings.channelName || settings.channelId}` }),
      settings.prefix && t(settings.prefixRequired ? 'commands.prefixRequired' : 'commands.prefix', { prefix: settings.prefix }),
    ] : [];
    setText(byId('commandRules'), rules.filter(Boolean).join(' '));
    byId('commandChannelProblem').hidden = !unseen;
    setText(byId('commandChannelProblem'), unseen ? t('commands.unseenChannel', { channel: settings.channelId }) : '');
    byId('commandOwnerProblem').hidden = !settings || settings.owners > 0;
    setDisabled(byId('commandTimed'), !canGather());
    renderList(byId('commandList'), recent, {
      key: (record) => record.id,
      signature: (record) => JSON.stringify([record, record.account && titleOf(record.account), record.skipped.map(({ name }) => titleOf(name))]),
      render: commandRow,
      emptyNode: empty(t('commands.none'), 'terminal'),
    });
  },
};
