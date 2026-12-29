// Room rotations and state cycles, as every section sees them.
import { accountStatus, findClient, isOnline, modeOf, roomName, store } from './core.js';
import { t } from './i18n.js';

export const allTasks = () => [
  ...store.rotations.map((task) => ({ ...task, type: 'rotation' })),
  ...store.cycles.map((task) => ({ ...task, type: 'cycle' })),
];
export const findTask = (id) => allTasks().find((task) => task.id === id);

// Where the account really is. After a manual change that is not what the task
// chose last.
function whereNow(task, client) {
  if (!isOnline(client)) return t(`status.${accountStatus(client)}`);
  if (client.voice?.guildId !== task.guildId) return t('task.outside');
  return task.type === 'cycle' ? modeName(client.voice) : client.voice.channelName || roomName(task.guildId, client.voice.channelId);
}
// Reasons that say nothing any more once the account is connected or in a room again.
const WAS_OFFLINE = /not connected|gateway not ready|no active gateway/i;
const WAS_OUTSIDE = /not (?:currently )?in a voice channel/i;
// The next step can be a day away. The reason why the last one failed counts only until
// the account is where the task wants it, or until it was changed or paused by hand.
function stillFailed(task, name, error, client) {
  if (!isOnline(client)) return true;
  if (WAS_OFFLINE.test(error)) return false;
  const { voice } = client;
  if (voice?.guildId !== task.guildId) return true;
  if (WAS_OUTSIDE.test(error)) return false;
  if (task.type === 'rotation') return !task.channels.includes(voice.channelId);
  return modeOf(voice) !== modeOf(task.states[task.accountPendingStateIdx?.[name] ?? task.accountStateIdx?.[name]]);
}
// How one account stands in a task.
export function accountInTask(task, name) {
  const client = findClient(name);
  const last = task.accountStatus?.[name] || (task.lastResults || []).find((result) => result.name === name);
  const error = last?.ok === false ? last.error || t('operation.failed') : '';
  const paused = (task.pausedAccounts || []).includes(name);
  const held = !!task.manualHolds?.[name];
  return {
    paused,
    held,
    nextAt: Number(task.accountNextAt?.[name] || task.nextAt) || 0,
    error: error && !paused && !held && stillFailed(task, name, error, client) ? error : '',
    now: whereNow(task, client),
  };
}
export const modeName = (state) => (state ? t(`mode.${modeOf(state)}`) : '');
export const tasksOf = (name) => allTasks()
  .filter((task) => task.accounts?.includes(name))
  .map((task) => ({ id: task.id, type: task.type, ...accountInTask(task, name) }));
