const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
process.env.VOICE_STUDIO_DISABLE_AUTH = 'true';
// These tests save tasks and sessions, which must never replace the real ones.
if (!process.env.DATA_DIR) {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-studio-test-'));
  process.on('exit', () => fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }));
}
const { app, sendVoiceOp, sendVoiceOpConfirmed, voiceFailureHints, installVoiceEventFilter, rotations, stateCycles, stateCycleStateForAccount, nextStateIndex, recordSuccessfulCycleState, isAccountManagedByActiveStateCycle, expectedMediaStateIsPresent, registerAccountStreamer, mediaStreamers, rotationControlledAccounts, taskConflict, beginAccountOperation, operationIsCurrent, endAccountOperation, clients, sendPlayingPhrase, playingSessions, stopPlayingSession, schedulePlaying, startAllPlayingSessions, stopAllPlayingSessions, handlePlayingDiscordCommand, randomRotationTargets, playPrimaryMediaAndWait, taskHasAccountElsewhere, operationKey, addPlayingAccounts, voiceConnectionChannelId, compactPrimaryVoiceClosingListeners, primaryMediaRetryError, recordPrimaryMediaFailure, primaryMediaFailures, clearPrimaryMediaFailure, cleanAccountRecords, buildAccountSnapshot, safeErrorSummary, guardVoiceWebSocketTeardown, normalizeExclusiveVoiceState, voiceRecoveryState, retryableError, isCaptchaChallengeError, isHardMediaFailure, isRateLimitFailure, discordRetryAfterMs, retryDelayWithJitter, retryMediaTransportImmediately, resetFailedCameraState, primaryMediaTransportIsActive, mediaWatchdogReadiness, mediaTransportReadyForTarget, syntheticStreams, waitForPrimaryVideoReady, waitForWebRtcReady, waitForMediaReadiness, withTimeout, cleanupTimedOutPrimaryVoice, clearVoiceFlags, cleanupPrimaryStreamAttempt, isRecoverableDiscordInteractionError, parseRotationChannelIds, removeAccountFromAutomationTasks } = require('../server');
const { dueRotationAccounts, scheduleRotationTask, setRotationAccountPaused, rotationAccountPaused } = require('../server');
const { failureResultFromError } = require('../server');
const VoiceWebSocket = require('@lng2004/discord.js-selfbot-v13/src/client/voice/networking/VoiceWebSocket');

test('captures delayed errors from a WebSocket after voice teardown without suppressing live errors', () => {
  const streamConnection = new EventEmitter();
  const voiceWebSocket = new EventEmitter();
  const forwarded = [];
  voiceWebSocket.dead = false;
  voiceWebSocket.on('error', (error) => streamConnection.emit('error', error));
  voiceWebSocket.ws = { onerror: (error) => voiceWebSocket.emit('error', error) };
  streamConnection.sockets = { ws: voiceWebSocket };
  streamConnection.on('error', (error) => forwarded.push(error));
  assert.equal(guardVoiceWebSocketTeardown(streamConnection, { account: 'teardown-test', transport: 'stream' }), true);
  const closeRace = new Error('WebSocket was closed before the connection was established');
  voiceWebSocket.removeAllListeners('error');
  voiceWebSocket.dead = true;
  assert.doesNotThrow(() => voiceWebSocket.ws.onerror(closeRace));
  assert.deepEqual(forwarded, []);
  voiceWebSocket.dead = false;
  voiceWebSocket.on('error', (error) => streamConnection.emit('error', error));
  const liveFailure = new Error('Unexpected server response: 522');
  voiceWebSocket.ws.onerror(liveFailure);
  assert.deepEqual(forwarded, [liveFailure]);
});

test('absorbs only the closed-before-connect VoiceWebSocket error after cleanup', () => {
  const connection = new EventEmitter();
  const voiceWebSocket = new VoiceWebSocket(connection);
  const errors = [];
  voiceWebSocket.on('error', (error) => errors.push(error));
  voiceWebSocket.dead = true;
  assert.doesNotThrow(() => voiceWebSocket.onError(new Error('WebSocket was closed before the connection was established')));
  assert.deepEqual(errors, []);
  voiceWebSocket.dead = false;
  const liveFailure = new Error('Unexpected server response: 522');
  voiceWebSocket.onError(liveFailure);
  assert.deepEqual(errors, [liveFailure]);
});

test('account diagnostic snapshots never retain credentials', () => {
  const snapshot = buildAccountSnapshot([
    { name: 'Alpha', token: 'secret-account-token', savedAt: 123, status: 'connected' },
    { name: 'Beta', token: 'another-secret', status: 'failed', error: 'Invalid token=another-secret', savedAt: 789, lastAttemptAt: 456 },
  ]);
  assert.deepEqual(snapshot, [
    { name: 'Alpha', status: 'connected', savedAt: 123 },
    { name: 'Beta', status: 'failed', savedAt: 789, lastAttemptAt: 456, error: 'Invalid token=[redacted]' },
  ]);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret-account-token|another-secret/);
});

test('summarizes unhandled errors without serializing request headers or stacks', () => {
  const summary = safeErrorSummary({
    name: 'DiscordError', code: 'E_FAIL', status: 522,
    message: 'request failed with token=secret-value',
    request: { headers: { Authorization: 'Bearer sensitive-value' } },
    stack: 'private stack trace',
  });
  assert.deepEqual(summary, {
    name: 'DiscordError', message: 'request failed with token=[redacted]', code: 'E_FAIL', status: '522',
  });
  assert.doesNotMatch(JSON.stringify(summary), /sensitive-value|secret-value|stack/);
});

test('classifies stale Discord component validation failures as recoverable', () => {
  assert.equal(isRecoverableDiscordInteractionError({ code: 50035, message: 'DiscordAPIError: Invalid Form Body' }), true);
  assert.equal(isRecoverableDiscordInteractionError({ code: 50035, message: 'Component validation failed' }), true);
  assert.equal(isRecoverableDiscordInteractionError({ code: 50013, message: 'Missing Permissions' }), false);
});

test('off freezes an account rotation countdown and excludes it from due rotations until on', () => {
  const now = Date.now();
  let rescheduleCount = 0;
  const task = {
    id: 'pause-resume-rotation-test', type: 'rotation', active: true,
    accounts: ['pause-resume-account'], intervalMs: 60_000,
    accountNextAt: { 'pause-resume-account': now + 5_000 },
    pausedAccounts: [], accountPauseState: { 'pause-resume-account': false }, pausedRemainingMs: {}, accountTargets: {}, accountStatus: {},
    runTick() {},
    scheduleNext() { rescheduleCount += 1; scheduleRotationTask(this); },
  };

  scheduleRotationTask(task);
  assert.ok(task.timer);
  assert.equal(setRotationAccountPaused(task, 'pause-resume-account', true).ok, true);
  assert.equal(task.timer, null);
  assert.equal(task.accountPauseState['pause-resume-account'], true);
  const savedRemaining = task.pausedRemainingMs['pause-resume-account'];
  assert.ok(savedRemaining > 1_000 && savedRemaining <= 5_000);
  assert.deepEqual(dueRotationAccounts(task, now + 60_000), []);
  assert.equal(rotationAccountPaused(task, 'pause-resume-account'), true);

  assert.equal(setRotationAccountPaused(task, 'pause-resume-account', false).ok, true);
  assert.equal(rotationAccountPaused(task, 'pause-resume-account'), false);
  assert.equal(task.accountPauseState['pause-resume-account'], false);
  assert.ok(task.accountNextAt['pause-resume-account'] > Date.now());
  assert.equal(task.pausedRemainingMs['pause-resume-account'], undefined);
  assert.equal(rescheduleCount, 2);
  assert.ok(task.timer);
  assert.deepEqual(dueRotationAccounts(task, Date.now()), []);
  clearTimeout(task.timer);
});

test('rotation scheduler clears its timer when every account is off', () => {
  const task = {
    active: true, running: false, accounts: ['paused-account'],
    pausedAccounts: ['paused-account'], accountNextAt: { 'paused-account': Date.now() },
    runTick() {},
  };
  scheduleRotationTask(task);
  assert.equal(task.timer, null);
  assert.equal(task.nextAt, null);
});

test('restored legacy accountStatus paused flag keeps the account off', () => {
  assert.equal(rotationAccountPaused({ accountStatus: { legacy: { paused: true } } }, 'legacy'), true);
  assert.equal(rotationAccountPaused({ accountStatus: { legacy: { paused: false } } }, 'legacy'), false);
});

test('a pause ends what the task is doing with the account, not what was chosen by hand', () => {
  const account = 'pause-any-operation-account';
  const task = {
    id: 'pause-any-operation-task', type: 'rotation', active: true,
    guildId: 'pause-guild', accounts: [account], pausedAccounts: [], accountPauseState: {},
    accountNextAt: { [account]: Date.now() + 60_000 }, intervalMs: 60_000,
    accountTargets: {}, accountStatus: {}, runTick() {}, scheduleNext() {},
  };
  for (const [kind, goesOn] of [['rotation', false], ['state', true], ['time', true]]) {
    const operation = beginAccountOperation(account, 'pause-guild', kind);
    try {
      assert.equal(setRotationAccountPaused(task, account, true).ok, true);
      assert.equal(operationIsCurrent(operation), goesOn, kind);
      assert.equal(rotationAccountPaused(task, account), true);
      setRotationAccountPaused(task, account, false);
    } finally { endAccountOperation(operation); }
  }
});

test('cleans saved account records before they can affect the account count', () => {
  const records = cleanAccountRecords([
    { name: 'Alpha', token: 'token-a' },
    { name: 'alpha', token: 'token-b' },
    { name: 'Beta', token: 'TOKEN-A' },
    { name: 'Gamma', token: '  token-c  ' },
    { name: '', token: 'token-d' },
    { name: 'Empty', token: '   ' },
  ]);
  assert.deepEqual(records.map(({ name, token }) => ({ name, token })), [
    { name: 'Alpha', token: 'token-a' },
    { name: 'Gamma', token: 'token-c' },
  ]);
  assert.equal(records[0].savedAt, null, 'the time of a login that never was is not made up');
});

