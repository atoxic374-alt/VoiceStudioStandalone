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
// How one account stands in a task.
export function accountInTask(task, name) {
  const last = task.accountStatus?.[name] || (task.lastResults || []).find((result) => result.name === name);
  return {
    paused: (task.pausedAccounts || []).includes(name),
    held: !!task.manualHolds?.[name],
    nextAt: Number(task.accountNextAt?.[name] || task.nextAt) || 0,
    error: last?.ok === false ? last.error || t('operation.failed') : '',
    now: whereNow(task, findClient(name)),
  };
}
export const modeName = (state) => (state ? t(`mode.${modeOf(state)}`) : '');
export const tasksOf = (name) => allTasks()
  .filter((task) => task.accounts?.includes(name))
  .map((task) => ({ id: task.id, type: task.type, ...accountInTask(task, name) }));
