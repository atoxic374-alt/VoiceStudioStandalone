// The commands that are written in Discord: which exist, and what became of the
// last ones. Nothing about it is sent to Discord, so the result is seen only here.
import { logActivity } from '../activity-log.js';
import { drawTrial, initTrial } from '../command-trial.js';
import { findClient, on, onlineClients, roomName, store, titleOf } from '../core.js';
import { count, formatDateTime, isolate, serverText, t } from '../i18n.js';
import { canGather, openTimedRoom } from '../timed-room.js';
import { avatar, byId, chip, empty, h, icon, renderList, setDisabled } from '../ui.js';

const TONES = { running: 'gold', done: 'success', partly: 'warn', failed: 'error', ignored: '' };
function outcomeOf({ running, ok, ignored, skipped }) {
  if (running) return 'running';
  if (ignored) return 'ignored';
  if (!ok) return 'failed';
  return skipped.length ? 'partly' : 'done';
}
const outcomeText = (record) => t(`commands.${outcomeOf(record)}`, { count: count(record.skipped.length, 'account') });
// Rooms are written as numbers or mentions; here they have their names.
const withRoomNames = (command) => command.replace(/<#(\d+)>|\b\d{15,21}\b/g, (text, mentioned) => isolate(roomName('', mentioned || text)));

function commandRow(record) {
  return h('div', { class: 'row' },
    record.account ? avatar(findClient(record.account), record.account) : icon('terminal'),
    h('span', { class: 'row-text' },
      h('code', { dir: 'ltr', title: record.command }, withRoomNames(record.command)),
      h('small', {}, h('bdi', {}, record.account ? titleOf(record.account) : t('commands.byOwner')), ' · ', formatDateTime(record.at))),
    chip(outcomeText(record), TONES[outcomeOf(record)]),
    record.error && h('p', { class: `row-${record.ignored ? 'info' : 'problem'}` }, serverText(record.error)),
    record.skipped.length > 0 && h('ul', { class: 'row-info' }, record.skipped.map(({ name, error }) => h('li', {}, h('bdi', {}, titleOf(name)), ': ', serverText(error)))));
}

export const commands = {
  init() {
    byId('commandTimed').addEventListener('click', () => openTimedRoom());
    initTrial();
    on('command', (record) => logActivity({
      title: t('commands.logged', { command: withRoomNames(record.command) }),
      detail: record.error ? serverText(record.error) : outcomeText(record),
      tone: record.ignored ? 'warn' : TONES[outcomeOf(record)],
      account: record.account || '',
    }));
  },
  render() {
    const { settings, recent } = store.commands;
    const { channelId, channelName, prefix, prefixRequired, owners } = settings || {};
    byId('commandLimits').replaceChildren(...[
      channelName && t('commands.onlyIn', { channel: `#${channelName}` }),
      prefixRequired && t('commands.startsWith', { prefix }),
    ].filter(Boolean).map((text) => chip(text)));
    // Nobody hears a command in a room that no account can see.
    byId('commandChannelProblem').hidden = !channelId || !!channelName || !onlineClients().length;
    byId('commandsForAllOff').hidden = !settings || owners > 0;
    setDisabled(byId('commandTimed'), !canGather());
    drawTrial();
    renderList(byId('commandList'), recent, {
      key: (record) => record.id,
      signature: (record) => JSON.stringify([record, withRoomNames(record.command), record.account && titleOf(record.account), record.skipped.map(({ name }) => titleOf(name))]),
      render: commandRow,
      emptyNode: empty(t('commands.none'), 'terminal'),
    });
  },
};