test('writes account names and plaintext tokens to a restricted JSON mirror', () => {
  const { saveReadableAccountJson } = require('../server');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-studio-account-json-'));
  const file = path.join(directory, 'accounts.json');
  try {
    saveReadableAccountJson([{ name: 'Mirror Account', token: 'example-token', savedAt: 123 }], file);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [
      { name: 'Mirror Account', token: 'example-token', savedAt: 123 },
    ]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('treats each rotation item as one exclusive voice mode', () => {
  assert.deepEqual(normalizeExclusiveVoiceState({ selfMute: true, selfDeaf: true }), { selfMute: false, selfDeaf: true, selfVideo: false, selfStream: false });
  assert.deepEqual(normalizeExclusiveVoiceState({ selfMute: true, selfStream: true }), { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: true });
  assert.deepEqual(normalizeExclusiveVoiceState({ selfDeaf: true, selfVideo: true }), { selfMute: false, selfDeaf: false, selfVideo: true, selfStream: false });
  assert.deepEqual(normalizeExclusiveVoiceState({}), { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false });
});

test('does not restore a previous deafen state after a failed camera or stream start', () => {
  assert.deepEqual(voiceRecoveryState({ selfMute: false, selfDeaf: true, selfVideo: false, selfStream: true }), {
    selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false,
  });
  assert.deepEqual(voiceRecoveryState({ selfMute: true, selfDeaf: false, selfVideo: true, selfStream: false }), {
    selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false,
  });
});

test('recognizes CAPTCHA challenges as manual-verification failures', () => {
  assert.equal(isCaptchaChallengeError({ message: 'CAPTCHA_SOLVER_NOT_IMPLEMENTED — Discord code 500' }), true);
  assert.equal(isCaptchaChallengeError({ code: 'CAPTCHA_SOLVER_NOT_IMPLEMENTED' }), true);
  assert.equal(isCaptchaChallengeError({ message: 'Gateway temporarily unavailable' }), false);
});
test('retries transient live voice target confirmation failures', () => {
  assert.equal(retryableError({ error: 'Live voice target changed or is no longer available' }), true);
  assert.equal(retryableError({ error: 'Voice state mismatch for channel channel-1: gateway=none, connection=none' }), true);
});

test('the optional immediate retry helper creates a fresh transport only for a transient failure', async () => {
  const calls = [];
  const result = await retryMediaTransportImmediately(async (attempt) => {
    calls.push(attempt);
    return attempt === 1 ? { ok: false, error: 'first transport failed' } : { ok: true };
  }, 2);
  assert.deepEqual(calls, [1, 2]);
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
});

test('does not immediately retry permission, CAPTCHA, or rate-limit media failures', async () => {
  for (const failure of [
    { ok: false, error: 'Missing Permissions', status: 403 },
    { ok: false, error: 'CAPTCHA verification required' },
    { ok: false, error: 'Too many requests', status: 429, retryAfterMs: 2500 },
  ]) {
    let attempts = 0;
    const result = await retryMediaTransportImmediately(async () => { attempts += 1; return failure; }, 3);
    assert.equal(attempts, 1);
    assert.equal(result.ok, false);
  }
});

test('extracts Discord Retry-After values from numeric fields and HTTP headers', () => {
  assert.equal(discordRetryAfterMs({ retryAfterMs: 1250 }), 1250);
  assert.equal(discordRetryAfterMs({ timeout: 4250 }), 4250);
  assert.equal(discordRetryAfterMs({ retry_after: 2.5 }), 2500);
  assert.equal(discordRetryAfterMs({ headers: { 'Retry-After': '3' } }), 3000);
  assert.equal(discordRetryAfterMs({ headers: { 'retry-after': 'not-a-date' } }), 0);
  assert.deepEqual(failureResultFromError(Object.assign(new Error('Too many requests'), { status: 429, code: 20028, retryAfterMs: 1500 })), {
    ok: false, error: 'Too many requests', status: 429, code: 20028, retryAfterMs: 1500, rateLimited: true,
  });
});

test('classifies permission and CAPTCHA failures as non-retryable hard failures', () => {
  for (const failure of [
    { status: 403, message: 'Forbidden' },
    { code: 50013, message: 'Missing Permissions' },
    { message: 'Missing Stream permission for Camera or Screen Share in this voice channel' },
    { message: 'CAPTCHA challenge required' },
  ]) {
    assert.equal(isHardMediaFailure(failure), true);
    assert.equal(retryableError(failure), false);
  }
  assert.equal(isHardMediaFailure('CAPTCHA verification required'), true);
  assert.equal(isRateLimitFailure({ status: 429 }), true);
  assert.equal(retryableError({ status: 429, error: 'Too many requests' }), false);
});

test('classifies missing native WebRTC libraries as permanent instead of retrying handshakes', () => {
  const { isNativeAddonFailure, loadNativeWebRtcAddon } = require('../server');
  let thrown;
  try {
    loadNativeWebRtcAddon(() => { throw new Error('libzstd.so.1: cannot open shared object file: No such file or directory'); });
  } catch (error) { thrown = error; }
  assert.equal(isNativeAddonFailure(thrown), true);
  assert.equal(isHardMediaFailure(thrown), true);
  assert.equal(retryableError(thrown), false);
  assert.match(thrown.message, /Native WebRTC addon unavailable/);
});

test('uses bounded equal jitter for transient exponential retry delays', () => {
  assert.equal(retryDelayWithJitter(0, 1000, 10_000, () => 0), 500);
  assert.equal(retryDelayWithJitter(0, 1000, 10_000, () => 1), 1000);
  assert.equal(retryDelayWithJitter(10, 1000, 10_000, () => 1), 10_000);
});

test('resets failed camera media flags without leaving the room or changing the current self-mute', async () => {
  const order = [];
  const connection = {
    channel: { id: 'channel-1' }, videoStatus: true,
    setVideoStatus(value) { order.push(`video:${value}`); this.videoStatus = value; },
  };
  const dispatcher = { destroy() { order.push('dispatcher:destroy'); } };
  const confirmVoiceState = async (_client, _guildId, channelId, state) => {
    order.push('voice-state:confirm');
    assert.equal(channelId, 'channel-1');
    assert.deepEqual(state, {
      selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false,
      confirmOmittedFalseFlags: ['selfVideo', 'selfStream'],
    });
    return { ok: true };
  };
  const client = {
    user: { id: 'user-1' },
    guilds: { cache: new Map([['guild-1', { voiceStates: { cache: new Map([['user-1', { guildId: 'guild-1', channelId: 'channel-1', selfMute: false }]]) } }]]) },
  };
  const result = await resetFailedCameraState(client, connection, 'guild-1', 'channel-1', { selfMute: true }, dispatcher, confirmVoiceState);
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['dispatcher:destroy', 'video:false', 'voice-state:confirm']);
  assert.equal(connection.videoStatus, false);
});

test('does not send camera cleanup to a stale room after the account has moved', async () => {
  const order = [];
  const connection = { channel: { id: 'channel-1' }, videoStatus: true, setVideoStatus(value) { order.push(`video:${value}`); } };
  const client = {
    user: { id: 'user-1' },
    guilds: { cache: new Map([['guild-1', { voiceStates: { cache: new Map([['user-1', { guildId: 'guild-1', channelId: 'channel-2', selfMute: true }]]) } }]]) },
  };
  const result = await resetFailedCameraState(client, connection, 'guild-1', 'channel-1', { selfMute: false }, { destroy() { order.push('dispatcher:destroy'); } }, async () => { order.push('voice-state:confirm'); return { ok: true }; });
  assert.equal(result.cancelled, true);
  assert.deepEqual(order, ['dispatcher:destroy']);
});

test('waits for camera video packets on the primary voice connection', async () => {
  const connection = { videoStatus: false };
  const dispatcher = new EventEmitter();
  const ready = waitForPrimaryVideoReady(connection, dispatcher, 500);
  setTimeout(() => { connection.videoStatus = true; }, 20);
  await ready;
  assert.equal(connection.videoStatus, true);
});

test('runs timeout cleanup exactly once when a media operation exceeds its deadline', async () => {
  let cleanupCalls = 0;
  await assert.rejects(
    withTimeout(new Promise(() => {}), 10, 'operation timed out', { onTimeout: () => { cleanupCalls += 1; } }),
    /operation timed out/,
  );
  assert.equal(cleanupCalls, 1);
});

test('runs late timeout cleanup when the underlying operation settles after the public timeout', async () => {
  let lateCleanupCalls = 0;
  let resolveOperation;
  const operation = new Promise((resolve) => { resolveOperation = resolve; });
  const pending = withTimeout(operation, 10, 'late operation timed out', { onSettledAfterTimeout: () => { lateCleanupCalls += 1; } });
  await assert.rejects(pending, /late operation timed out/);
  resolveOperation('late result');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lateCleanupCalls, 1);
});

test('does not disconnect a newer primary voice connection during timeout cleanup', () => {
  const newer = { channel: { id: 'room-new' }, _disconnect() { throw new Error('must not disconnect newer connection'); } };
  const client = { voice: { connection: newer } };
  assert.equal(cleanupTimedOutPrimaryVoice(client, 'room-old'), false);
  assert.equal(client.voice.connection, newer);
});

test('rejects a stale WebRTC waiter without waiting for the full timeout', async () => {
  const startedAt = Date.now();
  await assert.rejects(
    waitForWebRtcReady({ voiceConnection: { webRtcConn: { ready: false } } }, 5000, () => false),
    /cancelled by a newer operation/,
  );
  assert.ok(Date.now() - startedAt < 500, 'stale waiter should stop immediately');
});

test('requires both voice and stream transports for Go Live readiness', async () => {
  const streamer = {
    voiceConnection: {
      webRtcConn: { ready: true },
      streamConnection: { webRtcConn: { ready: false } },
    },
  };
  const pending = waitForMediaReadiness(streamer, 'go-live', 500);
  setTimeout(() => { streamer.voiceConnection.streamConnection.webRtcConn.ready = true; }, 20);
  await pending;
  assert.equal(streamer.voiceConnection.streamConnection.webRtcConn.ready, true);
});

test('recognizes an active camera transport before attempting to restart it', () => {
  const name = 'verify-active-camera-test';
  const connection = { status: 0, videoStatus: true, streamConnection: null };
  const dispatcher = new EventEmitter();
  clients.set(name, { client: { voice: { connection } } });
  syntheticStreams.set(name, { connection, dispatcher, mediaKind: 'camera', guildId: 'guild-1', channelId: 'channel-1' });
  try {
    assert.equal(primaryMediaTransportIsActive(name, 'guild-1', 'channel-1', 'camera'), true);
    assert.equal(primaryMediaTransportIsActive(name, 'guild-1', 'channel-1', 'go-live'), false);
    connection.videoStatus = false;
    assert.equal(primaryMediaTransportIsActive(name, 'guild-1', 'channel-1', 'camera'), false);
  } finally {
    syntheticStreams.delete(name);
    clients.delete(name);
  }
});

test('recognizes a connected Go Live transport before attempting to restart it', () => {
  const name = 'verify-active-stream-test';
  const streamConnection = { status: 0 };
  const connection = { status: 0, streamConnection };
  const dispatcher = new EventEmitter();
  clients.set(name, { client: { voice: { connection } } });
  syntheticStreams.set(name, { connection, streamConnection, dispatcher, mediaKind: 'go-live', guildId: 'guild-1', channelId: 'channel-1' });
  try {
    assert.equal(primaryMediaTransportIsActive(name, 'guild-1', 'channel-1', 'go-live'), true);
    streamConnection.status = 1;
    assert.equal(primaryMediaTransportIsActive(name, 'guild-1', 'channel-1', 'go-live'), false);
  } finally {
    syntheticStreams.delete(name);
    clients.delete(name);
  }
});

test('treats primary voice-camera transport as healthy in the watchdog', () => {
  const name = 'watchdog-primary-camera-test';
  const connection = { status: 0, videoStatus: true, streamConnection: null };
  const client = { voice: { connection } };
  const active = { connection, dispatcher: new EventEmitter(), mediaKind: 'camera', guildId: 'guild-1', channelId: 'channel-1' };
  const session = { name, guildId: 'guild-1', channelId: 'channel-1', selfVideo: true, selfStream: false };
  clients.set(name, { client });
  try {
    assert.deepEqual(mediaWatchdogReadiness(session, client, active), {
      expectedKind: 'camera', primaryTransport: true, targetMatches: true, voiceReady: true, mediaReady: true, sourceReady: true,
    });
    connection.videoStatus = false;
    assert.equal(mediaWatchdogReadiness(session, client, active).mediaReady, false);
  } finally {
    clients.delete(name);
  }
});

test('treats primary Go Live transport as healthy in the watchdog', () => {
  const name = 'watchdog-primary-live-test';
  const streamConnection = { status: 0 };
  const connection = { status: 0, streamConnection };
  const client = { voice: { connection } };
  const active = { connection, streamConnection, dispatcher: new EventEmitter(), mediaKind: 'go-live', guildId: 'guild-1', channelId: 'channel-1' };
  const session = { name, guildId: 'guild-1', channelId: 'channel-1', selfVideo: false, selfStream: true };
  clients.set(name, { client });
  try {
    const readiness = mediaWatchdogReadiness(session, client, active);
    assert.equal(readiness.primaryTransport, true);
    assert.equal(readiness.targetMatches, true);
    assert.equal(readiness.voiceReady, true);
    assert.equal(readiness.mediaReady, true);
    assert.equal(readiness.sourceReady, true);
  } finally {
    clients.delete(name);
  }
});

test('recognizes a healthy dedicated Streamer transport before scheduling another recovery', () => {
  const name = 'watchdog-dedicated-live-test';
  const active = {
    mediaKind: 'go-live', guildId: 'guild-1', channelId: 'channel-1',
    streamer: { voiceConnection: { webRtcConn: { ready: true }, streamConnection: { webRtcConn: { ready: true } } } },
    picture: { stopped: false },
  };
  const client = { voice: { connection: null } };
  assert.equal(mediaTransportReadyForTarget(name, 'guild-1', 'channel-1', 'go-live', active, client), true);
  assert.equal(mediaTransportReadyForTarget(name, 'guild-1', 'channel-2', 'go-live', active, client), false);
  active.picture.stopped = true;
  assert.equal(mediaTransportReadyForTarget(name, 'guild-1', 'channel-1', 'go-live', active, client), false);
});

test('state-cycle ownership is discoverable for watchdog media monitoring', () => {
  const id = 'watchdog-cycle-ownership-test';
  stateCycles.set(id, { active: true, guildId: 'guild-1', accounts: ['cycle-account'] });
  try {
    assert.equal(isAccountManagedByActiveStateCycle('cycle-account', 'guild-1'), true);
    assert.equal(isAccountManagedByActiveStateCycle('cycle-account', 'guild-2'), false);
    stateCycles.get(id).active = false;
    assert.equal(isAccountManagedByActiveStateCycle('cycle-account', 'guild-1'), false);
  } finally {
    stateCycles.delete(id);
  }
});

test('restores the last persisted state-cycle state instead of choosing a new one', () => {
  const camera = { selfVideo: true, selfStream: false };
  const live = { selfVideo: false, selfStream: true };
  assert.equal(stateCycleStateForAccount({ states: [camera, live], accountStateIdx: { alpha: 1 }, stateHistory: { alpha: [0, 1] } }, 'alpha'), live);
  assert.equal(stateCycleStateForAccount({ states: [camera, live], accountStateIdx: {}, stateHistory: { alpha: [0, 1] } }, 'alpha'), live);
  assert.equal(stateCycleStateForAccount({ states: [camera, live], accountStateIdx: {}, stateHistory: {} }, 'alpha'), camera);
});

test('keeps an in-flight media state available for recovery until that state succeeds', () => {
  const mute = { selfMute: true, selfDeaf: false, selfVideo: false, selfStream: false };
  const live = { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: true };
  const task = { states: [mute, live], accountStateIdx: { alpha: 0 }, accountPendingStateIdx: { alpha: 1 }, stateHistory: { alpha: [0] } };
  assert.equal(stateCycleStateForAccount(task, 'alpha'), live);
  assert.equal(recordSuccessfulCycleState(task, 'alpha', 1, false), false);
  assert.equal(stateCycleStateForAccount(task, 'alpha'), live);
  assert.equal(recordSuccessfulCycleState(task, 'alpha', 1, true), true);
  assert.equal(task.accountPendingStateIdx.alpha, undefined);
  assert.equal(stateCycleStateForAccount(task, 'alpha'), live);
});

test('keeps state-cycle choices random and independent per account without skipping unseen states', () => {
  const originalRandom = Math.random;
  const states = ['unmute', 'mute', 'camera', 'stream'];
  try {
    Math.random = () => 0;
    const ahmed = nextStateIndex(states, []);
    Math.random = () => 0.999;
    const mohammed = nextStateIndex(states, []);
    assert.equal(ahmed, 0);
    assert.equal(mohammed, 3);
    Math.random = () => 0;
    assert.equal(nextStateIndex(states, [ahmed]), 1);
    assert.deepEqual(new Set([ahmed, nextStateIndex(states, [ahmed]), nextStateIndex(states, [ahmed, 1]), nextStateIndex(states, [ahmed, 1, 2])]), new Set([0, 1, 2, 3]));
  } finally {
    Math.random = originalRandom;
  }
});

test('does not mark a failed state as completed in the cycle history', () => {
  const task = { states: [{ selfVideo: true }, { selfStream: true }], stateHistory: { alpha: [1] }, accountStateIdx: { alpha: 1 } };
  assert.equal(recordSuccessfulCycleState(task, 'alpha', 0, false), false);
  assert.deepEqual(task.stateHistory.alpha, [1]);
  assert.equal(task.accountStateIdx.alpha, 1);
  assert.equal(recordSuccessfulCycleState(task, 'alpha', 0, true), true);
  assert.deepEqual(task.stateHistory.alpha, [1, 0]);
  assert.equal(task.accountStateIdx.alpha, 0);
});

test('keeps Streamer instances exclusive to their account', () => {
  const alpha = { tag: 'alpha-streamer' };
  const beta = { tag: 'beta-streamer' };
  try {
    assert.equal(registerAccountStreamer('streamer-isolation-alpha', alpha), alpha);
    assert.equal(registerAccountStreamer('streamer-isolation-beta', beta), beta);
    assert.equal(mediaStreamers.get('streamer-isolation-alpha'), alpha);
    assert.equal(mediaStreamers.get('streamer-isolation-beta'), beta);
    assert.throws(() => registerAccountStreamer('streamer-isolation-beta', alpha), /already owned by account streamer-isolation-alpha/);
  } finally {
    mediaStreamers.delete('streamer-isolation-alpha');
    mediaStreamers.delete('streamer-isolation-beta');
  }
});

test('verifies camera and Go Live state against the actual account voice state', () => {
  assert.equal(expectedMediaStateIsPresent({ channelId: 'channel-1', selfVideo: true, selfStream: false, selfDeaf: false }, 'channel-1', 'camera'), true);
  assert.equal(expectedMediaStateIsPresent({ channelId: 'channel-1', selfVideo: false, selfStream: true, selfDeaf: false }, 'channel-1', 'go-live'), true);
  assert.equal(expectedMediaStateIsPresent({ channelId: 'channel-1', selfVideo: false, selfStream: false, selfDeaf: false }, 'channel-1', 'camera'), false);
  assert.equal(expectedMediaStateIsPresent({ channelId: 'channel-2', selfVideo: true, selfStream: false, selfDeaf: false }, 'channel-1', 'camera'), false);
  assert.equal(expectedMediaStateIsPresent({ channelId: 'channel-1', selfVideo: true, selfStream: false, selfDeaf: true }, 'channel-1', 'camera'), false);
});

test('skips the media reset barrier only for non-media state changes with no active transport', () => {
  const { mediaResetRequired } = require('../server');
  assert.equal(mediaResetRequired({ selfMute: true }, { selfVideo: false, selfStream: false }, false), false);
  assert.equal(mediaResetRequired({ selfVideo: true }, { selfVideo: false, selfStream: false }, false), true);
  assert.equal(mediaResetRequired({ selfMute: true }, { selfVideo: false, selfStream: true }, false), true);
  assert.equal(mediaResetRequired({ selfMute: true }, { selfVideo: false, selfStream: false }, true), true);
});

test('clears every previous voice flag before the next rotation state', async () => {
  const { client, getSent } = fakeClient();
  const result = await clearVoiceFlags(client, 'guild-1', 'channel-1', { selfMute: true, selfDeaf: true, selfStream: true });
  assert.equal(result.ok, true);
  assert.deepEqual(getSent().d, { guild_id: 'guild-1', channel_id: 'channel-1', self_mute: false, self_deaf: false, self_video: false, self_stream: false });
});

test('accepts Discord omitting disabled media fields after stopping a stream', async () => {
  const { client } = fakeClient({ omitFlags: ['self_video', 'self_stream'] });
  const result = await clearVoiceFlags(client, 'guild-1', 'channel-1', { selfStream: true });
  assert.equal(result.ok, true);
});

test('always sends an explicit voice reset when cached state has no flags', async () => {
  const { client, getSent } = fakeClient();
  const result = await clearVoiceFlags(client, 'guild-1', 'channel-1', {});
  assert.equal(result.ok, true);
  assert.deepEqual(getSent().d, { guild_id: 'guild-1', channel_id: 'channel-1', self_mute: false, self_deaf: false, self_video: false, self_stream: false });
});

function fakeClient({ ready = true, confirms = true, omitFlags = [] } = {}) {
  const ws = new EventEmitter();
  let sent = null;
  const shard = {
    status: ready ? 0 : 1,
    send(payload) {
      sent = payload;
      if (confirms) setImmediate(() => {
        const update = {
        user_id: 'user-1', guild_id: 'guild-1', channel_id: payload.d.channel_id,
        self_mute: payload.d.self_mute, self_deaf: payload.d.self_deaf,
        self_video: payload.d.self_video, self_stream: payload.d.self_stream,
        };
        omitFlags.forEach((flag) => delete update[flag]);
        ws.emit('VOICE_STATE_UPDATE', update);
      });
    },
  };
  ws.shards = { first: () => shard };
  const client = new EventEmitter();
  client.user = { id: 'user-1' };
  client.ws = ws;
  return { client, getSent: () => sent };
}

test('sends a complete OP4 payload for camera and screen share state', () => {
  const { client, getSent } = fakeClient({ confirms: false });
  const result = sendVoiceOp(client, 'guild-1', 'channel-1', { selfMute: false, selfDeaf: false, selfVideo: true, selfStream: true });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(getSent().d, { guild_id: 'guild-1', channel_id: 'channel-1', self_mute: false, self_deaf: false, self_video: true, self_stream: true });
});

test('detects the active voice channel from every supported connection shape', () => {
  assert.equal(voiceConnectionChannelId({ channel: { id: 'channel-a' } }), 'channel-a');
  assert.equal(voiceConnectionChannelId({ channelId: 'channel-b' }), 'channel-b');
  assert.equal(voiceConnectionChannelId({ channel_id: 'channel-c' }), 'channel-c');
});

test('compacts leaked primary voice closing listeners while retaining active cleanup', () => {
  const connection = new EventEmitter();
  connection.channel = { id: 'channel-primary' };
  let playerDestroyed = 0;
  let websocketShutdown = 0;
  let udpShutdown = 0;
  connection.player = { destroy: () => { playerDestroyed += 1; } };
  connection.sockets = { ws: { shutdown: () => { websocketShutdown += 1; } }, udp: { shutdown: () => { udpShutdown += 1; } } };
  connection.setMaxListeners(0); // Construct the already-leaked production state without warning in the test runner.
  for (let index = 0; index < 11; index += 1) connection.on('closing', () => {});
  assert.equal(compactPrimaryVoiceClosingListeners(connection), true);
  assert.equal(connection.listenerCount('closing'), 3);
  connection.emit('closing');
  assert.deepEqual({ playerDestroyed, websocketShutdown, udpShutdown }, { playerDestroyed: 1, websocketShutdown: 1, udpShutdown: 1 });
});

test('hardens a voice connection without retaining more than three closing listeners', () => {
  const connection = new EventEmitter();
  connection.channel = { id: 'channel-hardened' };
  connection.setMaxListeners(0);
  for (let index = 0; index < 20; index += 1) connection.on('closing', () => {});
  const { hardenVoiceConnection } = require('../server');
  assert.equal(hardenVoiceConnection(connection), true);
  assert.equal(connection.listenerCount('closing'), 3);
  assert.equal(connection.getMaxListeners(), 0);
});

test('backs off repeated failed primary media starts for the same target', () => {
  const account = 'primary-retry-test';
  clearPrimaryMediaFailure(account);
  try {
    assert.equal(primaryMediaRetryError(account, 'guild-1', 'channel-1', 'go-live'), null);
    recordPrimaryMediaFailure(account, 'guild-1', 'channel-1', 'go-live', 'handshake timed out');
    assert.match(primaryMediaRetryError(account, 'guild-1', 'channel-1', 'go-live'), /cooling down/);
    assert.equal(primaryMediaRetryError(account, 'guild-1', 'channel-2', 'go-live'), null);
  } finally {
    clearPrimaryMediaFailure(account);
  }
});

test('honors Retry-After and pauses automatic retries for permission/CAPTCHA failures', () => {
  const account = 'primary-retry-policy-test';
  clearPrimaryMediaFailure(account);
  try {
    const rateLimited = recordPrimaryMediaFailure(account, 'guild-1', 'channel-1', 'go-live', {
      status: 429, retryAfterMs: 10_000, error: 'Too many requests',
    });
    assert.equal(rateLimited.retryAt - rateLimited.updatedAt, 10_000);
    assert.match(primaryMediaRetryError(account, 'guild-1', 'channel-1', 'go-live'), /cooling down/);
    clearPrimaryMediaFailure(account);

    recordPrimaryMediaFailure(account, 'guild-1', 'channel-1', 'camera', { status: 403, error: 'Missing Permissions' });
    assert.match(primaryMediaRetryError(account, 'guild-1', 'channel-1', 'camera'), /Automatic media recovery is paused/);
    assert.equal(primaryMediaFailures.get(account).retryAt, 0);
    assert.equal(primaryMediaRetryError(account, 'guild-1', 'channel-2', 'camera'), null);

    recordPrimaryMediaFailure(account, 'guild-1', 'channel-1', 'camera', { error: 'CAPTCHA verification required' });
    assert.match(primaryMediaRetryError(account, 'guild-1', 'channel-1', 'camera'), /CAPTCHA/);
  } finally {
    clearPrimaryMediaFailure(account);
  }
});

test('opens the media circuit breaker after repeated transient failures and retains its probe delay', () => {
  const account = 'primary-retry-circuit-test';
  clearPrimaryMediaFailure(account);
  try {
    let state;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      state = recordPrimaryMediaFailure(account, 'guild-1', 'channel-1', 'go-live', 'WebRTC media transport timed out');
    }
    assert.equal(state.attempts, 5);
    assert.ok(state.circuitOpenUntil > Date.now());
    assert.match(primaryMediaRetryError(account, 'guild-1', 'channel-1', 'go-live'), /circuit breaker is open/);
  } finally {
    clearPrimaryMediaFailure(account);
  }
});

test('does not classify an active media cooldown as an immediate retryable error', () => {
  assert.equal(retryableError({ ok: false, cooldown: true, retryAfterMs: 20_000, error: 'Media transport is cooling down; retry in 20 seconds' }), false);
  assert.equal(retryableError({ ok: false, error: 'Media transport is cooling down; retry in 20 seconds' }), false);
  assert.equal(retryableError({ ok: false, error: 'WebRTC media transport timed out' }), true);
});

test('serializes media handshakes globally across accounts and applies global pacing', async () => {
  const { enqueueGlobalMediaStart, mediaQueueSnapshot } = require('../server');
  let active = 0;
  let peak = 0;
  let releaseFirst;
  let markFirstStarted;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const starts = [];
  const run = async (account) => {
    active += 1;
    peak = Math.max(peak, active);
    starts.push({ account, at: Date.now() });
    if (account === 'global-media-first-test') {
      markFirstStarted();
      await firstGate;
    }
    active -= 1;
    return { ok: true, account };
  };
  const first = enqueueGlobalMediaStart({ sequence: 900001, name: 'global-media-first-test', guildId: 'guild-test', mediaKind: 'camera', generation: 0 }, () => run('global-media-first-test'));
  const second = enqueueGlobalMediaStart({ sequence: 900002, name: 'global-media-second-test', guildId: 'guild-test', mediaKind: 'go-live', generation: 0 }, () => run('global-media-second-test'));
  try {
    await firstStarted;
    const snapshot = mediaQueueSnapshot();
    assert.equal(snapshot.global.concurrency, 1);
    assert.equal(snapshot.global.active, 1);
    assert.equal(snapshot.global.pending, 1);
    releaseFirst();
    const results = await Promise.all([first, second]);
    assert.deepEqual(results.map((result) => result.ok), [true, true]);
    assert.equal(peak, 1);
    assert.deepEqual(starts.map((item) => item.account), ['global-media-first-test', 'global-media-second-test']);
    assert.ok(starts[1].at - starts[0].at >= snapshot.global.gapMs - 50);
  } finally {
    releaseFirst();
  }
});

test('a media start that hangs lets the next ones go ahead after a few seconds', async () => {
  const { enqueueGlobalMediaStart, mediaQueueSnapshot } = require('../server');
  let release;
  const from = Date.now();
  const hanging = enqueueGlobalMediaStart({ sequence: 900005, name: 'global-media-hanging-test', guildId: 'guild-test', mediaKind: 'camera', generation: 0 }, () => new Promise((resolve) => { release = resolve; }));
  const others = ['a', 'b'].map((name, index) => enqueueGlobalMediaStart({ sequence: 900006 + index, name: `global-media-waiting-${name}-test`, guildId: 'guild-test', mediaKind: 'camera', generation: 0 }, async () => ({ ok: true, at: Date.now() - from })));
  const [first, second] = await Promise.all(others);
  assert.ok(first.at >= 5000 && first.at < 8000, `after ${first.at} ms`);
  assert.ok(second.at - first.at < 3000, 'only the one that hangs is waited for');
  assert.deepEqual([mediaQueueSnapshot().global.active, mediaQueueSnapshot().global.slow], [0, 1]);
  release({ ok: true });
  await hanging;
  await new Promise(setImmediate);
  assert.equal(mediaQueueSnapshot().global.slow, 0);
});

test('cancels a stale media start while it is waiting in the global queue', async () => {
  const { enqueueGlobalMediaStart, stopSyntheticStream } = require('../server');
  let releaseBlocker;
  let markBlockerStarted;
  let staleRunStarted = false;
  const blockerGate = new Promise((resolve) => { releaseBlocker = resolve; });
  const blockerStarted = new Promise((resolve) => { markBlockerStarted = resolve; });
  const blocker = enqueueGlobalMediaStart({ sequence: 900003, name: 'global-media-blocker-test', guildId: 'guild-test', mediaKind: 'camera', generation: 0 }, async () => {
    markBlockerStarted();
    await blockerGate;
    return { ok: true };
  });
  try {
    await blockerStarted;
    const stale = enqueueGlobalMediaStart({ sequence: 900004, name: 'global-media-stale-test', guildId: 'guild-test', mediaKind: 'go-live', generation: 0 }, async () => {
      staleRunStarted = true;
      return { ok: true };
    });
    stopSyntheticStream('global-media-stale-test');
    const result = await stale;
    assert.equal(result.cancelled, true);
    assert.equal(staleRunStarted, false);
  } finally {
    releaseBlocker();
    await blocker;
  }
});

test('confirms a voice state from the gateway', async () => {
  const { client } = fakeClient();
  const result = await sendVoiceOpConfirmed(client, 'guild-1', 'channel-1', { selfVideo: true }, 250);
  assert.equal(result.ok, true);
});

test('confirms a raw gateway envelope and rejects mismatched requested flags', async () => {
  const { client } = fakeClient({ confirms: false });
  const pending = sendVoiceOpConfirmed(client, 'guild-1', 'channel-1', { selfVideo: true }, 250);
  client.ws.emit('VOICE_STATE_UPDATE', { d: { user_id: 'user-1', guild_id: 'guild-1', channel_id: 'channel-1', self_video: false } });
  setImmediate(() => client.ws.emit('VOICE_STATE_UPDATE', { d: { user_id: 'user-1', guild_id: 'guild-1', channel_id: 'channel-1', self_video: true } }));
  assert.equal((await pending).ok, true);
});

test('confirms a doubly wrapped gateway voice event', async () => {
  const { client } = fakeClient({ confirms: false });
  const pending = sendVoiceOpConfirmed(client, 'guild-1', 'channel-1', { selfMute: false }, 250);
  client.ws.emit('VOICE_STATE_UPDATE', { d: { d: { user_id: 'user-1', guild_id: 'guild-1', channel_id: 'channel-1', self_mute: false } } });
  assert.equal((await pending).ok, true);
});

test('returns a clear error when the gateway is not ready', async () => {
  const { client } = fakeClient({ ready: false });
  const result = await sendVoiceOpConfirmed(client, 'guild-1', 'channel-1', {}, 250);
  assert.equal(result.ok, false);
  assert.match(result.error, /Gateway not ready/);
});

test('does not hang when a client has no active shard', async () => {
  const client = { user: { id: 'user-1' }, ws: { shards: { first: () => null } } };
  const result = await sendVoiceOpConfirmed(client, 'guild-1', 'channel-1', {}, 250);
  assert.deepEqual(result, { ok: false, error: 'No active gateway shard' });
});

test('does not treat a stale cached room as confirmation that a null-channel leave succeeded', async () => {
  const { client } = fakeClient({ confirms: false });
  client.guilds = { cache: new Map([['guild-1', {
    id: 'guild-1', voiceStates: { cache: new Map([['user-1', { id: 'user-1', guildId: 'guild-1', channelId: 'channel-1' }]]) },
  }]]) };
  const result = await sendVoiceOpConfirmed(client, 'guild-1', null, {}, 100);
  assert.equal(result.ok, false);
  assert.match(result.error, /did not confirm/);
});

test('queues a leave locally when Gateway is disconnected instead of surfacing status 5 as an error', async () => {
  const { pendingVoiceLeaves, requestVoiceLeave, voiceSessions } = require('../server');
  const suffix = `${Date.now()}-${Math.random()}`;
  const name = `deferred-leave-${suffix}`;
  const guildId = `guild-${suffix}`;
  const userId = `user-${suffix}`;
  const ws = new EventEmitter();
  let sent = 0;
  const shard = { status: 5, send() { sent += 1; } };
  ws.shards = { first: () => shard };
  const client = new EventEmitter();
  client.user = { id: userId, username: name };
  client.ws = ws;
  client.guilds = { cache: new Map([[guildId, { id: guildId, voiceStates: { cache: new Map([[userId, { id: userId, guildId, channelId: 'room-1' }]]) } }]]) };
  let localDisconnects = 0;
  client.voice = { connection: { channel: { id: 'room-1' }, _disconnect() { localDisconnects += 1; } } };
  const key = `${name}__${guildId}`;
  clients.set(name, { client });
  voiceSessions.set(key, { name, guildId, channelId: 'room-1' });
  try {
    const result = await requestVoiceLeave(name, guildId);
    assert.equal(result.ok, true);
    assert.equal(result.deferred, true);
    assert.equal(result.pendingGateway, true);
    assert.equal(result.channelId, 'room-1');
    assert.equal(sent, 0, 'must not send OP4 while disconnected');
    assert.equal(localDisconnects, 1, 'local media/voice resources should be detached');
    assert.equal(client.voice.connection, null);
    assert.equal(pendingVoiceLeaves.get(key)?.channelId, 'room-1');
    assert.equal(voiceSessions.has(key), false);
  } finally {
    require('../server').clearPendingVoiceLeave(name, guildId);
    clients.delete(name);
    voiceSessions.delete(key);
  }
});

test('sends the queued leave after Gateway becomes ready and clears its pending record', async () => {
  const { pendingVoiceLeaves, queuePendingVoiceLeave, flushPendingVoiceLeavesForAccount, voiceSessions, clearPendingVoiceLeave } = require('../server');
  const suffix = `${Date.now()}-${Math.random()}`;
  const name = `flush-leave-${suffix}`;
  const guildId = `guild-${suffix}`;
  const userId = `user-${suffix}`;
  const ws = new EventEmitter();
  const shard = { status: 5, send(payload) {
    setImmediate(() => ws.emit('VOICE_STATE_UPDATE', {
      user_id: userId, guild_id: guildId, channel_id: payload.d.channel_id,
      self_mute: false, self_deaf: false, self_video: false, self_stream: false,
    }));
  } };
  ws.shards = { first: () => shard };
  const client = new EventEmitter();
  client.user = { id: userId, username: name };
  client.ws = ws;
  client.guilds = { cache: new Map([[guildId, { id: guildId, voiceStates: { cache: new Map([[userId, { id: userId, guildId, channelId: 'room-1' }]]) } }]]) };
  clients.set(name, { client });
  const key = `${name}__${guildId}`;
  voiceSessions.set(key, { name, guildId, channelId: 'room-1' });
  queuePendingVoiceLeave(name, guildId, 'room-1');
  try {
    shard.status = 0;
    const results = await flushPendingVoiceLeavesForAccount(name);
    assert.deepEqual(results, [{ name, ok: true }]);
    assert.equal(pendingVoiceLeaves.has(key), false);
    assert.equal(voiceSessions.has(key), false);
  } finally {
    clearPendingVoiceLeave(name, guildId);
    clients.delete(name);
    voiceSessions.delete(key);
  }
});

test('cancels a queued leave when the account has moved to another room before retry', async () => {
  const { pendingVoiceLeaves, queuePendingVoiceLeave, flushPendingVoiceLeavesForAccount, clearPendingVoiceLeave } = require('../server');
  const suffix = `${Date.now()}-${Math.random()}`;
  const name = `moved-before-leave-${suffix}`;
  const guildId = `guild-${suffix}`;
  const userId = `user-${suffix}`;
  const ws = new EventEmitter();
  let sent = 0;
  const shard = { status: 0, send() { sent += 1; } };
  ws.shards = { first: () => shard };
  const client = new EventEmitter();
  client.user = { id: userId, username: name };
  client.ws = ws;
  client.guilds = { cache: new Map([[guildId, { id: guildId, voiceStates: { cache: new Map([[userId, { id: userId, guildId, channelId: 'room-2' }]]) } }]]) };
  clients.set(name, { client });
  const key = `${name}__${guildId}`;
  queuePendingVoiceLeave(name, guildId, 'room-1');
  try {
    const results = await flushPendingVoiceLeavesForAccount(name);
    assert.deepEqual(results, [{ name, ok: true, cancelled: true, reason: 'Account moved to another room before the queued leave ran' }]);
    assert.equal(sent, 0, 'must not send OP4 after the account moved');
    assert.equal(pendingVoiceLeaves.has(key), false);
  } finally {
    clearPendingVoiceLeave(name, guildId);
    clients.delete(name);
  }
});

test('requires a connected primary voice and initialized UDP socket before video transmission', () => {
  const { primaryVoiceTransportReady } = require('../server');
  const ready = { status: 0, sockets: { udp: { socket: {}, discordAddress: '127.0.0.1', discordPort: 5000, localAddress: '127.0.0.1', localPort: 5001 } } };
  assert.equal(primaryVoiceTransportReady(ready), true);
  assert.equal(primaryVoiceTransportReady({ ...ready, status: 1 }), false);
  assert.equal(primaryVoiceTransportReady({ ...ready, sockets: { udp: { discordAddress: '127.0.0.1', discordPort: 5000, localAddress: '127.0.0.1', localPort: 5001 } } }), false);
});

test('selects primary media only when its media method and requested channel are available', () => {
  const { primaryMediaTransportCheck } = require('../server');
  const camera = { channel: { id: 'room-1' }, playVideo() {} };
  const live = { channel: { id: 'room-1' }, createStreamConnection() {} };
  assert.deepEqual(primaryMediaTransportCheck(camera, 'camera', 'room-1'), { ok: true, method: 'playVideo' });
  assert.equal(primaryMediaTransportCheck(camera, 'go-live', 'room-1').ok, false);
  assert.deepEqual(primaryMediaTransportCheck(live, 'go-live', 'room-1'), { ok: true, method: 'createStreamConnection' });
  assert.equal(primaryMediaTransportCheck(live, 'camera', 'room-2').reason, 'primary-voice-connection-in-another-room');
  assert.equal(primaryMediaTransportCheck(null, 'camera', 'room-1').reason, 'primary-voice-connection-missing');
});

test('restores the historical primary VoiceManager media path as the default', () => {
  const { mediaTransportMode } = require('../server');
  assert.equal(mediaTransportMode, 'primary');
});

test('blocks dedicated media fallback in primary mode even when no VoiceManager connection remains', () => {
  const { dedicatedMediaFallbackAllowed } = require('../server');
  assert.equal(dedicatedMediaFallbackAllowed({ voice: { connection: null } }), false);
  assert.equal(dedicatedMediaFallbackAllowed({ voice: { connection: {} } }), false);
  assert.equal(dedicatedMediaFallbackAllowed({}), false);
});

test('releases the VoiceManager connection before Streamer owns the media handshake', () => {
  const { releasePrimaryVoiceForStreamer } = require('../server');
  let disconnected = 0;
  const connection = { _disconnect() { disconnected += 1; } };
  const client = { voice: { connection } };
  assert.equal(releasePrimaryVoiceForStreamer(client, { account: 'streamer-switch-test' }), true);
  assert.equal(disconnected, 1);
  assert.equal(client.voice.connection, null);
  assert.equal(releasePrimaryVoiceForStreamer(client), false);
});

test('rebuilds a broken camera voice connection through VoiceManager without a competing transport', async () => {
  const { ensurePrimaryVoiceConnectionReady } = require('../server');
  const guildId = 'camera-recovery-guild';
  const channelId = 'camera-recovery-room';
  const userId = 'camera-recovery-user';
  const channel = { id: channelId };
  let oldDisconnects = 0;
  const oldConnection = { status: 1, channel, _disconnect() { oldDisconnects += 1; } };
  const freshConnection = { status: 0, channel, sockets: { udp: { socket: {}, discordAddress: '127.0.0.1', discordPort: 5000, localAddress: '127.0.0.1', localPort: 5001 } } };
  const shard = { status: 0, send() {} };
  const client = {
    user: { id: userId },
    ws: { shards: { first: () => shard } },
    guilds: { cache: new Map([[guildId, {
      id: guildId,
      channels: { cache: new Map([[channelId, channel]]) },
      voiceStates: { cache: new Map([[userId, { id: userId, guildId, channelId }]]) },
    }]]) },
    voice: { connection: oldConnection, async joinChannel(joinedChannel, options) {
      assert.equal(joinedChannel, channel);
      assert.deepEqual(options, { selfMute: true, selfDeaf: false, selfVideo: false });
      this.connection = freshConnection;
      return freshConnection;
    } },
  };
  const result = await ensurePrimaryVoiceConnectionReady(client, guildId, channelId, { selfMute: true });
  assert.equal(result.ok, true);
  assert.equal(result.recovered, true);
  assert.equal(result.connection, freshConnection);
  assert.equal(oldDisconnects, 1);
  assert.equal(client.voice.connection, freshConnection);
});

test('does not accept a voice event that omits requested state flags', async () => {
  const { client } = fakeClient({ confirms: false });
  const pending = sendVoiceOpConfirmed(client, 'guild-1', 'channel-1', { selfMute: true }, 80);
  client.ws.emit('VOICE_STATE_UPDATE', { user_id: 'user-1', guild_id: 'guild-1', channel_id: 'channel-1' });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error, /did not confirm/);
});

test('classifies missing Voice Server Update separately from socket and WebRTC failures', () => {
  assert.deepEqual(voiceFailureHints({ gatewayReady: true, rawVoiceState: 1, rawVoiceServer: 0, hasSession: false, hasVoiceToken: false, voiceSocketStarted: false, voiceSocketOpen: false, webRtcReady: false, voiceEventGuildMismatch: 0, voiceEventChannelMismatch: 0, targetValidation: { ok: true } }), ['no-matching-voice-server-dispatch', 'voice-server-update-missing-or-filtered']);
  assert.deepEqual(voiceFailureHints({ gatewayReady: true, rawVoiceState: 1, rawVoiceServer: 1, hasSession: true, hasVoiceToken: true, voiceSocketStarted: true, voiceSocketOpen: false, webRtcReady: false, voiceEndpoint: null, voiceEventGuildMismatch: 1, voiceEventChannelMismatch: 1, targetValidation: { ok: false } }), ['voice-server-dispatch-without-endpoint', 'voice-event-guild-mismatch', 'voice-event-channel-mismatch', 'target-channel-validation-failed', 'voice-socket-open-failed']);
});

test('filters Streamer voice events to the requested guild and channel', () => {
  const { EventEmitter } = require('node:events');
  const streamer = { _gatewayEmitter: new EventEmitter() };
  const received = [];
  streamer._gatewayEmitter.on('VOICE_STATE_UPDATE', (data) => received.push(data));
  assert.equal(installVoiceEventFilter(streamer, 'user-1', 'guild-1', 'channel-1'), true);
  streamer._gatewayEmitter.emit('VOICE_STATE_UPDATE', { user_id: 'user-1', guild_id: 'other-guild', channel_id: 'channel-1', session_id: 'wrong' });
  streamer._gatewayEmitter.emit('VOICE_STATE_UPDATE', { user_id: 'user-1', guild_id: 'guild-1', channel_id: 'other-channel', session_id: 'wrong' });
  streamer._gatewayEmitter.emit('VOICE_STATE_UPDATE', { user_id: 'user-1', guild_id: 'guild-1', channel_id: 'channel-1', session_id: 'right' });
  assert.deepEqual(received.map((item) => item.session_id), ['right']);
});

test('re-targets an existing Streamer event filter for the next account', () => {
  const streamer = { _gatewayEmitter: new EventEmitter() };
  const received = [];
  streamer._gatewayEmitter.on('VOICE_STATE_UPDATE', (data) => received.push(data.session_id));
  assert.equal(installVoiceEventFilter(streamer, 'user-1', 'guild-1', 'channel-1'), true);
  assert.equal(installVoiceEventFilter(streamer, 'user-2', 'guild-2', 'channel-2'), true);
  streamer._gatewayEmitter.emit('VOICE_STATE_UPDATE', { user_id: 'user-1', guild_id: 'guild-1', channel_id: 'channel-1', session_id: 'old' });
  streamer._gatewayEmitter.emit('VOICE_STATE_UPDATE', { user_id: 'user-2', guild_id: 'guild-2', channel_id: 'channel-2', session_id: 'new' });
  assert.deepEqual(received, ['new']);
});

test('does not treat a cached voice session as a canonical VoiceManager connection', () => {
  const connection = { channel: { id: 'channel-live' } };
  assert.equal(voiceConnectionChannelId(connection), 'channel-live');
  assert.equal(voiceConnectionChannelId(null), null);
});

test('starts primary media before waiting for Discord stream signaling', async () => {
  const order = [];
  let resolveSignaling;
  const signaling = new Promise((resolve) => { resolveSignaling = resolve; });
  const connection = {
    playVideo: () => {
      order.push('playVideo');
      setImmediate(() => { order.push('discord-signaling'); resolveSignaling(); });
      return { id: 'dispatcher' };
    },
  };
  const dispatcher = await playPrimaryMediaAndWait(connection, {}, signaling);
  assert.deepEqual(order, ['playVideo', 'discord-signaling']);
  assert.deepEqual(dispatcher, { id: 'dispatcher' });
});

test('cleans a half-open primary stream connection without crashing on a delayed websocket error', async () => {
  let disconnected = 0;
  const streamConnection = new EventEmitter();
  streamConnection.disconnect = () => {
    disconnected += 1;
    setImmediate(() => streamConnection.emit('error', new Error('WebSocket was closed before the connection was established')));
  };
  const connection = { streamConnection };
  assert.equal(cleanupPrimaryStreamAttempt(connection, streamConnection), true);
  assert.equal(disconnected, 1);
  assert.equal(connection.streamConnection, null);
  assert.equal(cleanupPrimaryStreamAttempt(connection, null), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(streamConnection.listenerCount('error'), 1);
});

test('destroys a primary dispatcher when media start is cancelled during signaling', async () => {
  let resolveSignaling;
  const signaling = new Promise((resolve) => { resolveSignaling = resolve; });
  let destroyed = 0;
  const pending = playPrimaryMediaAndWait({ playVideo: () => ({ destroy: () => { destroyed += 1; } }) }, {}, signaling, () => false);
  resolveSignaling();
  await assert.rejects(pending, /cancelled by a newer account operation/);
  assert.equal(destroyed, 1);
});

test('supersedes operations for the whole account, even across guilds', () => {
  const first = beginAccountOperation('account-scope', 'guild-a', 'media');
  const second = beginAccountOperation('account-scope', 'guild-b', 'move');
  assert.equal(operationKey('account-scope', 'guild-a'), operationKey('account-scope', 'guild-b'));
  assert.equal(operationIsCurrent(first), false);
  assert.equal(operationIsCurrent(second), true);
  endAccountOperation(second);
});

test('isolates bulk voice control from accounts managed by rotation in the same guild', () => {
  const taskId = 'test-rotation-isolation';
  rotations.set(taskId, { id: taskId, guildId: 'guild-1', accounts: ['rotating-account'] });
  try {
    assert.deepEqual([...rotationControlledAccounts('guild-1')], ['rotating-account']);
    assert.deepEqual([...rotationControlledAccounts('guild-2')], []);
  } finally {
    rotations.delete(taskId);
  }
});

test('detects duplicate task ownership and supersedes stale account operations', () => {
  const taskId = 'test-duplicate-rotation';
  rotations.set(taskId, { id: taskId, guildId: 'guild-1', accounts: ['account-a'] });
  try {
    assert.deepEqual(taskConflict(['account-a', 'account-b'], 'guild-1', 'rotation'), [{ id: taskId, accounts: ['account-a'] }]);
    const first = beginAccountOperation('account-a', 'guild-1', 'state');
    const second = beginAccountOperation('account-a', 'guild-1', 'move');
    assert.equal(operationIsCurrent(first), false);
    assert.equal(operationIsCurrent(second), true);
    endAccountOperation(second);
  } finally {
    rotations.delete(taskId);
  }
});

test('filters accounts already owned by another live task', () => {
  const rotationId = 'candidate-rotation';
  const cycleId = 'candidate-cycle';
  rotations.set(rotationId, { id: rotationId, guildId: 'guild-candidates', accounts: ['account-busy'] });
  stateCycles.set(cycleId, { id: cycleId, guildId: 'guild-candidates', accounts: ['account-cycle-busy'] });
  try {
    assert.equal(taskHasAccountElsewhere('account-busy', 'guild-candidates', 'rotation', 'new-task'), true);
    assert.equal(taskHasAccountElsewhere('account-free', 'guild-candidates', 'rotation', 'new-task'), false);
    assert.equal(taskHasAccountElsewhere('account-cycle-busy', 'guild-candidates', 'cycle', 'new-task'), true);
    assert.equal(taskHasAccountElsewhere('account-cycle-busy', 'guild-candidates', 'rotation', 'new-task'), false);
    assert.equal(taskHasAccountElsewhere('account-busy', 'guild-candidates', 'rotation', rotationId), false);
  } finally {
    rotations.delete(rotationId);
    stateCycles.delete(cycleId);
  }
});

test('parses rot room IDs separated by spaces, commas, Arabic commas, pipes, or Discord channel mentions', () => {
  const ids = ['123456789012345678', '234567890123456789', '345678901234567890'];
  assert.deepEqual(parseRotationChannelIds(`${ids[0]} ${ids[1]}, <#${ids[2]}>`), { ok: true, ids });
  assert.deepEqual(parseRotationChannelIds(`${ids[0]}،${ids[1]}|${ids[2]}`), { ok: true, ids });
  assert.equal(parseRotationChannelIds(`${ids[0]} ${ids[0]}`).ok, false);
  assert.equal(parseRotationChannelIds(`${ids[0]} nope ${ids[1]}`).ok, false);
});

test('rotation resume selects the room after the last confirmed target when off removed the session', () => {
  const { voiceSessions, rotationResumeChannel } = require('../server');
  const name = `rotation-resume-${Date.now()}`;
  const guildId = `rotation-resume-guild-${Date.now()}`;
  const task = { guildId, channels: ['room-a', 'room-b', 'room-c'], accountTargets: { [name]: 'room-a' } };
  try {
    assert.equal(rotationResumeChannel(name, task), 'room-b');
    voiceSessions.set(`${name}__${guildId}`, { name, guildId, channelId: 'room-c' });
    assert.equal(rotationResumeChannel(name, task), 'room-a');
    assert.notEqual(rotationResumeChannel(name, { ...task, randomOrder: true }), 'room-c');
  } finally {
    voiceSessions.delete(`${name}__${guildId}`);
  }
});

test('automation task conflicts are global by task type, not limited to the selected guild', () => {
  const taskId = 'global-conflict-rotation';
  rotations.set(taskId, { id: taskId, type: 'rotation', active: true, guildId: 'guild-old', accounts: ['rot-global-account'] });
  try {
    assert.deepEqual(taskConflict(['rot-global-account'], 'guild-new', 'rotation'), [{ id: taskId, accounts: ['rot-global-account'] }]);
    assert.deepEqual(taskConflict(['rot-global-account'], 'guild-new', 'cycle'), []);
  } finally {
    rotations.delete(taskId);
  }
});

test('removing an account from old automation tasks preserves peers and deletes emptied task timers', () => {
  const rotationId = 'remove-old-rotation';
  const cycleId = 'remove-old-cycle';
  const rotationTimer = setInterval(() => {}, 60_000);
  const cycleTimer = setTimeout(() => {}, 60_000);
  const rotation = { id: rotationId, active: true, guildId: 'guild-old', accounts: ['rot-replaced', 'rot-peer'], pausedAccounts: ['rot-replaced'], accountTargets: { 'rot-replaced': 'room-old', 'rot-peer': 'room-peer' }, accountStatus: { 'rot-replaced': { ok: false }, 'rot-peer': { ok: true } }, timer: rotationTimer };
  const cycle = { id: cycleId, active: true, guildId: 'guild-old', accounts: ['rot-replaced'], pausedAccounts: [], accountStateIdx: { 'rot-replaced': 2 }, stateHistory: { 'rot-replaced': [0, 2] }, timer: cycleTimer };
  rotations.set(rotationId, rotation);
  stateCycles.set(cycleId, cycle);
  try {
    assert.equal(removeAccountFromAutomationTasks('rot-replaced'), true);
    assert.deepEqual(rotation.accounts, ['rot-peer']);
    assert.deepEqual(rotation.pausedAccounts, []);
    assert.deepEqual(rotation.accountTargets, { 'rot-peer': 'room-peer' });
    assert.equal(rotation.accountStatus['rot-replaced'], undefined);
    assert.equal(rotations.has(rotationId), true);
    assert.equal(stateCycles.has(cycleId), false);
    assert.equal(removeAccountFromAutomationTasks('rot-replaced'), false);
  } finally {
    clearInterval(rotationTimer);
    clearTimeout(cycleTimer);
    rotations.delete(rotationId);
    stateCycles.delete(cycleId);
  }
});

test('same-kind replacement preserves a paused task of the other automation kind', () => {
  const rotationId = 'same-kind-replace-room';
  const cycleId = 'same-kind-replace-cycle';
  const rotation = { id: rotationId, active: true, guildId: 'guild-a', accounts: ['replace-one', 'room-peer'], pausedAccounts: ['replace-one'], accountTargets: { 'replace-one': 'room-a' } };
  const cycle = { id: cycleId, active: true, guildId: 'guild-a', accounts: ['replace-one'], pausedAccounts: ['replace-one'], stateHistory: { 'replace-one': [0, 1] }, accountStateIdx: { 'replace-one': 1 } };
  rotations.set(rotationId, rotation);
  stateCycles.set(cycleId, cycle);
  try {
    assert.equal(removeAccountFromAutomationTasks('replace-one', ['rotation']), true);
    assert.deepEqual(rotation.accounts, ['room-peer']);
    assert.deepEqual(rotation.pausedAccounts, []);
    assert.deepEqual(cycle.accounts, ['replace-one']);
    assert.deepEqual(cycle.pausedAccounts, ['replace-one']);
    assert.deepEqual(cycle.stateHistory['replace-one'], [0, 1]);
  } finally {
    rotations.delete(rotationId);
    stateCycles.delete(cycleId);
  }
});

test('continues Playing when the optional follow-up message cannot be sent', async () => {
  const account = 'playing-message-failure';
  const message = {
    id: 'message-1',
    createdTimestamp: Date.now(),
    components: [{ components: [{ type: 2, customId: 'button-1', label: 'Join' }] }],
    clickButton: async () => {},
  };
  const channel = {
    messages: { fetch: async () => new Map([[message.id, message]]) },
    send: async () => { throw new Error('temporary send failure'); },
  };
  clients.set(account, { client: { channels: { fetch: async () => channel } } });
  const session = { account, channelId: 'text-1', steps: [{ button: 'Join', phrase: 'hello' }], currentIndex: 0 };
  try {
    const result = await sendPlayingPhrase(session);
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    assert.equal(result.messageFailed, true);
    assert.equal(session.currentIndex, 0);
  } finally {
    clients.delete(account);
  }
});

test('captures Invalid Form Body from the component REST request and skips the rejected button', async () => {
  const account = 'playing-invalid-component';
  const { EventEmitter } = require('node:events');
  const eventClient = new EventEmitter();
  eventClient.incrementMaxListeners = () => {};
  eventClient.decrementMaxListeners = () => {};
  eventClient.sessionId = 'session';
  eventClient.api = { interactions: { post: async () => { const error = new Error('DiscordAPIError[50035]: Invalid Form Body'); error.code = 50035; throw error; } } };
  const message = {
    id: 'invalid-component-message',
    createdTimestamp: Date.now(),
    guildId: 'guild',
    channelId: 'text-invalid',
    applicationId: 'application',
    author: { id: 'application' },
    flags: { bitfield: 0 },
    client: eventClient,
    components: [{ components: [{ type: 2, customId: 'stale-button', label: 'Join' }] }],
    resolveComponent: (customId) => customId === 'stale-button' ? { type: 'BUTTON', customId, disabled: false } : null,
    clickButton: () => { throw new Error('fallback must not be used'); },
  };
  const channel = { messages: { fetch: async () => new Map([[message.id, message]]) } };
  clients.set(account, { client: { channels: { fetch: async () => channel } } });
  const session = { account, channelId: 'text-invalid', steps: [{ button: 'Join' }], currentIndex: 0 };
  try {
    const result = await sendPlayingPhrase(session);
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    assert.equal(result.clickFailed, true);
    assert.match(result.error, /Invalid Form Body/);
    assert.equal(session.lastAction.clickFailed, true);
    assert.equal(eventClient.listenerCount('messageCreate'), 1, 'waiter is consumed safely and expires without an unhandled rejection');
  } finally {
    clients.delete(account);
  }
});

test('uses the current step and exact button label when several buttons are present', async () => {
  const account = 'playing-exact-button';
  const sent = [];
  const messages = [
    { id: 'message-many-buttons', createdTimestamp: Date.now(), components: [{ components: [{ type: 2, customId: 'join', label: 'Join' }, { type: 2, customId: 'join-now', label: 'Join now' }] }], clickButton: async () => {} },
  ];
  const channel = {
    messages: { fetch: async () => new Map(messages.map((message) => [message.id, message])) },
    send: async (phrase) => { sent.push(phrase); },
  };
  clients.set(account, { client: { channels: { fetch: async () => channel } } });
  const session = { account, channelId: 'text-2', steps: [{ button: 'Join', phrase: 'first' }, { button: 'Join now', phrase: 'second' }], currentIndex: 0 };
  try {
    const first = await sendPlayingPhrase(session);
    await new Promise((resolve) => setTimeout(resolve, 2600));
    const second = await sendPlayingPhrase(session);
    assert.equal(first.button, 'Join');
    assert.equal(second.button, 'Join now');
    assert.deepEqual(sent, ['first', 'second']);
  } finally {
    clients.delete(account);
  }
});

test('treats any configured label as an exact target instead of selecting any button', async () => {
  const account = 'playing-explicit-label';
  const clicked = [];
  const message = {
    id: 'message-explicit-label',
    createdTimestamp: Date.now(),
    components: [{ components: [
      { type: 2, customId: 'other', label: 'Ahmed.' },
      { type: 2, customId: 'explicit', label: '🎲 اختيار' },
    ] }],
    clickButton: async (customId) => { clicked.push(customId); },
  };
  const channel = {
    messages: { fetch: async () => new Map([[message.id, message]]) },
    send: async () => {},
  };
  clients.set(account, { client: { channels: { fetch: async () => channel } } });
  try {
    const result = await sendPlayingPhrase({ account, channelId: 'text-3', steps: [{ button: 'اختيار', phrase: '' }], currentIndex: 0 });
    assert.equal(result.button, 'اختيار');
    assert.deepEqual(clicked, ['explicit']);
  } finally {
    clients.delete(account);
  }
});

test('stopping a Playing session invalidates its pending run', () => {
  const account = 'playing-stop-token';
  const timer = setTimeout(() => {}, 10000);
  playingSessions.set(account, { account, active: true, status: 'running', runToken: 4, timer });
  try {
    assert.equal(stopPlayingSession(account, 'test'), true);
    const session = playingSessions.get(account);
    assert.equal(session.active, false);
    assert.equal(session.status, 'stopped');
    assert.equal(session.runToken, 5);
    assert.equal(session.timer, null);
  } finally {
    playingSessions.delete(account);
  }
});

test('stop prevents an in-flight Playing interaction from continuing or scheduling duplicate clicks', async () => {
  const account = 'playing-stop-inflight';
  const eventClient = new EventEmitter();
  eventClient.incrementMaxListeners = () => {};
  eventClient.decrementMaxListeners = () => {};
  eventClient.sessionId = 'session';
  let releasePost;
  let signalPostStarted;
  const postStarted = new Promise((resolve) => { signalPostStarted = resolve; });
  let postCount = 0;
  let sentPhrase = false;
  eventClient.api = { interactions: { post: ({ data }) => {
    postCount += 1;
    signalPostStarted(data.nonce);
    return new Promise((resolve) => { releasePost = () => { eventClient.emit('messageCreate', { nonce: data.nonce }); resolve(); }; });
  } } };
  const message = {
    id: 'inflight-message', createdTimestamp: Date.now(), guildId: 'guild', channelId: 'text-inflight',
    applicationId: 'application', author: { id: 'application' }, flags: { bitfield: 0 }, client: eventClient,
    components: [{ components: [{ type: 2, customId: 'join', label: 'Join' }] }],
    resolveComponent: (customId) => ({ type: 'BUTTON', customId, disabled: false }),
  };
  const channel = {
    messages: { fetch: async () => new Map([[message.id, message]]) },
    send: async () => { sentPhrase = true; },
  };
  const session = { account, channelId: 'text-inflight', steps: [{ button: 'Join', phrase: 'should-not-send' }], intervalMs: 10, active: true, status: 'running', timer: null, currentIndex: 0, runToken: 1 };
  const saved = playingSessions.get(account);
  playingSessions.set(account, session);
  clients.set(account, { client: { channels: { fetch: async () => channel } } });
  try {
    schedulePlaying(session, 0);
    schedulePlaying(session, 0);
    const nonce = await postStarted;
    assert.equal(postCount, 1, 'duplicate scheduling must not dispatch concurrent clicks');
    assert.equal(stopPlayingSession(account, 'test-stop-inflight'), true);
    releasePost();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(session.active, false);
    assert.equal(session.timer, null);
    assert.equal(postCount, 1, `only the already-submitted request ${nonce} may complete`);
    assert.equal(sentPhrase, false, 'stopped session must not continue to the follow-up action');
    assert.equal(session.currentIndex, 0);
  } finally {
    clearTimeout(session.timer);
    playingSessions.delete(account);
    if (saved) playingSessions.set(account, saved);
    clients.delete(account);
  }
});

test('starts all saved Playing sessions and does not duplicate active timers', () => {
  const saved = [...playingSessions.entries()];
  playingSessions.clear();
  const first = { account: 'bulk-start-1', channelId: 'text-1', steps: [{ button: 'Join' }], intervalMs: 60000, active: false, status: 'saved', timer: null };
  const second = { account: 'bulk-start-2', channelId: 'text-2', steps: [{ button: 'Join' }], intervalMs: 60000, active: true, status: 'running', timer: null };
  playingSessions.set(first.account, first);
  playingSessions.set(second.account, second);
  try {
    const result = startAllPlayingSessions('test');
    assert.equal(result.started, 1);
    assert.equal(result.alreadyActive, 1);
    assert.equal(first.active, true);
    assert.equal(second.active, true);
    clearTimeout(first.timer);
  } finally {
    playingSessions.delete(first.account);
    playingSessions.delete(second.account);
    for (const [account, session] of saved) playingSessions.set(account, session);
  }
});

test('adds a connected account to an active Playing session and starts it immediately', async () => {
  const source = 'playing-add-source';
  const added = 'playing-add-target';
  const savedSessions = [...playingSessions.entries()];
  const savedClients = [...clients.entries()];
  playingSessions.clear();
  clients.clear();
  const channel = { messages: { fetch: async () => new Map() } };
  clients.set(source, { client: { channels: { fetch: async () => channel } } });
  clients.set(added, { client: { channels: { fetch: async () => channel } } });
  playingSessions.set(source, { account: source, channelId: 'text-add', steps: [{ button: 'Join' }], intervalMs: 60000, active: true, status: 'running', runToken: 3, timer: null });
  try {
    const result = await addPlayingAccounts(source, [added]);
    assert.equal(result.added, 1);
    assert.equal(playingSessions.get(added).active, true);
    clearTimeout(playingSessions.get(added).timer);
  } finally {
    for (const session of playingSessions.values()) clearTimeout(session.timer);
    playingSessions.clear();
    for (const [account, entry] of savedClients) clients.set(account, entry);
    for (const [account, session] of savedSessions) playingSessions.set(account, session);
  }
});

test('stops every saved Playing session', () => {
  const saved = [...playingSessions.entries()];
  playingSessions.clear();
  const accounts = ['bulk-stop-1', 'bulk-stop-2'];
  for (const account of accounts) playingSessions.set(account, { account, active: true, status: 'running', timer: setTimeout(() => {}, 10000) });
  try {
    const result = stopAllPlayingSessions('test');
    assert.equal(result.stopped, 2);
    for (const account of accounts) assert.equal(playingSessions.get(account).active, false);
  } finally {
    for (const account of accounts) playingSessions.delete(account);
    for (const [account, session] of saved) playingSessions.set(account, session);
  }
});

test('Discord start and stop commands control every Playing session with one reaction', async () => {
  const previousOwners = process.env.DISCORD_COMMAND_OWNERS;
  process.env.DISCORD_COMMAND_OWNERS = 'owner-1, owner-2';
  const saved = [...playingSessions.entries()];
  playingSessions.clear();
  const sessions = ['discord-command-1', 'discord-command-2'].map((account) => ({ account, channelId: 'text', steps: [{ button: 'Join' }], intervalMs: 60000, active: false, status: 'saved', timer: null }));
  sessions.forEach((session) => playingSessions.set(session.account, session));
  const reacted = [];
  let reactionAttempts = 0;
  const channel = {};
  const client = { user: { id: 'owner-1' } };
  try {
    assert.equal(await handlePlayingDiscordCommand(client, { id: 'command-start', content: 'start', author: { id: 'owner-1' }, channel, react: async (emoji) => {
      reactionAttempts += 1;
      if (reactionAttempts === 1) { const error = new Error('temporary network reset'); error.code = 'ECONNRESET'; throw error; }
      reacted.push(emoji);
    } }), true);
    assert.deepEqual(sessions.map((session) => session.active), [true, true]);
    assert.deepEqual(reacted, ['⏳', '✅']);
    assert.equal(reactionAttempts, 3);
    assert.equal(await handlePlayingDiscordCommand(client, { id: 'command-stop', content: 'stop', author: { id: 'owner-1' }, channel, react: async (emoji) => reacted.push(emoji) }), true);
    assert.deepEqual(sessions.map((session) => session.active), [false, false]);
    assert.deepEqual(reacted, ['⏳', '✅', '⏳', '✅']);
    assert.equal(await handlePlayingDiscordCommand(client, { id: 'command-stop', content: 'stop', author: { id: 'owner-1' }, channel, react: async (emoji) => reacted.push(emoji) }), false);
    assert.deepEqual(reacted, ['⏳', '✅', '⏳', '✅']);
    assert.equal(await handlePlayingDiscordCommand(client, { id: 'command-unauthorized', content: 'start', author: { id: 'not-an-owner' }, channel, react: async (emoji) => reacted.push(emoji) }), false);
    assert.deepEqual(reacted, ['⏳', '✅', '⏳', '✅']);
    sessions.forEach((session) => clearTimeout(session.timer));
  } finally {
    sessions.forEach((session) => playingSessions.delete(session.account));
    for (const [account, session] of saved) playingSessions.set(account, session);
    if (previousOwners === undefined) delete process.env.DISCORD_COMMAND_OWNERS;
    else process.env.DISCORD_COMMAND_OWNERS = previousOwners;
  }
});

test('Discord command replaces its temporary processing reaction with the final result', async () => {
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const account = 'command-ack-test';
  const client = { user: { id: 'command-ack-user' } };
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client });
  const sequence = [];
  try {
    assert.equal(await handlePlayingDiscordCommand(client, {
      id: 'command-ack-replace', content: '!off', author: { id: client.user.id }, channel: {},
      react: async (emoji) => {
        sequence.push(`add:${emoji}`);
        if (emoji === '⏳') return { users: { remove: async (user) => sequence.push(`remove:${user.id}`) } };
      },
    }), true);
    assert.deepEqual(sequence, ['add:⏳', 'remove:command-ack-user', 'add:✅']);
  } finally {
    clients.delete(account);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord on/off commands control only the rotation of the connected account that wrote them', async () => {
  const previousOwners = process.env.DISCORD_COMMAND_OWNERS;
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const taskId = 'discord-rotation-pause-resume';
  const accountA = 'rotation account a';
  const accountB = 'rotation account b';
  const { voiceSessions } = require('../server');
  const userId = 'discord-account-a';
  const guild = {
    id: 'guild-x',
    channels: { cache: new Map(['room-1', 'room-2'].map((id) => [id, { id, type: 2, userLimit: 0, members: { size: 0 }, permissionsFor: () => ({ has: () => true }) }])) },
    voiceStates: { cache: new Map([[userId, { id: userId, guildId: 'guild-x', channelId: 'room-1', selfMute: false, selfDeaf: false }]]) },
    members: { me: {} },
  };
  const ws = new EventEmitter();
  const clientA = new EventEmitter();
  clientA.user = { id: userId };
  clientA.guilds = { cache: new Map([['guild-x', guild]]) };
  clientA.voice = { connection: { channel: { id: 'room-1', guild }, status: 0 } };
  const shard = {
    status: 0,
    send(payload) {
      const state = { id: userId, guildId: 'guild-x', channelId: payload.d.channel_id, selfMute: payload.d.self_mute, selfDeaf: payload.d.self_deaf, selfVideo: payload.d.self_video, selfStream: payload.d.self_stream };
      guild.voiceStates.cache.set(userId, state);
      clientA.voice.connection = state.channelId ? { channel: { id: state.channelId, guild }, status: 0 } : null;
      ws.emit('VOICE_STATE_UPDATE', { d: { user_id: userId, guild_id: 'guild-x', channel_id: state.channelId, self_mute: state.selfMute, self_deaf: state.selfDeaf, self_video: state.selfVideo, self_stream: state.selfStream } });
    },
  };
  ws.shards = { first: () => shard };
  clientA.ws = ws;
  const clientB = { user: { id: 'discord-account-b' } };
  const task = { id: taskId, type: 'rotation', active: true, running: true, guildId: 'guild-x', channels: ['room-1', 'room-2'], accounts: [accountA, accountB], pausedAccounts: [], accountTargets: { [accountA]: 'room-1', [accountB]: 'room-2' }, accountStatus: {}, lastResults: [] };
  const cycleId = 'discord-state-cycle-pause-resume';
  const cycle = { id: cycleId, type: 'cycle', active: true, running: true, guildId: 'guild-x', accounts: [accountA], pausedAccounts: [], states: [{ selfMute: true }, { selfMute: false }], accountStateIdx: { [accountA]: 1 }, stateHistory: { [accountA]: [0, 1] } };
  process.env.DISCORD_COMMAND_OWNERS = '';
  process.env.DISCORD_COMMAND_CHANNEL_ID = 'commands';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(accountA, { client: clientA });
  clients.set(accountB, { client: clientB });
  rotations.set(taskId, task);
  stateCycles.set(cycleId, cycle);
  const reacted = [];
  const invoke = (listener, id, content, authorId) => handlePlayingDiscordCommand(listener, { id, content, channel: { id: 'commands' }, author: { id: authorId }, react: async (emoji) => reacted.push(emoji) });
  try {
    // Another connected account hearing the same message cannot control account A.
    assert.equal(await invoke(clientB, 'rotation-wrong-account', '!off', 'discord-account-a'), false);
    assert.deepEqual(task.pausedAccounts, []);
    assert.equal(await invoke(clientA, 'rotation-off', '!off', 'discord-account-a'), true);
    assert.deepEqual(task.pausedAccounts, [accountA]);
    assert.deepEqual(cycle.pausedAccounts, [accountA]);
    // The prefix is optional by design; both prefixed and bare forms work.
    assert.equal(await invoke(clientA, 'rotation-off-again', 'off', 'discord-account-a'), true);
    assert.deepEqual(task.pausedAccounts, [accountA]);
    assert.deepEqual(cycle.pausedAccounts, [accountA]);
    assert.equal(isAccountManagedByActiveStateCycle(accountA, 'guild-x'), false);
    assert.deepEqual(task.accounts, [accountA, accountB]);
    assert.equal(task.accountTargets[accountA], 'room-1');
    task.running = false;
    assert.equal(await invoke(clientA, 'rotation-on', '!on', 'discord-account-a'), true);
    assert.deepEqual(task.pausedAccounts, []);
    assert.deepEqual(cycle.pausedAccounts, []);
    assert.equal(await invoke(clientA, 'rotation-on-again', '!on', 'discord-account-a'), true);
    assert.deepEqual(task.pausedAccounts, []);
    assert.deepEqual(cycle.pausedAccounts, []);
    assert.equal(isAccountManagedByActiveStateCycle(accountA, 'guild-x'), true);
    assert.deepEqual(cycle.accountStateIdx, { [accountA]: 1 });
    assert.deepEqual(cycle.stateHistory, { [accountA]: [0, 1] });
    assert.deepEqual(task.accounts, [accountA, accountB]);
    assert.deepEqual(reacted, ['⏳', '✅', '⏳', '✅', '⏳', '✅', '⏳', '✅']);
  } finally {
    rotations.delete(taskId);
    stateCycles.delete(cycleId);
    voiceSessions.delete(`${accountA}__guild-x`);
    clients.delete(accountA); clients.delete(accountB);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousOwners === undefined) delete process.env.DISCORD_COMMAND_OWNERS; else process.env.DISCORD_COMMAND_OWNERS = previousOwners;
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord off pauses and disconnects a state-only task, while on rejoins its saved room', async () => {
  const { voiceSessions, pendingVoiceLeaves, clearPendingVoiceLeave } = require('../server');
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const account = `off-leave-resume-${Date.now()}`;
  const guildId = `off-leave-guild-${Date.now()}`;
  const userId = `off-leave-user-${Date.now()}`;
  const roomId = `off-leave-room-${Date.now()}`;
  const cycleId = `off-leave-cycle-${Date.now()}`;
  const ws = new EventEmitter();
  const guild = {
    id: guildId,
    channels: { cache: new Map([[roomId, { id: roomId, type: 2, userLimit: 0, members: { size: 0 }, permissionsFor: () => ({ has: () => true }) }]]) },
    voiceStates: { cache: new Map() },
    members: { me: {} },
  };
  let client;
  const sent = [];
  const shard = {
    status: 0,
    send(payload) {
      sent.push(payload.d);
      const update = { user_id: userId, guild_id: guildId, channel_id: payload.d.channel_id, self_mute: payload.d.self_mute, self_deaf: payload.d.self_deaf, self_video: payload.d.self_video, self_stream: payload.d.self_stream };
      guild.voiceStates.cache.set(userId, { id: userId, guildId, channelId: payload.d.channel_id, selfMute: payload.d.self_mute, selfDeaf: payload.d.self_deaf, selfVideo: payload.d.self_video, selfStream: payload.d.self_stream });
      client.voice.connection = payload.d.channel_id ? { channel: { id: payload.d.channel_id, guild }, status: 0 } : null;
      ws.emit('VOICE_STATE_UPDATE', { d: update });
    },
  };
  ws.shards = { first: () => shard };
  client = new EventEmitter();
  client.user = { id: userId };
  client.ws = ws;
  client.guilds = { cache: new Map([[guildId, guild]]) };
  client.voice = { connection: { channel: { id: roomId, guild }, status: 0 } };
  guild.voiceStates.cache.set(userId, { id: userId, guildId, channelId: roomId, selfMute: true, selfDeaf: false, selfVideo: false, selfStream: false });
  const cycle = { id: cycleId, type: 'cycle', active: true, running: false, guildId, accounts: [account], pausedAccounts: [], accountPauseState: { [account]: false }, states: [{ selfMute: false }, { selfMute: true }], stateHistory: { [account]: [0] } };
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client });
  stateCycles.set(cycleId, cycle);
  voiceSessions.set(`${account}__${guildId}`, { name: account, guildId, channelId: roomId, selfMute: true, selfDeaf: false, selfVideo: false, selfStream: false });
  const reacted = [];
  const invoke = (id, content) => handlePlayingDiscordCommand(client, { id, content, author: { id: userId }, channel: {}, react: async (emoji) => reacted.push(emoji) });
  try {
    const offCommand = invoke('off-leave-command', '!off');
    const onCommand = invoke('on-rejoin-command', '!on');
    assert.deepEqual(await Promise.all([offCommand, onCommand]), [true, true]);
    assert.deepEqual(cycle.pausedAccounts, []);
    assert.equal(guild.voiceStates.cache.get(userId).channelId, roomId);
    assert.equal(client.voice.connection.channel.id, roomId);
    assert.deepEqual(sent.map((payload) => payload.channel_id), [null, roomId]);
    assert.deepEqual(reacted, ['⏳', '⏳', '✅', '✅']);
  } finally {
    stateCycles.delete(cycleId);
    clients.delete(account);
    voiceSessions.delete(`${account}__${guildId}`);
    clearPendingVoiceLeave(account, guildId);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord off pauses every task even with ambiguous room rotations, while on rejects ambiguous rotations', async () => {
  const previousOwners = process.env.DISCORD_COMMAND_OWNERS;
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const account = 'rotation-cmd-account';
  const accountClient = { user: { id: 'rotation-self-id' } };
  const firstId = 'discord-rotation-task-a';
  const secondId = 'discord-rotation-task-b';
  const first = { id: firstId, active: true, guildId: 'guild-x', accounts: [account], pausedAccounts: [] };
  const second = { id: secondId, active: true, guildId: 'guild-y', accounts: [account], pausedAccounts: [] };
  const firstCycleId = 'discord-cycle-task-a';
  const secondCycleId = 'discord-cycle-task-b';
  const firstCycle = { id: firstCycleId, type: 'cycle', active: true, guildId: 'guild-x', accounts: [account], pausedAccounts: [], states: [{ selfMute: false }, { selfMute: true }] };
  const secondCycle = { id: secondCycleId, type: 'cycle', active: true, guildId: 'guild-y', accounts: [account], pausedAccounts: [], states: [{ selfMute: false }, { selfMute: true }] };
  process.env.DISCORD_COMMAND_OWNERS = '';
  process.env.DISCORD_COMMAND_CHANNEL_ID = 'commands';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client: accountClient });
  const reacted = [];
  const invoke = (id, content, channelId = 'commands') => handlePlayingDiscordCommand(accountClient, { id, content, channel: { id: channelId }, author: { id: 'rotation-self-id' }, react: async (emoji) => reacted.push(emoji) });
  try {
    assert.equal(await invoke('discord-rotation-no-task', '!off'), true);
    assert.deepEqual(reacted, ['⏳', '✅']);
    rotations.set(firstId, first);
    rotations.set(secondId, second);
    stateCycles.set(firstCycleId, firstCycle);
    stateCycles.set(secondCycleId, secondCycle);
    assert.equal(await invoke('discord-rotation-all-off', '!off'), true);
    assert.equal(await invoke('discord-rotation-wrong-channel', '!off', 'other-channel'), false);
    assert.deepEqual(first.pausedAccounts, [account]);
    assert.deepEqual(second.pausedAccounts, [account]);
    assert.deepEqual(firstCycle.pausedAccounts, [account]);
    assert.deepEqual(secondCycle.pausedAccounts, [account]);
    assert.deepEqual(reacted, ['⏳', '✅', '⏳', '✅']);
    assert.equal(await invoke('discord-rotation-on-ambiguous', '!on'), true);
    assert.deepEqual(first.pausedAccounts, [account]);
    assert.deepEqual(second.pausedAccounts, [account]);
    assert.deepEqual(reacted, ['⏳', '✅', '⏳', '✅', '⏳', '❌']);
  } finally {
    rotations.delete(firstId); rotations.delete(secondId);
    stateCycles.delete(firstCycleId); stateCycles.delete(secondCycleId);
    clients.delete(account);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousOwners === undefined) delete process.env.DISCORD_COMMAND_OWNERS; else process.env.DISCORD_COMMAND_OWNERS = previousOwners;
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord on is idempotent for an already-running rotation and state cycle', async () => {
  const previousOwners = process.env.DISCORD_COMMAND_OWNERS;
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const account = 'rotation-already-on';
  const guild = { id: 'guild-x', channels: { cache: new Map([['room-1', { id: 'room-1', type: 2 }]]) }, voiceStates: { cache: new Map([['rotation-already-on-user', { channelId: 'room-1' }]]) } };
  const client = { user: { id: 'rotation-already-on-user' }, guilds: { cache: new Map([['guild-x', guild]]) } };
  const rotationId = 'rotation-already-on-task';
  const cycleId = 'cycle-already-on-task';
  const rotation = { id: rotationId, active: true, running: false, guildId: 'guild-x', channels: [], accounts: [account], pausedAccounts: [] };
  const cycle = { id: cycleId, active: true, running: false, guildId: 'guild-x', states: [{ selfMute: false }, { selfMute: true }], accounts: [account], pausedAccounts: [] };
  process.env.DISCORD_COMMAND_OWNERS = '';
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client });
  rotations.set(rotationId, rotation);
  stateCycles.set(cycleId, cycle);
  const reacted = [];
  try {
    assert.equal(await handlePlayingDiscordCommand(client, { id: 'rotation-already-on-command', content: '!on', author: { id: client.user.id }, channel: {}, react: async (emoji) => reacted.push(emoji) }), true);
    assert.deepEqual(rotation.pausedAccounts, []);
    assert.deepEqual(cycle.pausedAccounts, []);
    assert.deepEqual(reacted, ['⏳', '✅']);
  } finally {
    rotations.delete(rotationId);
    stateCycles.delete(cycleId);
    clients.delete(account);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousOwners === undefined) delete process.env.DISCORD_COMMAND_OWNERS; else process.env.DISCORD_COMMAND_OWNERS = previousOwners;
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord on keeps both task types paused and reacts with failure if room resumption fails', async () => {
  const previousOwners = process.env.DISCORD_COMMAND_OWNERS;
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const account = 'rotation-resume-failure';
  const client = { user: { id: 'rotation-resume-failure-user' } };
  const rotationId = 'rotation-resume-failure-task';
  const cycleId = 'cycle-resume-failure-task';
  const rotation = { id: rotationId, active: true, running: false, initializing: false, guildId: 'guild-x', channels: [], accounts: [account], pausedAccounts: [account] };
  const cycle = { id: cycleId, active: true, running: false, guildId: 'guild-x', states: [{ selfMute: false }, { selfMute: true }], accounts: [account], pausedAccounts: [account] };
  process.env.DISCORD_COMMAND_OWNERS = '';
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client });
  rotations.set(rotationId, rotation);
  stateCycles.set(cycleId, cycle);
  const reacted = [];
  try {
    assert.equal(await handlePlayingDiscordCommand(client, { id: 'rotation-resume-failure-command', content: '!on', author: { id: client.user.id }, channel: {}, react: async (emoji) => reacted.push(emoji) }), true);
    assert.deepEqual(rotation.pausedAccounts, [account]);
    assert.deepEqual(cycle.pausedAccounts, [account]);
    assert.deepEqual(reacted, ['⏳', '❌']);
  } finally {
    rotations.delete(rotationId);
    stateCycles.delete(cycleId);
    clients.delete(account);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousOwners === undefined) delete process.env.DISCORD_COMMAND_OWNERS; else process.env.DISCORD_COMMAND_OWNERS = previousOwners;
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('random room rotation assigns independent targets and avoids current rooms when possible', () => {
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const targets = randomRotationTargets(
      ['account-a', 'account-b', 'account-c'],
      ['room-1', 'room-2', 'room-3'],
      (account) => ({ 'account-a': 'room-1', 'account-b': 'room-2', 'account-c': 'room-3' }[account]),
    );
    assert.deepEqual([...targets.values()].sort(), ['room-1', 'room-2', 'room-3']);
    assert.notEqual(targets.get('account-a'), 'room-1');
    assert.notEqual(targets.get('account-b'), 'room-2');
    assert.notEqual(targets.get('account-c'), 'room-3');
  } finally {
    Math.random = originalRandom;
  }
});


test('compacts state-cycle history to the current cycle without changing unseen-state selection', () => {
  const { compactStateHistory } = require('../server');
  const states = ['one', 'two', 'three'];
  const history = [0, 1, 2, 1, 0, 2];
  const compacted = compactStateHistory(states, history);
  assert.deepEqual(compacted, [1, 0, 2]);
  assert.equal(compacted.length, states.length);
  const originalRandom = Math.random;
  try {
    Math.random = () => 0;
    assert.equal(nextStateIndex(states, history), nextStateIndex(states, compacted));
  } finally {
    Math.random = originalRandom;
  }
});

test('bounds successful state-cycle history even after many completed transitions', () => {
  const task = { states: ['one', 'two'], stateHistory: { alpha: Array.from({ length: 5000 }, (_, index) => index % 2) }, accountStateIdx: {} };
  assert.equal(recordSuccessfulCycleState(task, 'alpha', 0, true), true);
  assert.deepEqual(task.stateHistory.alpha, [0]);
  assert.equal(task.accountStateIdx.alpha, 0);
});

test('expires stale rate-limit buckets and caps high-cardinality maps', () => {
  const { getRateLimitBucket, pruneRateLimitBuckets } = require('../server');
  const buckets = new Map([
    ['stale', { start: 0, count: 3 }],
    ['active', { start: 900, count: 2 }],
  ]);
  assert.equal(pruneRateLimitBuckets(buckets, 1000, 500, 2), 1);
  assert.equal(buckets.has('stale'), false);
  assert.equal(getRateLimitBucket(buckets, 'next', 1000, 2).count, 0);
  getRateLimitBucket(buckets, 'overflow', 1001, 2);
  assert.equal(buckets.size, 2);
  assert.equal(buckets.has('active'), false, 'the oldest bucket is evicted only when the explicit capacity is reached');
});


test('projects only the account-owned Gateway voice state into a minimal event snapshot', () => {
  const { projectGatewayVoiceState } = require('../server');
  const client = { user: { id: 'self-user' } };
  const guild = { id: 'guild-event-test' };
  assert.equal(projectGatewayVoiceState(client, null, { id: 'other-user', guild, channelId: 'room-1' }), null);
  assert.deepEqual(projectGatewayVoiceState(client, null, {
    id: 'self-user', guild, channelId: 'room-1', selfMute: true,
    selfDeaf: false, selfVideo: true, streaming: false,
  }), {
    guildId: 'guild-event-test', channelId: 'room-1',
    selfMute: true, selfDeaf: false, selfVideo: true, selfStream: false,
  });
  assert.deepEqual(projectGatewayVoiceState(client, { id: 'self-user', guild }, {
    id: 'self-user', guild, channelId: null,
  }), {
    guildId: 'guild-event-test', channelId: null,
    selfMute: undefined, selfDeaf: undefined, selfVideo: undefined, selfStream: undefined,
  });
});

test('dashboard snapshots clear an explicitly left room and find voice membership in another guild', () => {
  const { buildClientSnapshots, voiceSessions } = require('../server');
  const account = `dashboard-voice-sync-${Date.now()}`;
  const userId = `dashboard-user-${Date.now()}`;
  const oldGuildId = `dashboard-old-guild-${Date.now()}`;
  const newGuildId = `dashboard-new-guild-${Date.now()}`;
  const oldGuild = { id: oldGuildId, channels: { cache: new Map() }, voiceStates: { cache: new Map([[userId, { id: userId, guildId: oldGuildId, channelId: null }]]) } };
  const newGuild = { id: newGuildId, channels: { cache: new Map() }, voiceStates: { cache: new Map() } };
  const client = { user: { id: userId, username: account }, guilds: { cache: new Map([[oldGuildId, oldGuild], [newGuildId, newGuild]]) } };
  const sessionKey = `${account}__${oldGuildId}`;
  clients.set(account, { client });
  voiceSessions.set(sessionKey, { name: account, guildId: oldGuildId, channelId: 'stale-room', selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false });
  try {
    assert.equal(buildClientSnapshots().find((item) => item.name === account).voice, null, 'an explicit channelId=null must override a stale saved session');
    newGuild.voiceStates.cache.set(userId, { id: userId, guildId: newGuildId, channelId: 'current-room', selfMute: true });
    const voice = buildClientSnapshots().find((item) => item.name === account).voice;
    assert.equal(voice.guildId, newGuildId);
    assert.equal(voice.channelId, 'current-room');
    assert.equal(voice.selfMute, true);
  } finally {
    clients.delete(account);
    voiceSessions.delete(sessionKey);
  }
});

test('caches per-account voice and Playing catalogs until a Gateway invalidation', () => {
  const { clients, buildVoiceGuildCatalog, buildPlayingChannelCatalog, invalidateVoiceGuildCatalog } = require('../server');
  const account = `catalog-test-${Date.now()}`;
  const guildId = `catalog-guild-${Date.now()}`;
  const voice = {
    id: `voice-${guildId}`, type: 2, name: 'Voice room', userLimit: 4, bitrate: 64000,
    members: { size: 1 }, permissionsFor: () => ({ has: () => true }),
  };
  const text = {
    id: `text-${guildId}`, type: 0, name: 'general', isText: () => true,
    permissionsFor: () => ({ has: () => true }),
  };
  const guild = {
    id: guildId, name: 'Test guild', iconURL: () => null,
    members: { me: { id: 'self-user' }, cache: new Map() },
    channels: { cache: new Map([[voice.id, voice], [text.id, text]]) },
    voiceStates: { cache: new Map() },
  };
  clients.set(account, { client: { user: { id: 'self-user' }, guilds: { cache: new Map([[guildId, guild]]) } } });
  try {
    invalidateVoiceGuildCatalog(account);
    assert.equal(buildVoiceGuildCatalog(account)[0].voiceChannels[0].name, 'Voice room');
    assert.equal(buildPlayingChannelCatalog(guildId).channels[0].name, 'general');
    voice.name = 'Renamed voice';
    text.name = 'renamed-general';
    assert.equal(buildVoiceGuildCatalog(account)[0].voiceChannels[0].name, 'Voice room', 'the derived voice catalog is reused before invalidation');
    assert.equal(buildPlayingChannelCatalog(guildId).channels[0].name, 'general', 'the Playing catalog is reused before invalidation');
    invalidateVoiceGuildCatalog(account);
    assert.equal(buildVoiceGuildCatalog(account)[0].voiceChannels[0].name, 'Renamed voice');
    assert.equal(buildPlayingChannelCatalog(guildId).channels[0].name, 'renamed-general');
  } finally {
    clients.delete(account);
    invalidateVoiceGuildCatalog(account);
  }
});

test('coalesces catalog changes for several accounts in the same guild', async () => {
  const { liveEvents, scheduleCatalogEvent } = require('../server');
  const guildId = `catalog-burst-${Date.now()}`;
  const events = [];
  const listener = (event) => { if (event.type === 'catalog.changed' && event.guildId === guildId) events.push(event); };
  liveEvents.on('event', listener);
  try {
    scheduleCatalogEvent(guildId, 'alpha');
    scheduleCatalogEvent(guildId, 'beta');
    scheduleCatalogEvent(guildId, 'gamma');
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].accounts.sort(), ['alpha', 'beta', 'gamma']);
  } finally {
    liveEvents.off('event', listener);
  }
});

test('parses a positive whole-number account limit and falls back to 30 for invalid values', () => {
  const { parseAccountLimit } = require('../server');
  assert.equal(parseAccountLimit('50'), 50);
  assert.equal(parseAccountLimit('0'), 30);
  assert.equal(parseAccountLimit('-2'), 30);
  assert.equal(parseAccountLimit('2.5'), 30);
  assert.equal(parseAccountLimit('invalid'), 30);
});

test('reserves account slots up to the configured account limit without concurrent overbooking', () => {
  const { clients, accountLimit, reserveAccountConnectSlots, releaseAccountConnectSlots } = require('../server');
  const previous = [...clients.entries()];
  clients.clear();
  try {
    for (let index = 0; index < accountLimit - 1; index += 1) clients.set(`limit-test-${index}`, {});
    const first = reserveAccountConnectSlots(1);
    assert.equal(first.accepted, 1);
    const competing = reserveAccountConnectSlots(1);
    assert.equal(competing.accepted, 0);
    assert.ok(competing.message.includes(`(${accountLimit} حسابًا)`));
    assert.ok(competing.message.includes(`${accountLimit + 10} حسابًا`));
    assert.match(competing.message, /20\$/);
    releaseAccountConnectSlots(first.reserved);
    clients.set(`limit-test-${accountLimit - 1}`, {});
    const atLimit = reserveAccountConnectSlots(1);
    assert.equal(atLimit.accepted, 0);
    assert.equal(atLimit.blocked, 1);
  } finally {
    releaseAccountConnectSlots(100);
    clients.clear();
    for (const [name, entry] of previous) clients.set(name, entry);
  }
});
test('Discord rot is self-authenticated and validates the current server voice rooms before reacting', async () => {
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const account = 'rot-validation-account';
  const client = { user: { id: 'rot-validation-self' }, guilds: { cache: new Map() } };
  const validVoice = { id: '123456789012345678', type: 2, permissionsFor: () => ({ has: () => true }), members: { size: 0 } };
  const textRoom = { id: '234567890123456789', type: 0 };
  const guild = { id: 'guild-rot-validation', name: 'Test guild', channels: { cache: new Map([[validVoice.id, validVoice], [textRoom.id, textRoom]]) }, members: { me: {} }, voiceStates: { cache: new Map() } };
  client.guilds.cache.set(guild.id, guild);
  clients.set(account, { client });
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  const reacted = [];
  const invoke = (id, authorId, guildArg, content = '!rot 123456789012345678 234567890123456789') => handlePlayingDiscordCommand(client, {
    id, content, guild: guildArg, channel: { id: 'rot-validation-channel', guild: guildArg }, author: { id: authorId },
    react: async (emoji) => reacted.push(emoji),
  });
  try {
    assert.equal(await invoke('rot-validation-not-self', 'someone-else', guild), false);
    assert.equal(await invoke('rot-validation-text-room', client.user.id, guild), true);
    assert.equal(await invoke('rot-validation-no-guild', client.user.id, null, 'rot 123456789012345678 345678901234567890'), true);
    assert.deepEqual(reacted, ['⏳', '❌', '⏳', '❌']);
    assert.equal([...rotations.values()].some((task) => (task.accounts || []).includes(account)), false);
    assert.equal([...stateCycles.values()].some((task) => (task.accounts || []).includes(account)), false);
  } finally {
    clients.delete(account);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord rot succeeds and keeps room rotation when the first state application fails after room entry', async () => {
  const { voiceSessions } = require('../server');
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const previousRandom = Math.random;
  const savedClients = [...clients.entries()];
  const suffix = `${Date.now()}-${Math.random()}`;
  const account = `rot-state-failure-${suffix}`;
  const userId = `rot-state-failure-user-${suffix}`;
  const guildId = `rot-state-failure-guild-${suffix}`;
  const firstRoomId = '123456789012345678';
  const secondRoomId = '234567890123456789';
  const firstRoom = { id: firstRoomId, type: 2, userLimit: 0, members: { size: 0 }, permissionsFor: () => ({ has: () => true }) };
  const secondRoom = { id: secondRoomId, type: 2, userLimit: 0, members: { size: 0 }, permissionsFor: () => ({ has: () => true }) };
  const guild = {
    id: guildId, name: 'Rot state failure', channels: { cache: new Map([[firstRoomId, firstRoom], [secondRoomId, secondRoom]]) },
    members: { me: {} }, voiceStates: { cache: new Map() },
  };
  const ws = new EventEmitter();
  // Room entry is one OP4 confirmed by Discord's own voice state. The Gateway
  // drops right after it, so the first voice-state change of the cycle fails.
  const shard = { status: 0, send(payload) {
    assert.equal(shard.status, 0, 'Gateway must not be used before it is ready');
    guild.voiceStates.cache.set(userId, { id: userId, guildId, channelId: payload.d.channel_id, selfMute: false, selfDeaf: false });
    shard.status = 5;
  } };
  ws.shards = { first: () => shard };
  const client = new EventEmitter();
  client.user = { id: userId };
  client.ws = ws;
  client.guilds = { cache: new Map([[guildId, guild]]) };
  client.voice = { connection: null, joinChannel() { throw new Error('plain presence must not open a voice socket'); } };
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  Math.random = () => 0;
  clients.set(account, { client });
  const reacted = [];
  try {
    assert.equal(await handlePlayingDiscordCommand(client, {
      id: `rot-state-failure-command-${suffix}`, content: `!rot ${firstRoomId} ${secondRoomId}`,
      guild, channel: { id: `rot-state-failure-text-${suffix}`, guild }, author: { id: userId },
      react: async (emoji) => reacted.push(emoji),
    }), true);
    assert.equal(guild.voiceStates.cache.get(userId).channelId, firstRoomId, 'the initial room move succeeded before state application failed');
    assert.ok([...rotations.values()].some((task) => (task.accounts || []).includes(account)), 'room rotation remains active even when optional state setup fails');
    assert.ok([...stateCycles.values()].some((task) => (task.accounts || []).includes(account)), 'voice-state cycling does not control the rot reaction');
    assert.deepEqual(reacted, ['⏳', '✅']);
  } finally {
    removeAccountFromAutomationTasks(account);
    voiceSessions.delete(`${account}__${guildId}`);
    clients.delete(account);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    Math.random = previousRandom;
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('scoped automation cleanup cannot remove a newer replacement task', () => {
  const oldId = 'stale-rot-setup';
  const newId = 'newer-rot-setup';
  rotations.set(oldId, { id: oldId, active: true, accounts: ['rot-race-account'], pausedAccounts: [] });
  rotations.set(newId, { id: newId, active: true, accounts: ['rot-race-account'], pausedAccounts: [] });
  try {
    assert.equal(removeAccountFromAutomationTasks('rot-race-account', ['rotation'], [oldId]), true);
    assert.equal(rotations.has(oldId), false);
    assert.equal(rotations.has(newId), true);
    assert.deepEqual(rotations.get(newId).accounts, ['rot-race-account']);
  } finally {
    rotations.delete(oldId);
    rotations.delete(newId);
  }
});

test('rotation entry does not treat a missing legacy run token as a superseded task', async () => {
  const { moveRotationAccount, voiceSessions } = require('../server');
  const account = 'rot-missing-run-token';
  const guildId = 'guild-rot-run-token';
  const channelId = '123456789012345678';
  const userId = 'rot-run-token-user';
  const channel = { id: channelId, type: 2 };
  const guild = {
    id: guildId,
    channels: { cache: new Map([[channelId, channel]]) },
    members: { me: {} },
    voiceStates: { cache: new Map([[userId, { id: userId, guildId, channelId }]]) },
  };
  const client = {
    user: { id: userId },
    guilds: { cache: new Map([[guildId, guild]]) },
    voice: { connection: { status: 0, channel: { id: channelId, guild: { id: guildId } } } },
  };
  const task = { active: true, accounts: [account], guildId, channels: [channelId], accountTargets: {} };
  clients.set(account, { client });
  voiceSessions.set(`${account}__${guildId}`, { name: account, guildId, channelId });
  try {
    const result = await moveRotationAccount(account, task, channelId);
    assert.equal(result.ok, true);
    assert.equal(result.skipped, undefined);
    assert.equal(result.alreadyIn, true);
    assert.equal(task.accountTargets[account], channelId);
  } finally {
    clients.delete(account);
    voiceSessions.delete(`${account}__${guildId}`);
  }
});

test('UI rotation preflight reports accounts missing the selected server before task creation', () => {
  const { validateRotationTargetsForAccounts } = require('../server');
  const account = 'rot-preflight-missing-guild';
  clients.set(account, { client: { guilds: { cache: new Map() } } });
  try {
    assert.deepEqual(validateRotationTargetsForAccounts([account], 'missing-guild', ['123456789012345678']), [
      { name: account, channelId: '123456789012345678', ok: false, error: 'Guild not found in this account' },
    ]);
  } finally {
    clients.delete(account);
  }
});

test('automation persistence reloads deferred voice leaves after an in-memory reset', () => {
  const { pendingVoiceLeaves, queuePendingVoiceLeave, clearPendingVoiceLeave, loadAutomationTasks, restorePendingVoiceLeaves } = require('../server');
  const name = `persisted-leave-${Date.now()}`;
  const guildId = `persisted-leave-guild-${Date.now()}`;
  const channelId = `persisted-leave-channel-${Date.now()}`;
  try {
    queuePendingVoiceLeave(name, guildId, channelId, { selfMute: true });
    const saved = loadAutomationTasks().pendingVoiceLeaves.find((item) => item.name === name && item.guildId === guildId);
    assert.equal(saved?.channelId, channelId);
    assert.equal(saved?.voiceState?.selfMute, true);
    clearPendingVoiceLeave(name, guildId);
    assert.equal(restorePendingVoiceLeaves([saved]), 1);
    assert.equal(pendingVoiceLeaves.get(`${name}__${guildId}`)?.channelId, channelId);
  } finally {
    clearPendingVoiceLeave(name, guildId);
  }
});

test('restoring deferred leaves cannot erase saved automation before startup hydrates tasks', async () => {
  const { loadAutomationTasks, persistAutomationTasks, restorePendingVoiceLeaves, clearPendingVoiceLeave, withAutomationTaskPersistenceSuppressed } = require('../server');
  const suffix = `${Date.now()}-${Math.random()}`;
  const name = `startup-restore-${suffix}`;
  const guildId = `startup-guild-${suffix}`;
  const channelId = `startup-room-${suffix}`;
  const rotationId = `startup-rotation-${suffix}`;
  const rotation = {
    id: rotationId, type: 'rotation', accounts: [name], guildId,
    channels: ['123456789012345678', '234567890123456789'], intervalMs: 60_000,
    active: true, pausedAccounts: [], accountPauseState: { [name]: false },
  };
  try {
    rotations.set(rotationId, rotation);
    persistAutomationTasks();
    rotations.delete(rotationId);
    assert.ok(loadAutomationTasks().rotations.some((item) => item.id === rotationId));

    await withAutomationTaskPersistenceSuppressed(async () => {
      restorePendingVoiceLeaves([{ name, guildId, channelId, voiceState: {}, queuedAt: Date.now() }]);
      assert.ok(loadAutomationTasks().rotations.some((item) => item.id === rotationId), 'retry scheduling must not overwrite the saved task snapshot');
      rotations.set(rotationId, rotation);
    });

    const restored = loadAutomationTasks();
    assert.ok(restored.rotations.some((item) => item.id === rotationId));
    assert.ok(restored.pendingVoiceLeaves.some((item) => item.name === name && item.guildId === guildId));
  } finally {
    rotations.delete(rotationId);
    clearPendingVoiceLeave(name, guildId);
    persistAutomationTasks();
  }
});

test('automation commands for one account wait in order on the shared command lock', async () => {
  const { acquireAutomationCommandLock } = require('../server');
  const name = `serialized-command-${Date.now()}`;
  const releaseFirst = await acquireAutomationCommandLock(name);
  let secondAcquired = false;
  const second = acquireAutomationCommandLock(name).then((release) => { secondAcquired = true; return release; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondAcquired, false);
  releaseFirst();
  const releaseSecond = await second;
  assert.equal(secondAcquired, true);
  releaseSecond();
});

test('Discord off succeeds when the gateway leave is deferred and queued for retry', async () => {
  const { pendingVoiceLeaves, voiceSessions, clearPendingVoiceLeave } = require('../server');
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const suffix = `${Date.now()}-${Math.random()}`;
  const account = `off-gateway-deferred-${suffix}`;
  const guildId = `off-gateway-guild-${suffix}`;
  const userId = `off-gateway-user-${suffix}`;
  const roomId = `off-gateway-room-${suffix}`;
  const cycleId = `off-gateway-cycle-${suffix}`;
  const ws = new EventEmitter();
  const shard = { status: 5, send() { throw new Error('OP4 must wait for Gateway recovery'); } };
  ws.shards = { first: () => shard };
  const guild = { id: guildId, voiceStates: { cache: new Map([[userId, { id: userId, guildId, channelId: roomId }]]) } };
  let disconnects = 0;
  const client = new EventEmitter();
  client.user = { id: userId };
  client.ws = ws;
  client.guilds = { cache: new Map([[guildId, guild]]) };
  client.voice = { connection: { channel: { id: roomId }, _disconnect() { disconnects += 1; } } };
  const cycle = { id: cycleId, type: 'cycle', active: true, guildId, accounts: [account], pausedAccounts: [], states: [{ selfMute: false }] };
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client });
  stateCycles.set(cycleId, cycle);
  voiceSessions.set(`${account}__${guildId}`, { name: account, guildId, channelId: roomId });
  const reacted = [];
  try {
    assert.equal(await handlePlayingDiscordCommand(client, {
      id: `off-gateway-command-${suffix}`, content: '!off', author: { id: userId }, channel: {},
      react: async (emoji) => reacted.push(emoji),
    }), true);
    assert.deepEqual(cycle.pausedAccounts, [account]);
    assert.equal(disconnects, 1);
    assert.equal(client.voice.connection, null);
    assert.equal(voiceSessions.has(`${account}__${guildId}`), false);
    assert.equal(pendingVoiceLeaves.get(`${account}__${guildId}`)?.channelId, roomId);
    assert.deepEqual(reacted, ['⏳', '✅']);
  } finally {
    stateCycles.delete(cycleId);
    clients.delete(account);
    voiceSessions.delete(`${account}__${guildId}`);
    clearPendingVoiceLeave(account, guildId);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord off queues a leave for a saved room even when no automation or Gateway voice state is cached', async () => {
  const { pendingVoiceLeaves, voiceSessions, clearPendingVoiceLeave } = require('../server');
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const suffix = `${Date.now()}-${Math.random()}`;
  const account = `off-saved-room-${suffix}`;
  const guildId = `off-saved-guild-${suffix}`;
  const userId = `off-saved-user-${suffix}`;
  const roomId = `off-saved-room-id-${suffix}`;
  const ws = new EventEmitter();
  const shard = { status: 5, send() { throw new Error('OP4 must wait for Gateway recovery'); } };
  ws.shards = { first: () => shard };
  const guild = { id: guildId, voiceStates: { cache: new Map() } };
  const client = new EventEmitter();
  client.user = { id: userId };
  client.ws = ws;
  client.guilds = { cache: new Map([[guildId, guild]]) };
  client.voice = { connection: null };
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client });
  voiceSessions.set(`${account}__${guildId}`, { name: account, guildId, channelId: roomId, selfMute: true });
  const reacted = [];
  try {
    assert.equal(await handlePlayingDiscordCommand(client, {
      id: `off-saved-command-${suffix}`, content: '!off', author: { id: userId }, channel: {},
      react: async (emoji) => reacted.push(emoji),
    }), true);
    assert.equal(voiceSessions.has(`${account}__${guildId}`), false);
    assert.equal(pendingVoiceLeaves.get(`${account}__${guildId}`)?.channelId, roomId);
    assert.deepEqual(reacted, ['⏳', '✅']);
  } finally {
    clients.delete(account);
    voiceSessions.delete(`${account}__${guildId}`);
    clearPendingVoiceLeave(account, guildId);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord on does not cancel a queued off leave when the Gateway cannot confirm the rejoin', async () => {
  const { pendingVoiceLeaves, voiceSessions, clearPendingVoiceLeave, queuePendingVoiceLeave } = require('../server');
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const suffix = `${Date.now()}-${Math.random()}`;
  const account = `on-gateway-deferred-${suffix}`;
  const guildId = `on-gateway-guild-${suffix}`;
  const userId = `on-gateway-user-${suffix}`;
  const roomId = `on-gateway-room-${suffix}`;
  const cycleId = `on-gateway-cycle-${suffix}`;
  const ws = new EventEmitter();
  const shard = { status: 5, send() { throw new Error('OP4 must wait for Gateway recovery'); } };
  ws.shards = { first: () => shard };
  const room = { id: roomId, type: 2, userLimit: 0, members: { size: 1 }, permissionsFor: () => ({ has: () => true }) };
  const guild = {
    id: guildId,
    channels: { cache: new Map([[roomId, room]]) },
    voiceStates: { cache: new Map([[userId, { id: userId, guildId, channelId: roomId }]]) },
  };
  const client = new EventEmitter();
  client.user = { id: userId };
  client.ws = ws;
  client.guilds = { cache: new Map([[guildId, guild]]) };
  client.voice = { connection: null };
  const cycle = {
    id: cycleId, type: 'cycle', active: true, guildId, accounts: [account], pausedAccounts: [account],
    states: [{ selfMute: false }, { selfMute: true }],
    resumeVoiceByAccount: { [account]: { guildId, channelId: roomId, voiceState: { selfMute: false } } },
  };
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client });
  stateCycles.set(cycleId, cycle);
  voiceSessions.set(`${account}__${guildId}`, { name: account, guildId, channelId: roomId });
  queuePendingVoiceLeave(account, guildId, roomId, { selfMute: false });
  const reacted = [];
  try {
    const result = await handlePlayingDiscordCommand(client, {
      id: `on-gateway-command-${suffix}`, content: '!on', author: { id: userId }, channel: {},
      react: async (emoji) => reacted.push(emoji),
    });
    assert.equal(result, true);
    assert.deepEqual(cycle.pausedAccounts, [account]);
    assert.equal(pendingVoiceLeaves.get(`${account}__${guildId}`)?.channelId, roomId);
    assert.deepEqual(reacted, ['⏳', '❌']);
  } finally {
    stateCycles.delete(cycleId);
    clients.delete(account);
    voiceSessions.delete(`${account}__${guildId}`);
    clearPendingVoiceLeave(account, guildId);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord on is a successful no-op when several rotation and state tasks are already active', async () => {
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const suffix = `${Date.now()}-${Math.random()}`;
  const account = `on-multiple-active-${suffix}`;
  const guild = { id: 'guild-0', channels: { cache: new Map([['room-1', { id: 'room-1', type: 2 }]]) }, voiceStates: { cache: new Map([[`on-multiple-user-${suffix}`, { channelId: 'room-1' }]]) } };
  const client = { user: { id: `on-multiple-user-${suffix}` }, guilds: { cache: new Map([['guild-0', guild]]) } };
  const taskIds = [`rotation-a-${suffix}`, `rotation-b-${suffix}`];
  const cycleIds = [`cycle-a-${suffix}`, `cycle-b-${suffix}`];
  const rotationsForAccount = taskIds.map((id, index) => ({ id, active: true, guildId: `guild-${index}`, channels: [], accounts: [account], pausedAccounts: [] }));
  const cyclesForAccount = cycleIds.map((id, index) => ({ id, type: 'cycle', active: true, guildId: `guild-${index}`, states: [{ selfMute: false }], accounts: [account], pausedAccounts: [] }));
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client });
  for (const task of rotationsForAccount) rotations.set(task.id, task);
  for (const task of cyclesForAccount) stateCycles.set(task.id, task);
  const reacted = [];
  try {
    assert.equal(await handlePlayingDiscordCommand(client, {
      id: `on-multiple-active-command-${suffix}`, content: '!on', author: { id: client.user.id }, channel: {},
      react: async (emoji) => reacted.push(emoji),
    }), true);
    assert.ok([...rotationsForAccount, ...cyclesForAccount].every((task) => task.pausedAccounts.length === 0));
    assert.deepEqual(reacted, ['⏳', '✅']);
  } finally {
    for (const id of taskIds) rotations.delete(id);
    for (const id of cycleIds) stateCycles.delete(id);
    clients.delete(account);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('Discord on waits for an in-flight room rotation before immediately resuming the account', async () => {
  const { voiceSessions } = require('../server');
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const savedClients = [...clients.entries()];
  const suffix = `${Date.now()}-${Math.random()}`;
  const account = `on-running-rotation-${suffix}`;
  const guildId = `on-running-guild-${suffix}`;
  const userId = `on-running-user-${suffix}`;
  const roomId = `on-running-room-${suffix}`;
  const taskId = `on-running-task-${suffix}`;
  const guild = {
    id: guildId,
    channels: { cache: new Map([[roomId, { id: roomId, type: 2, userLimit: 0, members: { size: 1 }, permissionsFor: () => ({ has: () => true }) }]]) },
    voiceStates: { cache: new Map([[userId, { id: userId, guildId, channelId: roomId, selfMute: false, selfDeaf: false }]]) },
    members: { me: {} },
  };
  const client = new EventEmitter();
  client.user = { id: userId };
  client.guilds = { cache: new Map([[guildId, guild]]) };
  client.voice = { connection: { channel: { id: roomId, guild }, status: 0 } };
  const rotation = {
    id: taskId, active: true, running: true, initializing: false, guildId, channels: [roomId],
    accounts: [account], accountTargets: { [account]: roomId }, pausedAccounts: [account],
    accountPauseState: { [account]: true }, accountStatus: {}, intervalMs: 60_000, accountNextAt: {},
  };
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  process.env.DISCORD_COMMAND_PREFIX = '!';
  clients.set(account, { client });
  rotations.set(taskId, rotation);
  voiceSessions.set(`${account}__${guildId}`, { name: account, guildId, channelId: roomId, selfMute: false, selfDeaf: false });
  const reacted = [];
  let completed = false;
  try {
    const command = handlePlayingDiscordCommand(client, {
      id: `on-running-command-${suffix}`, content: '!on', author: { id: userId }, channel: {},
      react: async (emoji) => reacted.push(emoji),
    }).then((result) => { completed = true; return result; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(completed, false, 'on must wait rather than skip an active move');
    rotation.running = false;
    assert.equal(await command, true);
    assert.deepEqual(rotation.pausedAccounts, []);
    assert.deepEqual(reacted, ['⏳', '✅']);
  } finally {
    rotations.delete(taskId);
    clients.delete(account);
    voiceSessions.delete(`${account}__${guildId}`);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('parses timed room commands and manual cancellation syntax', () => {
  const { parseTimedRoomCommand } = require('../server');
  assert.deepEqual(parseTimedRoomCommand('time 10m 123456789012345678'), {
    ok: true, durationMs: 600_000, channelId: '123456789012345678',
  });
  assert.deepEqual(parseTimedRoomCommand('time off'), { ok: true, off: true });
  assert.equal(parseTimedRoomCommand('time 25h 123456789012345678').ok, false);
  assert.equal(parseTimedRoomCommand('time 10m room-id').ok, false);
});

test('time account snapshot includes every connected account, not only the concurrency batch', () => {
  const { connectedTimedRoomAccounts } = require('../server');
  const names = ['time-batch-a', 'time-batch-b', 'time-batch-c', 'time-batch-d'];
  const previous = new Map(names.map((name) => [name, clients.get(name)]));
  try {
    names.forEach((name, index) => clients.set(name, { client: { user: { id: `time-batch-user-${index}` } } }));
    const selected = connectedTimedRoomAccounts();
    assert.equal(selected.length >= names.length, true);
    for (const name of names) assert.ok(selected.includes(name), `time should include ${name}`);
  } finally {
    names.forEach((name) => {
      const value = previous.get(name);
      if (value === undefined) clients.delete(name); else clients.set(name, value);
    });
  }
});

test('timed room Discord commands require an allow-listed owner and duplicate messages are ignored', async () => {
  const previousOwners = process.env.DISCORD_COMMAND_OWNERS;
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const originalConsole = { log: console.log, warn: console.warn, error: console.error };
  const commandLogs = [];
  for (const method of Object.keys(originalConsole)) {
    console[method] = (...args) => {
      const line = String(args[0] || '');
      if (line.startsWith('[discord-command] ')) {
        try { commandLogs.push(JSON.parse(line.slice('[discord-command] '.length))); } catch {}
      } else originalConsole[method](...args);
    };
  }
  process.env.DISCORD_COMMAND_OWNERS = 'time-owner-regression';
  process.env.DISCORD_COMMAND_PREFIX = '';
  try {
    const reactions = [];
    const makeMessage = (id, authorId) => ({
      id, content: 'time invalid', author: { id: authorId }, channel: {},
      react: async (emoji) => reactions.push(emoji),
    });
    const listener = { user: { id: 'connected-bot-account' } };
    assert.equal(await handlePlayingDiscordCommand(listener, makeMessage('time-nonowner', 'ordinary-user')), false);
    assert.deepEqual(reactions, [], 'non-owner commands are ignored before reactions or state changes');
    assert.equal(await handlePlayingDiscordCommand(listener, makeMessage('time-owner', 'time-owner-regression')), true);
    assert.equal(await handlePlayingDiscordCommand(listener, makeMessage('time-owner', 'time-owner-regression')), false);
    assert.deepEqual(reactions, ['⏳', '❌'], 'authorized owner input is processed, while malformed input is rejected and duplicate delivery is ignored');
    assert.ok(commandLogs.some((entry) => entry.event === 'received' && entry.messageId === 'time-nonowner'));
    assert.ok(commandLogs.some((entry) => entry.event === 'ignored' && entry.reason === 'owner_not_allowlisted'));
    assert.ok(commandLogs.some((entry) => entry.event === 'ignored' && entry.reason === 'duplicate_message'));
    assert.ok(commandLogs.some((entry) => entry.event === 'reaction_added' && entry.emoji === '⏳'));
    assert.ok(commandLogs.some((entry) => entry.event === 'execution_finished' && entry.accepted === false && entry.finalReactionAdded));
    assert.ok(commandLogs.every((entry) => !Object.hasOwn(entry, 'content')), 'diagnostic records omit message contents');
  } finally {
    for (const method of Object.keys(originalConsole)) console[method] = originalConsole[method];
    if (previousOwners === undefined) delete process.env.DISCORD_COMMAND_OWNERS; else process.env.DISCORD_COMMAND_OWNERS = previousOwners;
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('timed room departure classifier distinguishes attributable external actions and treats unavailable evidence as unknown', async () => {
  const { classifyTimedRoomDeparture } = require('../server');
  const now = Date.now();
  const makeClient = (entry) => ({ guilds: { cache: new Map([['time-audit-guild', {
    fetchAuditLogs: async ({ type }) => ({ entries: new Map([[String(type), entry]]) }),
  }]]) } });
  const base = { guildId: 'time-audit-guild', userId: 'time-account-user', fromChannelId: 'old-room', toChannelId: 'new-room', eventAt: now };

  assert.equal(await classifyTimedRoomDeparture(makeClient({
    targetId: 'time-account-user', executorId: 'moderator-user', createdTimestamp: now,
    extra: { channel: { id: 'new-room' } },
  }), base), 'external');
  assert.equal(await classifyTimedRoomDeparture(makeClient({
    targetId: 'time-account-user', executorId: 'time-account-user', createdTimestamp: now,
    extra: { channel: { id: 'new-room' } },
  }), base), 'self');
  assert.equal(await classifyTimedRoomDeparture(makeClient({
    targetId: null, executorId: 'moderator-user', createdTimestamp: now, extra: { count: 1 },
  }), { ...base, toChannelId: null }), 'external');
  assert.equal(await classifyTimedRoomDeparture({ guilds: { cache: new Map() } }, base), 'unknown');
});

test('timed room lock rejects conflicting voice changes and remains held through restoration', async () => {
  const { timedRoomConflict, restoreTimedRoomOverride, finishTimedRoomOverride, startTimedRoomOverride } = require('../server');
  const account = 'time-lock-regression';
  const guildId = 'time-lock-guild';
  const channelId = '123456789012345678';
  const task = {
    id: 'time-lock-task', type: 'rotation', active: true, running: true,
    accounts: [account], channels: [channelId, '234567890123456789'], intervalMs: 60_000,
    pausedAccounts: [], accountPauseState: { [account]: false }, pausedRemainingMs: {},
    accountNextAt: { [account]: Date.now() + 30_000 }, accountTargets: {}, accountStatus: {},
    scheduleNext() {}, runTick() {},
  };
  rotations.set(task.id, task);
  try {
    assert.equal(await restoreTimedRoomOverride({
      guildId, channelId, accounts: [account], startedAt: Date.now(), endsAt: Date.now() + 60_000,
      tasks: [{ taskId: task.id, account, kind: 'rotation', wasPaused: false }],
    }), true);
    assert.match(timedRoomConflict([account], guildId), /الأمر time يثبّت/);
    assert.equal(timedRoomConflict([account], guildId, channelId, true), null);
    assert.equal(timedRoomConflict(['unrelated'], guildId), null);
    assert.equal((await startTimedRoomOverride({}, {}, { ok: true, durationMs: 60_000, channelId })).ok, false);

    const finishing = finishTimedRoomOverride('test');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(timedRoomConflict([account], guildId, channelId, true), /الأمر time يثبّت/);
    task.running = false;
    await finishing;
    assert.equal(timedRoomConflict([account], guildId), null);
    assert.equal(rotationAccountPaused(task, account), false);
  } finally {
    task.running = false;
    task.active = false;
    rotations.delete(task.id);
    await finishTimedRoomOverride('test-cleanup').catch(() => {});
  }
});

test('disconnect command requires the connected account itself and preserves it if destroy fails', async () => {
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const account = `self-disconnect-regression-${Date.now()}`;
  let destroyCalls = 0;
  const client = {
    user: { id: `${account}-user` },
    destroy: async () => { destroyCalls += 1; throw new Error('simulated gateway close failure'); },
  };
  const reactions = [];
  clients.set(account, { client });
  process.env.DISCORD_COMMAND_PREFIX = '';
  const message = (id, authorId) => ({
    id, content: 'disconnect', author: { id: authorId }, channel: {},
    react: async (emoji) => { reactions.push(emoji); },
  });
  try {
    assert.equal(await handlePlayingDiscordCommand(client, message(`${account}-other`, 'different-user')), false);
    assert.equal(clients.has(account), true, 'a different account must not disconnect this account');
    assert.deepEqual(reactions, [], 'unauthorized attempts should not receive command reactions');

    assert.equal(await handlePlayingDiscordCommand(client, message(`${account}-self`, client.user.id)), true);
    assert.equal(destroyCalls, 1);
    assert.equal(clients.get(account)?.client, client, 'failed destroy must not remove the live client from memory');
    assert.deepEqual(reactions, ['⏳', '✅', '❌']);
  } finally {
    clients.delete(account);
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX;
    else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
  }
});

test('web disconnect endpoints always reject account removal with HTTP 403', async () => {
  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = server.address();
    for (const route of ['/api/discord/disconnect', '/api/discord/disconnect-bulk', '/api/discord/disconnect-all']) {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST' });
      assert.equal(response.status, 403, `${route} must be forbidden`);
    }
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('token cleanup classification requires an explicit invalid-credential signal, not Gateway status 5 alone', () => {
  const { isInvalidCredentialError, isInvalidCredentialClose } = require('../server');
  assert.equal(isInvalidCredentialError({ status: 401 }), true);
  assert.equal(isInvalidCredentialError({ code: 4004 }), true);
  assert.equal(isInvalidCredentialError(new Error('TOKEN_INVALID')), true);
  assert.equal(isInvalidCredentialError({ status: 5 }), false, 'status 5 is a generic disconnected state');
  assert.equal(isInvalidCredentialClose({ code: 4004 }), true);
  assert.equal(isInvalidCredentialClose({ code: 1006 }), false);
  assert.equal(isInvalidCredentialClose({ status: 5 }), false);
});

test('connection token lock key is case-insensitive and strips surrounding quotes', () => {
  const { connectionTokenKey } = require('../server');
  assert.equal(connectionTokenKey('  AbC.Token.Value  '), connectionTokenKey('"abc.token.value"'));
});

test('Discord credential errors are normalized and show actionable safe messages', () => {
  const { normalizeDiscordTokenInput, formatDiscordConnectionError } = require('../server');
  assert.equal(normalizeDiscordTokenInput('  "credential-value"  '), 'credential-value');
  assert.equal(normalizeDiscordTokenInput("'credential-value'"), 'credential-value');
  assert.equal(normalizeDiscordTokenInput(''), '');

  const invalid = formatDiscordConnectionError({ status: 401 });
  assert.match(invalid, /Discord/);
  assert.match(invalid, /غير صحيحة|أُبطلت/);
  assert.doesNotMatch(invalid, /\[redacted\]/, 'the sanitizer must not redact ordinary wording');
  assert.match(formatDiscordConnectionError({ status: 429 }), /يحدّ من محاولات/);
  assert.match(formatDiscordConnectionError(new Error('fetch failed: ETIMEDOUT')), /مشكلة اتصال مؤقتة/);
  assert.match(formatDiscordConnectionError(new Error('CAPTCHA required')), /تحققًا إضافيًا/);
});

test('renaming a saved generated account migrates its credential and self-removal clears the renamed record', () => {
  const { renamePersistedAccount, forgetPersistedAccount, persistConnectedAccounts, loadAccounts } = require('../server');
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const persistedNames = ['accounts.enc', 'accounts.json', 'active-tokens.json', 'failed-tokens.json', 'voice-sessions.json', 'automation-tasks.json', 'playing-sessions.json'];
  const backups = new Map(persistedNames.map((file) => {
    const fullPath = path.join(dataDir, file);
    try { return [file, { contents: fs.readFileSync(fullPath), mode: fs.statSync(fullPath).mode & 0o777 }]; }
    catch { return [file, null]; }
  }));
  const suffix = Date.now();
  const alias = `account-${suffix}`;
  const preferred = `renamed-account-${suffix}`;
  const testCredential = `private-test-credential-${suffix}`;
  clients.set(alias, { token: testCredential, client: { user: { id: `account-id-${suffix}` }, destroy() {} } });
  try {
    persistConnectedAccounts();
    clients.delete(alias); // offline, but still saved
    assert.equal(renamePersistedAccount(alias, preferred), true);
    persistConnectedAccounts();
    const records = loadAccounts();
    const renamed = records.filter((item) => item.name === preferred);
    assert.equal(renamed.length, 1, 'the renamed account should have one persisted record');
    assert.equal(records.some((item) => item.name === alias), false, 'the obsolete generated alias should not remain');
    assert.equal(renamed[0].token === testCredential, true, 'the credential should remain unchanged without being printed');

    forgetPersistedAccount(preferred);
    persistConnectedAccounts();
    const afterRemoval = loadAccounts();
    assert.equal(afterRemoval.some((item) => item.name === preferred || item.name === alias), false, 'explicit removal must not leave a stale alias to restore');
  } finally {
    clients.delete(alias);
    clients.delete(preferred);
    forgetPersistedAccount(alias);
    forgetPersistedAccount(preferred);
    for (const [file, backup] of backups) {
      const fullPath = path.join(dataDir, file);
      if (!backup) fs.rmSync(fullPath, { force: true });
      else { fs.writeFileSync(fullPath, backup.contents); fs.chmodSync(fullPath, backup.mode); }
    }
  }
});

test('case-insensitive persisted-name migration rejects conflicts and removal clears case variants', () => {
  const { renameAccountRecordMap, removeAccountRecordByName } = require('../server');
  const conflicting = new Map([
    ['account-1', { name: 'account-1', token: 'test-credential-a' }],
    ['Alice', { name: 'Alice', token: 'test-credential-b' }],
  ]);
  assert.equal(renameAccountRecordMap(conflicting, 'account-1', 'alice'), false);
  assert.deepEqual([...conflicting.keys()], ['account-1', 'Alice']);
  assert.equal(conflicting.get('account-1')?.token === 'test-credential-a', true, 'the account being renamed must remain unchanged on conflict');
  assert.equal(conflicting.get('Alice')?.token === 'test-credential-b', true, 'the existing account must not be replaced on conflict');
  const sameAccount = new Map([['ALICE', { name: 'ALICE', token: 'test-credential-a' }]]);
  assert.equal(renameAccountRecordMap(sameAccount, 'alice', 'Alice'), true);
  assert.deepEqual([...sameAccount.keys()], ['Alice']);
  assert.equal(removeAccountRecordByName(sameAccount, 'ALICE'), true);
  assert.equal(sameAccount.size, 0);
});

test('newer duplicate account exports are considered before older copies', () => {
  const { listDataFiles } = require('../server');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-studio-account-exports-'));
  const canonical = path.join(directory, 'accounts.enc');
  const duplicate = path.join(directory, 'accounts (1).enc');
  try {
    fs.writeFileSync(canonical, 'newer export');
    fs.writeFileSync(duplicate, 'older export');
    const now = Date.now();
    fs.utimesSync(canonical, new Date(now), new Date(now));
    fs.utimesSync(duplicate, new Date(now - 10_000), new Date(now - 10_000));
    assert.deepEqual(listDataFiles('accounts.enc', directory).map((file) => file.name), ['accounts.enc', 'accounts (1).enc']);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('an unreadable encrypted account file is reported and never overwritten by persistence', async () => {
  const { loadAccounts, saveAccounts, persistConnectedAccounts } = require('../server');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-studio-unreadable-accounts-'));
  const accountFile = path.join(directory, 'accounts.enc');
  const duplicateFile = path.join(directory, 'accounts (1).enc');
  const original = Buffer.from('not a valid encrypted account payload\n');
  fs.writeFileSync(accountFile, original, { mode: 0o600 });
  const server = http.createServer(app);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    assert.deepEqual(loadAccounts(directory), []);
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.deepEqual(health.accountStorage, { status: 'unreadable', writesBlocked: true });
    assert.equal(persistConnectedAccounts(directory), false, 'writes must be refused while the saved credential file is unreadable');
    assert.deepEqual(fs.readFileSync(accountFile), original, 'the unreadable file must remain byte-for-byte unchanged');

    saveAccounts([{ name: 'readable-test-account', token: 'private-test-credential' }], accountFile);
    const invalidDuplicate = Buffer.from('another unreadable encrypted payload\n');
    fs.writeFileSync(duplicateFile, invalidDuplicate, { mode: 0o600 });
    const readableBefore = fs.readFileSync(accountFile);
    const validRecords = loadAccounts(directory);
    assert.equal(validRecords.some((record) => record.name === 'readable-test-account'), true, 'readable account entries remain available');
    const mixedHealthResponse = await fetch(`http://127.0.0.1:${port}/api/health`);
    const mixedHealth = await mixedHealthResponse.json();
    assert.deepEqual(mixedHealth.accountStorage, { status: 'unreadable', writesBlocked: true }, 'a partially readable store must remain write-protected');
    assert.equal(persistConnectedAccounts(directory), false, 'a readable copy must not cause another unreadable export to be silently ignored');
    assert.deepEqual(fs.readFileSync(accountFile), readableBefore, 'the readable encrypted copy must also remain unchanged while the store is partial');
    assert.deepEqual(fs.readFileSync(duplicateFile), invalidDuplicate, 'the undecipherable duplicate export must remain byte-for-byte unchanged');
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
    // Restore the global storage-health flag from the real data directory so the
    // temporary test fixture cannot affect later tests in this process.
    loadAccounts();
  }
});

test('a refused credential of somebody else cannot remove or replace a live account', () => {
  const { removeAccountsOfRefusedToken } = require('../server');
  const account = `credential-mismatch-${Date.now()}`;
  const knownCredential = `private-known-${account}`;
  const differentCredential = `private-different-${account}`;
  const previous = clients.get(account);
  let destroyCalls = 0;
  clients.set(account, { token: knownCredential, client: { destroy() { destroyCalls += 1; } } });
  try {
    assert.deepEqual(removeAccountsOfRefusedToken(differentCredential), []);
    assert.equal(clients.has(account), true, 'a stale failure must not remove the active client');
    assert.equal(clients.get(account).token === knownCredential, true, 'the active credential must remain unchanged without being printed');
    assert.equal(destroyCalls, 0);
  } finally {
    clients.delete(account);
    if (previous !== undefined) clients.set(account, previous);
  }
});

test('a stalled processing reaction cannot block Discord command execution or the final reaction attempt', async () => {
  const previousPrefix = process.env.DISCORD_COMMAND_PREFIX;
  const previousChannel = process.env.DISCORD_COMMAND_CHANNEL_ID;
  const savedClients = [...clients.entries()];
  const account = `stalled-reaction-${Date.now()}`;
  const client = { user: { id: `${account}-user` } };
  const attempted = [];
  clients.set(account, { client });
  process.env.DISCORD_COMMAND_PREFIX = '!';
  process.env.DISCORD_COMMAND_CHANNEL_ID = '';
  const startedAt = Date.now();
  try {
    assert.equal(await handlePlayingDiscordCommand(client, {
      id: `${account}-message`, content: '!off', author: { id: client.user.id }, channel: {},
      react: async (emoji) => {
        attempted.push(emoji);
        if (emoji === '⏳') return new Promise(() => {});
      },
    }), true);
    assert.ok(Date.now() - startedAt < 6000, 'a non-settling Discord reaction must time out');
    assert.deepEqual(attempted, ['⏳', '✅']);
  } finally {
    clients.delete(account);
    for (const [name, entry] of savedClients) clients.set(name, entry);
    if (previousPrefix === undefined) delete process.env.DISCORD_COMMAND_PREFIX; else process.env.DISCORD_COMMAND_PREFIX = previousPrefix;
    if (previousChannel === undefined) delete process.env.DISCORD_COMMAND_CHANNEL_ID; else process.env.DISCORD_COMMAND_CHANNEL_ID = previousChannel;
  }
});

test('applies and clears the server tag with PUT and reports expired invites clearly', async (t) => {
  const { clients } = require('../server');
  const account = `tag-test-${Date.now()}`;
  const realFetch = global.fetch;
  const calls = [];
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    global.fetch = realFetch;
    clients.delete(account);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  clients.set(account, {
    token: 'test-token',
    client: { fetchInvite: async () => { throw Object.assign(new Error('Unknown Invite'), { code: 10006, httpStatus: 404 }); } },
  });
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://discord.com/')) return realFetch(url, options);
    calls.push({ url: String(url), method: options.method, body: JSON.parse(options.body) });
    return new Response('{}', { status: options.method === 'PUT' ? 200 : 405 });
  };
  const post = (route, body) => realFetch(`${base}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-voice-studio': '1' }, body: JSON.stringify(body),
  });

  const applied = await (await post('/api/profile/tags/apply', { accounts: [account], guildId: '123' })).json();
  const cleared = await (await post('/api/profile/tags/apply', { accounts: [account], enabled: false })).json();
  assert.equal(applied.summary?.ok, 1, JSON.stringify(applied));
  assert.equal(cleared.summary.ok, 1);
  assert.deepEqual(calls, [
    { url: 'https://discord.com/api/v9/users/@me/clan', method: 'PUT', body: { identity_guild_id: '123', identity_enabled: true } },
    { url: 'https://discord.com/api/v9/users/@me/clan', method: 'PUT', body: { identity_guild_id: null, identity_enabled: false } },
  ]);

  const invite = await post('/api/ts/check-membership', { accounts: [account], inviteUrl: 'discord.gg/expired-test' });
  assert.equal(invite.status, 404);
  assert.match((await invite.json()).error, /منتهي الصلاحية.*10006/);
});

test('connection failures show the Discord reason and honor the longest rate-limit wait', async (t) => {
  const { discordPreflightError, isPermanentConnectionError, connectionFailureMessage } = require('../server');
  const reply = (status, body, headers) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

  const limited = await discordPreflightError(reply(429, { message: 'You are being rate limited.', retry_after: 7.5 }, { 'retry-after': '3' }));
  assert.equal(limited.retryAfterMs, 7500);
  assert.equal(isPermanentConnectionError(limited), false);
  assert.match(connectionFailureMessage(limited), /8 ثانية/);

  const outage = await discordPreflightError(reply(502, '<html>bad gateway</html>'));
  assert.equal(isPermanentConnectionError(outage), false);
  assert.match(connectionFailureMessage(outage), /مؤقت.*HTTP 502/);

  const revoked = await discordPreflightError(reply(401, { message: '401: Unauthorized', code: 0 }));
  assert.equal(revoked.code, 40001);
  assert.equal(revoked.nonRetryable, true);

  // Run in a child with its own DATA_DIR: the retry path persists failed accounts.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const script = `
    let calls = 0;
    // The Discord web page that sets the cookies is not an API call and is not counted.
    global.fetch = async (url) => {
      if (!String(url).startsWith('https://discord.com/api/')) return new Response('<html></html>', { status: 200 });
      calls += 1; return new Response(JSON.stringify({ message: 'You need to verify your account', code: 40002 }), { status: 403 });
    };
    require('./server').connectOneWithRetry('fake-token-for-test', 'preflight').then(() => process.exit(1), (error) => {
      require('fs').writeFileSync(process.env.DATA_DIR + '/result.json', JSON.stringify({ calls, message: error.message }));
      process.exit(0);
    });`;
  await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: dataDir }, timeout: 20_000,
  });
  const result = JSON.parse(fs.readFileSync(path.join(dataDir, 'result.json'), 'utf8'));
  assert.equal(result.calls, 1, 'a permanent refusal must not be retried');
  assert.match(result.message, /رفض Discord الاتصال.*verify your account.*40002.*HTTP 403/);
});

test('post-join steps tag confirmed members only and never throw', async (t) => {
  const { clients, runPostJoinSteps } = require('../server');
  const name = `post-join-${Date.now()}`;
  const guild = { id: '900', name: 'Tagged', features: ['GUILD_TAGS'], clan: { tag: 'TEST' } };
  const plain = { id: '901', name: 'Plain', features: [] };
  clients.set(name, { token: 'test-token', client: { guilds: { cache: new Map([['900', guild], ['901', plain]]) } } });
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; clients.delete(name); });
  const calls = [];
  let status = 200;
  global.fetch = async (url, options) => { calls.push([options.method, String(url)]); return new Response(JSON.stringify(status === 200 ? {} : { message: 'Denied' }), { status }); };
  const joined = (id) => ({ ok: true, verified: true, guild: { id } });

  assert.equal(await runPostJoinSteps(name, joined('900'), undefined), null);
  assert.equal((await runPostJoinSteps(name, { ok: true, verified: false, guild: { id: '900' } }, { applyTag: true })).tag.status, 'skipped');
  assert.equal((await runPostJoinSteps(name, joined('901'), { applyTag: true })).tag.status, 'skipped');
  assert.equal(calls.length, 0);

  const done = await runPostJoinSteps(name, joined('900'), { applyTag: true, addToRotation: true });
  assert.equal(done.tag.status, 'done');
  assert.equal(done.rotation.status, 'skipped', 'an inactive rotation is not started');
  assert.deepEqual(calls, [['PUT', 'https://discord.com/api/v9/users/@me/clan']]);

  status = 403;
  const denied = await runPostJoinSteps(name, joined('900'), { applyTag: true });
  assert.equal(denied.tag.status, 'failed');
  assert.match(denied.tag.message, /Denied/);
});

test('an account keeps its identity when it is renamed or replaced mid-operation', async (t) => {
  const server = require('../server');
  const { clients, normalizeConnectedAccountNames, setAccountGuildTag, captureAccountIdentity, currentIdentityName, withProfileWriteLock, pendingServerJoins } = server;
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const files = ['accounts.enc', 'accounts.json', 'active-tokens.json', 'failed-tokens.json', 'voice-sessions.json', 'automation-tasks.json', 'playing-sessions.json'];
  const backups = files.map((file) => { try { return [file, fs.readFileSync(path.join(dataDir, file))]; } catch { return [file, null]; } });
  const suffix = Date.now();
  const alias = `account-${suffix}`;
  const preferred = `identity-${suffix}`;
  const makeEntry = (id, token) => ({ token, client: { user: { id, username: preferred }, guilds: { cache: new Map() } } });
  const original = makeEntry('user-1', 'token-one');
  let renamedTo = null;
  original.renameTo = (name) => { renamedTo = name; };
  const task = {
    id: `identity-${suffix}`, accounts: [alias], guildId: 'g', states: [{}, {}], pausedAccounts: [],
    accountNextAt: { [alias]: 42 }, pausedRemainingMs: { [alias]: 7 }, accountStateIdx: { [alias]: 1 }, stateHistory: { [alias]: [0, 1] },
  };
  const playing = { account: alias, active: false, steps: [] };
  const realFetch = global.fetch;
  t.after(() => {
    global.fetch = realFetch;
    for (const name of [alias, preferred]) { clients.delete(name); server.playingSessions.delete(name); server.forgetPersistedAccount(name); pendingServerJoins.delete(name); }
    stateCycles.delete(task.id);
    for (const [file, contents] of backups) contents ? fs.writeFileSync(path.join(dataDir, file), contents) : fs.rmSync(path.join(dataDir, file), { force: true });
  });
  clients.set(alias, original);
  stateCycles.set(task.id, task);
  server.playingSessions.set(alias, playing);
  const identity = captureAccountIdentity(alias);

  pendingServerJoins.add(alias);
  normalizeConnectedAccountNames();
  assert.equal(clients.get(alias), original, 'a busy account must not be renamed');
  pendingServerJoins.delete(alias);

  normalizeConnectedAccountNames();
  assert.equal(clients.get(preferred), original);
  assert.equal(renamedTo, preferred, 'event handlers follow the new name');
  assert.equal(currentIdentityName(identity), preferred);
  assert.equal(server.playingSessions.get(preferred), playing);
  assert.equal(playing.account, preferred);
  for (const [field, value] of [['accountNextAt', 42], ['pausedRemainingMs', 7], ['accountStateIdx', 1]]) assert.deepEqual(task[field], { [preferred]: value });
  assert.deepEqual(task.stateHistory, { [preferred]: [0, 1] });

  const sent = [];
  global.fetch = async (_url, options) => { sent.push(options.headers.Authorization); return new Response('{}', { status: 200 }); };
  assert.equal((await setAccountGuildTag(preferred, '1', true, identity)).ok, true);

  // Another Discord user takes the same name while a tag request waits its turn.
  let release;
  const blocker = withProfileWriteLock(preferred, () => new Promise((resolve) => { release = resolve; }));
  const queued = setAccountGuildTag(preferred, '1', true, captureAccountIdentity(preferred));
  await new Promise((resolve) => setImmediate(resolve));
  clients.set(preferred, makeEntry('user-2', 'token-two'));
  release();
  await blocker;
  const stopped = await queued;
  assert.equal(stopped.ok, false);
  assert.match(stopped.error, /تغيّر اتصال الحساب/);
  assert.deepEqual(sent, ['token-one'], 'the other account must never be written to');

  clients.set(preferred, makeEntry('user-1', 'token-three'));
  assert.equal(currentIdentityName(identity), null, 'an identity captured under an old name does not match by name alone');
  assert.equal(currentIdentityName({ ...identity, name: preferred }), preferred, 'the same user may reconnect');
});

test('profile rotation retries when its accounts are offline instead of stopping', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dataDir, 'profile-assets'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'profile-assets', 'rotation-state.json'), JSON.stringify({ active: true, accounts: ['offline'], nextAt: 1 }));
  const script = `
    const server = require('./server');
    server.runProfileRotationTick({ manual: false }).then((result) => {
      require('fs').writeFileSync(process.env.DATA_DIR + '/result.json', JSON.stringify({ ok: result.ok, waitMs: server.getProfileSnapshot().rotation.nextAt - Date.now() }));
      process.exit(0);
    });`;
  await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: dataDir }, timeout: 20_000,
  });
  const result = JSON.parse(fs.readFileSync(path.join(dataDir, 'result.json'), 'utf8'));
  assert.equal(result.ok, false);
  assert.ok(result.waitMs > 50_000 && result.waitMs <= 60_000, `unexpected retry delay ${result.waitMs}`);
});

test('humanBehaviorSuite honors dataDir, contextFilePath, queue options, and migration labels', async (t) => {
  const { createHumanBehaviorSuite, HumanBehaviorSimulator, StaggeredLoginQueue } = require('../humanBehaviorModule');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-suite-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const suite = createHumanBehaviorSuite({
    dataDir: tmpDir,
    loginQueueOptions: { minGapMs: 1400, maxGapMs: 3800, maxConcurrent: 3 },
  });
  assert.equal(suite.profileStore.filePath, path.join(tmpDir, 'discord-client-profiles.json'));
  assert.equal(suite.contextStore.filePath, path.join(tmpDir, 'account-session-contexts.json'));
  assert.equal(suite.loginQueue.minGapMs, 1400);
  assert.equal(suite.loginQueue.maxGapMs, 3800);
  assert.equal(suite.loginQueue.maxConcurrent, 3);
  assert.equal(suite.simulator.loginQueue, suite.loginQueue);

  const customDir = path.join(tmpDir, 'custom');
  const legacySuite = createHumanBehaviorSuite({
    filePath: path.join(customDir, 'profiles.json'),
    contextFilePath: path.join(customDir, 'contexts.json'),
    loginQueue: { minGapMs: 1200, maxGapMs: 2400 },
  });
  assert.equal(legacySuite.contextStore.filePath, path.join(customDir, 'contexts.json'));
  assert.equal(typeof legacySuite.loginQueue.enqueue, 'function');
  assert.equal(legacySuite.loginQueue.minGapMs, 1200);
  assert.equal(legacySuite.loginQueue.maxGapMs, 2400);
  assert.equal(legacySuite.simulator.loginQueue, legacySuite.loginQueue);

  const existingQueue = new StaggeredLoginQueue({ minGapMs: 1500, maxGapMs: 2500 });
  const sim = new HumanBehaviorSimulator({ dataDir: tmpDir, loginQueue: existingQueue });
  assert.equal(sim.loginQueue, existingQueue);
  const simPlain = new HumanBehaviorSimulator({ dataDir: tmpDir, loginQueue: { minGapMs: 1100, maxGapMs: 2100 } });
  assert.equal(typeof simPlain.loginQueue.enqueue, 'function');
  assert.equal(simPlain.loginQueue.minGapMs, 1100);

  // Empty migration returns false and never touches default-account.
  suite.contextStore.getOrCreateContext('', null, { sessionId: 'default-sess' });
  assert.equal(suite.profileStore.migrateAccountName('missing-a', 'missing-b'), false);
  assert.equal(suite.contextStore.migrate('', 'alice'), null);
  assert.equal(suite.contextStore.contexts['default-account'].sessionId, 'default-sess');

  // Pre-login hashed key matches between stores without double hashing and migrates with readable labels.
  const tempHash = '0123456789abcdef';
  suite.profileStore.getOrCreateProfile(tempHash);
  suite.contextStore.getOrCreateContext(tempHash, null, { sessionId: 'sess-1' });
  assert.ok(suite.profileStore.profiles[tempHash]);
  assert.ok(suite.contextStore.contexts[tempHash]);
  assert.equal(suite.profileStore.migrateAccountName(tempHash, 'alice'), true);
  const aliceKey = require('../humanBehaviorModule').normalizeAccountKey('alice');
  assert.equal(suite.profileStore.profiles[tempHash], undefined);
  assert.equal(suite.profileStore.profiles[aliceKey].accountKey, 'alice');
  assert.equal(suite.contextStore.contexts[tempHash], undefined);
  assert.equal(suite.contextStore.contexts[aliceKey].accountLabel, 'alice');
  assert.equal(suite.contextStore.contexts[aliceKey].sessionId, 'sess-1');

  // Migrating to a hash string must keep the previous readable label.
  const nextHash = 'fedcba9876543210';
  assert.equal(suite.profileStore.migrateAccountName('alice', nextHash), true);
  assert.equal(suite.profileStore.profiles[nextHash].accountKey, 'alice');
  assert.equal(suite.contextStore.contexts[nextHash].accountLabel, 'alice');

  // Session contexts are written in the background: wait until they are on disk.
  await suite.contextStore.flush();
  assert.ok(fs.existsSync(path.join(tmpDir, 'discord-client-profiles.json')));
  assert.ok(fs.existsSync(path.join(tmpDir, 'account-session-contexts.json')));
});

test('server client device binding validates records, enforces bound device, and respects password rotation', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-bind-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const bindPath = path.join(dataDir, 'client-binding.json');
  fs.writeFileSync(bindPath, JSON.stringify({ passwordFingerprint: '', deviceHash: null }));

  const script = `
    const fs = require('fs');
    const path = require('path');
    const { app } = require('./server');
    const bindFile = path.join(process.env.DATA_DIR, 'client-binding.json');
    const run = async () => {
      const server = app.listen(0, '127.0.0.1');
      await new Promise((resolve) => server.once('listening', resolve));
      const base = 'http://127.0.0.1:' + server.address().port;
      const cookieHeader = (res) => (res.headers.getSetCookie ? res.headers.getSetCookie() : []);
      const status = async (cookie = '') => (await fetch(base + '/api/auth/status', { headers: cookie ? { Cookie: cookie } : {} })).json();
      const login = async (password, cookie = '', extraHeaders = {}) => fetch(base + '/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders },
        body: JSON.stringify({ password }),
      });

      const out = {};
      out.initialStatus = await status();
      const first = await login('client-pass-1', '', { 'X-Forwarded-Proto': 'https, http' });
      out.firstStatus = first.status;
      out.firstCookies = cookieHeader(first);
      const deviceCookie = out.firstCookies.find((c) => c.startsWith('voice_studio_client_device=')).split(';')[0];
      const authCookie = out.firstCookies.find((c) => c.startsWith('voice_studio_auth=')).split(';')[0];
      out.afterBindStatus = await status(authCookie + '; ' + deviceCookie);
      out.bindMode = fs.statSync(bindFile).mode & 0o777;
      out.otherDeviceStatus = (await login('client-pass-1')).status;
      out.wrongCookieStatus = (await login('client-pass-1', 'voice_studio_client_device=wrong')).status;
      out.sameDeviceStatus = (await login('client-pass-1', deviceCookie)).status;

      const openBackup = (cookie, password) => fetch(base + '/api/storage/portable-backup/open', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-voice-studio': '1', cookie }, body: JSON.stringify({ password }),
      });
      const ownerCookie = cookieHeader(await login('owner-pass-test'))[0].split(';')[0];
      const opened = await openBackup(ownerCookie, 'backup-pass-test');
      const [backupCookie] = cookieHeader(opened);
      const download = async (cookie) => (await fetch(base + '/api/storage/portable-backup', { headers: { cookie } })).status;
      out.backup = {
        client: (await openBackup(authCookie + '; ' + deviceCookie, 'backup-pass-test')).status,
        nobody: (await openBackup('', 'backup-pass-test')).status,
        ownerWithLoginPassword: (await openBackup(ownerCookie, 'owner-pass-test')).status,
        owner: opened.status,
        cookie: backupCookie,
        cookieAlone: await download(backupCookie.split(';')[0]),
        clientWithCookie: await download([authCookie, deviceCookie, backupCookie.split(';')[0]].join('; ')),
        ownerWithoutCookie: await download(ownerCookie),
      };

      process.env.CLIENT_PASSWORD = 'client-pass-2';
      out.afterRotateStatus = await status(authCookie + '; ' + deviceCookie);
      out.rebindAfterRotateStatus = (await login('client-pass-2')).status;
      out.finalStatus = await status();

      delete process.env.APP_PASSWORD;
      delete process.env.CLIENT_PASSWORD;
      const locked = await login('anything');
      out.withoutPasswords = { status: locked.status, error: (await locked.json()).error };

      fs.writeFileSync(path.join(process.env.DATA_DIR, 'out.json'), JSON.stringify(out));
      server.close();
      process.exit(0);
    };
    run().catch((err) => { console.error(err); process.exit(1); });
  `;

  await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      NODE_ENV: 'production',
      APP_PASSWORD: 'owner-pass-test',
      CLIENT_PASSWORD: 'client-pass-1',
      BACKUP_PASSWORD: 'backup-pass-test',
    },
    timeout: 20_000,
  });

  const out = JSON.parse(fs.readFileSync(path.join(dataDir, 'out.json'), 'utf8'));
  assert.equal(out.initialStatus.clientBound, false, 'corrupt binding record must not report clientBound');
  assert.equal(out.firstStatus, 200);
  assert.ok(out.firstCookies.every((c) => /HttpOnly/i.test(c) && /SameSite=Strict/i.test(c) && /;\s*Secure/i.test(c)));
  assert.equal(out.afterBindStatus.authenticated, true);
  assert.equal(out.afterBindStatus.role, 'client');
  assert.equal(out.afterBindStatus.clientBound, true);
  assert.equal(out.bindMode, 0o600);
  assert.equal(out.otherDeviceStatus, 403);
  assert.equal(out.wrongCookieStatus, 403);
  assert.equal(out.sameDeviceStatus, 200);
  const { cookie: backupCookie, ...backup } = out.backup;
  assert.deepEqual(backup, { client: 403, nobody: 401, ownerWithLoginPassword: 403, owner: 200, cookieAlone: 401, clientWithCookie: 403, ownerWithoutCookie: 403 });
  assert.match(backupCookie, /^voice_studio_backup=[\w-]{40,}; Max-Age=600; Path=\/; HttpOnly; SameSite=Strict/);
  assert.equal(out.afterRotateStatus.authenticated, false);
  assert.equal(out.afterRotateStatus.clientBound, false, 'rotated CLIENT_PASSWORD must clear clientBound');
  assert.equal(out.rebindAfterRotateStatus, 200);
  assert.equal(out.finalStatus.clientBound, true);
  assert.equal(out.withoutPasswords.status, 503);
  assert.match(out.withoutPasswords.error, /No access password is set/, 'a missing setting is not called a wrong password');
});

test('browser and device profile data stays consistent across ws.properties, HTTP headers, and Client options', (t) => {
  const { Client } = require('@lng2004/discord.js-selfbot-v13');
  const {
    createHumanBehaviorSuite,
    PROFILE_CATALOG,
    buildHeadersForProfile,
    buildSuperPropertiesObject,
  } = require('../humanBehaviorModule');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-consistency-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const suite = createHumanBehaviorSuite({ dataDir: tmpDir });

  for (const entry of PROFILE_CATALOG) {
    const accountKey = `acct-${entry.id}`;
    const opts = suite.profileStore.makeClientOptions(accountKey, {}, { profileId: entry.id });
    const profile = opts.__humanProfile;
    const decodedSuper = JSON.parse(Buffer.from(opts.http.headers['x-super-properties'], 'base64').toString('utf8'));
    const expectedSuper = buildSuperPropertiesObject(profile);

    assert.deepEqual(decodedSuper, expectedSuper, `${entry.id}: x-super-properties must match profile`);
    assert.deepEqual(opts.ws.properties, expectedSuper, `${entry.id}: ws.properties must match x-super-properties`);
    assert.equal(opts.http.headers['User-Agent'], profile.browserUserAgent);
    assert.equal(opts.ws.headers['User-Agent'], profile.browserUserAgent);
    assert.equal(opts.http.headers['x-discord-locale'], profile.locale);
    assert.equal(opts.http.headers['x-discord-timezone'], profile.timezone);
    assert.ok(opts.http.headers['accept-language'].toLowerCase().startsWith(profile.locale.toLowerCase()));

    // No uppercase duplicate keys colliding with discord.js-selfbot-v13 APIRequest lowercase defaults
    assert.equal(opts.http.headers['X-Super-Properties'], undefined);
    assert.equal(opts.http.headers['Accept-Language'], undefined);
    assert.equal(opts.http.headers['X-Discord-Locale'], undefined);
    assert.equal(opts.http.headers['X-Discord-Timezone'], undefined);

    if (entry.browser === 'Safari' || entry.browser === 'Firefox') {
      assert.equal('sec-ch-ua' in opts.http.headers, true);
      assert.equal(opts.http.headers['sec-ch-ua'], undefined);
      assert.equal(opts.http.headers['sec-ch-ua-platform'], undefined);
      const standaloneHeaders = buildHeadersForProfile(profile);
      assert.equal('sec-ch-ua' in standaloneHeaders, false, `${entry.id}: standalone fetch headers must omit undefined sec-ch-ua`);
    } else {
      assert.ok(opts.http.headers['sec-ch-ua'], `${entry.id}: Chromium-based profile should include sec-ch-ua`);
      const expectedPlatform = entry.os === 'Mac OS X' ? '"macOS"' : '"Windows"';
      assert.equal(opts.http.headers['sec-ch-ua-platform'], expectedPlatform);
    }

    // Verify discord.js-selfbot-v13 Client preserves matching ws.properties
    const client = new Client(opts);
    try {
      assert.equal(client.options.ws.properties.os, profile.os);
      assert.equal(client.options.ws.properties.browser, profile.browser);
      assert.equal(client.options.ws.properties.os_version, profile.osVersion);
      assert.equal(client.options.ws.properties.browser_version, profile.browserVersion);
      assert.equal(client.options.ws.properties.browser_user_agent, profile.browserUserAgent);
      assert.equal(client.options.ws.properties.system_locale, profile.locale);
      assert.equal(client.options.ws.properties.client_build_number, profile.clientBuildNumber);
    } finally {
      client.destroy();
    }
  }
});

test('profileStore keeps legacy Discord Client profiles and migration contexts consistent', (t) => {
  const { createHumanBehaviorSuite, normalizeAccountKey } = require('../humanBehaviorModule');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-migrate-sync-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const legacyKey = normalizeAccountKey('legacy-discord');
  fs.writeFileSync(
    path.join(tmpDir, 'discord-client-profiles.json'),
    JSON.stringify({
      profiles: {
        [legacyKey]: {
          keyHash: legacyKey,
          profileId: 'win10-discord-130',
          os: 'Windows',
          osVersion: '10',
          browser: 'Discord Client',
          browserVersion: '1.0.9175',
          browserUserAgent:
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9175 Chrome/130.0.6723.137 Electron/33.2.0 Safari/537.36',
          clientBuildNumber: 348920,
          locale: 'ar',
          timezone: 'Africa/Cairo',
        },
      },
    }),
    'utf8'
  );

  const suite = createHumanBehaviorSuite({ dataDir: tmpDir });
  const normalized = suite.profileStore.getOrCreateProfile('legacy-discord');
  assert.equal(normalized.clientVersion, '1.0.9175');
  assert.equal(normalized.browserVersion, '33.2.0');
  assert.equal(normalized.osVersion, '10.0.19045');
  assert.equal(normalized.osArch, 'x64');

  // Migrating into an existing target account must keep profileStore and contextStore aligned
  suite.profileStore.getOrCreateProfile('target-acct', { profileId: 'macos-safari-18' });
  suite.contextStore.getOrCreateContext('target-acct', suite.profileStore.getOrCreateProfile('target-acct'));
  suite.profileStore.getOrCreateProfile('temp-acct', { profileId: 'win10-edge-131' });
  suite.contextStore.getOrCreateContext('temp-acct', suite.profileStore.getOrCreateProfile('temp-acct'));

  assert.equal(suite.profileStore.migrateAccountName('temp-acct', 'target-acct'), true);
  const targetProfile = suite.profileStore.getOrCreateProfile('target-acct');
  const targetCtx = suite.contextStore.getOrCreateContext('target-acct', targetProfile);
  assert.equal(targetProfile.profileId, 'macos-safari-18');
  assert.equal(targetCtx.profileId, targetProfile.profileId);
  assert.equal(targetCtx.contextProperties.locale, targetProfile.locale);
  assert.equal(targetCtx.contextProperties.timezone, targetProfile.timezone);
});

test('what is kept about an account has one key, follows a new name, and goes with the account', (t) => {
  const { createHumanBehaviorSuite, normalizeAccountKey } = require('../humanBehaviorModule');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-account-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { profileStore, contextStore, simulator, ...suite } = createHumanBehaviorSuite({ dataDir: tmpDir });
  const kept = () => [profileStore.profiles, contextStore.contexts, Object.fromEntries(simulator.accountStates)].map(Object.keys);
  const alice = normalizeAccountKey('alice');

  profileStore.makeClientOptions('temp');
  assert.equal(profileStore.getAccountContextSummary('temp').sessionId, null, 'only Discord assigns a session');
  simulator.stepDelayMs('temp', 'onStep');
  const pace = simulator.accountStates.get(normalizeAccountKey('temp'));
  suite.renameAccount('temp', 'alice');
  assert.deepEqual(kept(), [[alice], [alice], [alice]]);
  assert.equal(simulator.accountStates.get(alice), pace);
  for (const file of fs.readdirSync(tmpDir)) assert.equal(fs.statSync(path.join(tmpDir, file)).mode & 0o777, 0o600, file);

  simulator.stepDelayMs('temp', 'onStep');
  suite.renameAccount('temp', 'alice');
  assert.equal(simulator.accountStates.get(alice), pace, 'the account that has the name keeps its pace');

  suite.forgetAccount('alice');
  profileStore.makeClientOptions('');
  simulator.stepDelayMs('', 'onStep');
  suite.forgetAccount('');
  assert.deepEqual(kept(), [[], [], []]);
});

test('the steps of an account slow down while it is busy and recover after a rest', (t) => {
  const { HumanBehaviorSimulator } = require('../humanBehaviorModule');
  const simulator = new HumanBehaviorSimulator({ profileStore: {} });
  const minutes = (count) => t.mock.timers.tick(count * 60_000);
  t.mock.timers.enable({ apis: ['Date'] });
  for (let step = 0; step < 18; step += 1) { simulator.stepDelayMs('alice', 'rotStep'); minutes(10); }
  assert.equal(simulator.getSessionFatigueMultiplier('alice'), 1.45);
  minutes(6);
  simulator.stepDelayMs('alice', 'rotStep');
  assert.equal(simulator.getSessionFatigueMultiplier('alice'), 1);
});

test('the voice connection of the login library is used only when it can encrypt calls', () => {
  const { loginLibrarySupportsDave } = require('../server');
  assert.equal(loginLibrarySupportsDave({ dependencies: { ws: '^8.0.0' } }), false);
  assert.equal(loginLibrarySupportsDave({ optionalDependencies: { '@snazzah/davey': '^0.1.0' } }), true);
  assert.equal(loginLibrarySupportsDave(undefined), false);
  const installed = require('@lng2004/discord.js-selfbot-v13/package.json');
  assert.equal(loginLibrarySupportsDave(installed), false, 'when this changes, retest the primary media transport');
});

test('closing a media streamer removes only its own listeners', () => {
  const { createAccountStreamer, closeStreamer } = require('../server');
  const client = new EventEmitter();
  const own = () => {};
  client.on('raw', own);
  const order = [];
  class Streamer {
    constructor(owner) {
      owner.on('raw', () => {});
      owner.on('raw', () => {});
      this._voiceConnection = { stop() { order.push('voice'); } };
    }
    get voiceConnection() { return this._voiceConnection; }
    stopStream() { order.push('stream'); }
  }
  const streamer = createAccountStreamer(Streamer, client);
  assert.equal(client.listenerCount('raw'), 3);
  closeStreamer(streamer);
  closeStreamer(streamer);
  assert.deepEqual(client.listeners('raw'), [own]);
  assert.deepEqual(order, ['stream', 'voice', 'stream']);
});

test('accounts whose names share a beginning keep separate sessions', () => {
  const { keyBelongsToAccount } = require('../server');
  assert.equal(keyBelongsToAccount('sara__123', 'sara'), true);
  assert.equal(keyBelongsToAccount('sara__2__123', 'sara'), false);
  assert.equal(keyBelongsToAccount('sara__2__123', 'sara__2'), true);
});
