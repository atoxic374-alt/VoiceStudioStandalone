'use strict';
// Camera and Go Live from the request to the picture: the real server and the real
// streaming library, on the simulated Discord and a voice server on this machine.
Object.assign(process.env, { MEDIA_JOIN_TIMEOUT_MS: '10000', MEDIA_WEBRTC_TIMEOUT_MS: '6000', MEDIA_START_GAP_MS: '0', MEDIA_START_PATIENCE_MS: '0', MEDIA_SETTLE_DELAY_MS: '0' });
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const ffmpeg = require('ffmpeg-static');
const app = require('./helpers/app');
const { FakeVoiceServer } = require('./helpers/fake-voice-server');
const { PictureSender, splitPictures, PICTURE_FILE } = require('../mediaTransport');
const { discord, server, atDiscord, get, join, post, sleep, until } = app;
const { HUB, LOUNGE, GAMING, DUO } = app.places;

const voice = new FakeVoiceServer(discord);
const userOf = (name) => discord.users.get(name);
const stateOf = (name) => discord.voice.get(userOf(name).id);
const socketsOf = (name) => voice.sockets.filter((host) => host.startsWith(`${name}.`)).length;
const outcomesOf = async (name) => (await get('/api/voice/media-outcomes')).outcomes.filter(({ account }) => account === name);
const sending = (name, kind) => until(() => voice.live(name, kind)?.frames > 3, `a picture from ${name}`, 15_000);

/** Logs an account in as the dashboard does and puts it into a room. It has a voice server of its own. */
async function enter(name, channelId = LOUNGE) {
  const user = userOf(name) || discord.addUser(name, { guilds: [HUB] });
  user.voiceEndpoint = `${name}.voice.test:443`;
  const answer = await post('/api/discord/connect', { name, token: user.token });
  assert.equal(answer.success, true, answer.error);
  const [joined] = await join([name], HUB, channelId);
  assert.equal(joined.ok, true, joined.error);
}
async function show(name, flags) {
  const { operationId } = await post('/api/voice/state', { accounts: [name], ...flags });
  const { result } = await until(async () => { const state = await get(`/api/voice/state/operations/${operationId}`); return !state.pending && state; }, `the new state of ${name}`, 40_000);
  return result.results[0];
}
async function goLive(name, flags = { selfVideo: true }) {
  const result = await show(name, flags);
  assert.equal(result.ok, true, result.error);
  await sending(name, flags.selfStream ? 'stream' : 'voice');
}
/** The H.264 stream inside of RTP packets. */
function assemble(packets) {
  const units = [];
  for (const packet of packets) {
    let start = 12 + (packet[0] & 0x0f) * 4;
    if (packet[0] & 0x10) start += 4 + packet.readUInt16BE(start + 2) * 4;
    const payload = packet.subarray(start);
    const type = payload[0] & 0x1f;
    if (type < 24) units.push(payload);
    else if (type === 24) for (let at = 1; at < payload.length; at += 2 + payload.readUInt16BE(at)) units.push(payload.subarray(at + 2, at + 2 + payload.readUInt16BE(at)));
    else if (payload[1] & 0x80) units.push(Buffer.concat([Buffer.from([(payload[0] & 0xe0) | (payload[1] & 0x1f)]), payload.subarray(2)]));
    else units.push(Buffer.concat([units.pop(), payload.subarray(2)]));
  }
  return Buffer.concat(units.flatMap((unit) => [Buffer.from([0, 0, 0, 1]), unit]));
}
/** The brightness of every point of every picture. */
const decode = (stream) => execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-f', 'h264', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { input: stream, maxBuffer: 2 ** 28, stdio: ['pipe', 'pipe', 'ignore'] });

before(async () => { await voice.start(); await app.start(); });
after(async () => { await app.stop(); voice.stop(); });

describe('camera and Go Live', { concurrency: 4 }, () => {
  test('viewers get a black picture, 15 times a second', async () => {
    await enter('cam');
    await goLive('cam');
    assert.deepEqual([stateOf('cam').self_video, stateOf('cam').self_stream, atDiscord('cam').room], [true, false, LOUNGE]);
    const { media, video, speaking } = voice.live('cam');
    assert.deepEqual([video.active, video.max_framerate, video.max_resolution.width, video.max_resolution.height, speaking > 0], [true, 15, 640, 360, true]);
    const [from, had] = [performance.now(), media.frames];
    await sleep(2000);
    const perSecond = (media.frames - had) / ((performance.now() - from) / 1000);
    assert.ok(perSecond > 13 && perSecond < 17, `${perSecond} pictures a second`);
    const pictures = decode(assemble(media.packets));
    assert.equal(pictures.length % (640 * 360), 0);
    assert.ok(pictures.length / (640 * 360) >= 30, 'every picture can be read');
    assert.ok(pictures.every((point) => point <= 17), 'and is black');
  });

  test('one mode follows the other, and the last one leaves nothing open', async () => {
    await enter('switcher');
    const { client } = server.clients.get('switcher');
    const listeners = client.listenerCount('raw');
    for (let round = 0; round < 2; round += 1) {
      await goLive('switcher', { selfStream: true });
      assert.deepEqual([stateOf('switcher').self_video, stateOf('switcher').self_stream], [false, true]);
      await goLive('switcher', { selfVideo: true });
      assert.deepEqual([stateOf('switcher').self_video, stateOf('switcher').self_stream], [true, false]);
      await until(() => voice.of('switcher', 'stream').every(({ open }) => !open), 'the end of the stream');
    }
    assert.equal((await show('switcher', { selfMute: true })).ok, true);
    await until(() => [...voice.of('switcher'), ...voice.of('switcher', 'stream')].every(({ open }) => !open), 'the end of every connection');
    assert.deepEqual([stateOf('switcher').self_video, stateOf('switcher').self_stream, atDiscord('switcher')], [false, false, { room: LOUNGE, mute: true, deaf: false }]);
    assert.equal(client.listenerCount('raw'), listeners);
  });

  test('a screen share that Discord refuses says why at once', async () => {
    const reasons = { 'no-right': 'unauthorized', 'full-stream': 'stream_full', 'too-often': 'safety_guild_rate_limited' };
    const results = await Promise.all(Object.entries(reasons).map(async ([name, reason]) => {
      await enter(name);
      userOf(name).refuseStream = reason;
      const from = Date.now();
      const { ok, error } = await show(name, { selfStream: true });
      assert.deepEqual([ok, error, atDiscord(name).room], [false, `Discord refused the screen share (${reason})`, LOUNGE]);
      assert.ok(Date.now() - from < 5000);
      const [{ paused, nextTryMs }] = await outcomesOf(name);
      return [paused ? 'waits for the user' : `again in ${nextTryMs > 60_000 ? 'minutes' : 'seconds'}`, discord.streamRequests.filter(({ user, op }) => user === name && op === 18).length];
    }));
    assert.deepEqual(results, [['waits for the user', 1], ['again in seconds', 2], ['again in minutes', 1]]);
  });

  test('a voice server that cannot be reached is tried a few times, not without end', async () => {
    await enter('unlucky');
    voice.unreachable.add('unlucky.voice.test');
    const { ok, error } = await show('unlucky', { selfVideo: true });
    assert.deepEqual([ok, error], [false, 'The voice server of Discord could not be reached']);
    assert.equal(socketsOf('unlucky'), 6);
    assert.deepEqual([atDiscord('unlucky').room, stateOf('unlucky').self_video], [LOUNGE, false], 'the account stays in its room without a camera icon');
    const [{ outcome, nextTryMs }] = await outcomesOf('unlucky');
    assert.ok(outcome === 'failed' && nextTryMs > 10_000);
  });

  test('a camera survives a network failure of some seconds', async () => {
    await enter('traveller');
    await goLive('traveller');
    const { media } = voice.live('traveller');
    voice.unreachable.add('traveller.voice.test');
    voice.live('traveller').cut();
    await sleep(2500);
    assert.ok(socketsOf('traveller') <= 4, `${socketsOf('traveller')} sockets`);
    voice.unreachable.delete('traveller.voice.test');
    const connection = await until(() => voice.of('traveller').find(({ open }) => open), 'the connection', 10_000);
    assert.deepEqual([connection.resumed, connection.media === media], [1, true], 'the same picture goes on');
    const { frames } = media;
    await until(() => media.frames > frames + 3, 'more pictures');
    assert.equal((await outcomesOf('traveller')).length, 1, 'nobody has to hear about it');
  });

  test('what Discord ends starts again within seconds', async () => {
    await Promise.all([enter('cut-off'), enter('ended')]);
    await Promise.all([goLive('cut-off'), goLive('ended', { selfStream: true })]);
    voice.live('cut-off').drop(4014, 'Disconnected');
    const old = voice.live('ended', 'stream');
    discord.endStream('ended', 'stream_ended');
    await until(() => voice.of('cut-off').length === 2 && voice.live('cut-off')?.frames > 3, 'the camera', 5000);
    await until(() => !old.open && voice.live('ended', 'stream')?.frames > 3, 'the stream', 5000);
    assert.deepEqual([stateOf('cut-off').self_video, stateOf('ended').self_stream], [true, true]);
    const [cutOff] = (await outcomesOf('cut-off')).filter(({ outcome }) => outcome === 'interrupted');
    const [ended] = (await outcomesOf('ended')).filter(({ outcome }) => outcome === 'interrupted');
    assert.deepEqual([cutOff.error, ended.error], ['Discord closed the media voice connection (code 4014: Disconnected)', 'Discord ended the screen share (stream_ended)']);
    assert.ok(cutOff.nextTryMs <= 1000 && ended.nextTryMs <= 1000);
  });

  test('a moderator moves an account that is live: the picture follows, the account never goes back', async () => {
    await Promise.all([enter('moved'), enter('moved-late')]);
    await Promise.all([goLive('moved', { selfStream: true }), goLive('moved-late')]);
    await Promise.all(['moved', 'moved-late'].map(async (name) => {
      const before = discord.voiceRequests.length;
      // The voice server may be faster than the Gateway.
      if (name === 'moved-late') { voice.live(name).drop(4014, 'Disconnected'); await sleep(300); }
      discord.setVoice(userOf(name).id, { ...stateOf(name), channel_id: GAMING, self_video: false, self_stream: false });
      const kind = name === 'moved' ? 'stream' : 'voice';
      const connections = voice.of(name, kind).length;
      await until(() => voice.of(name, kind).length > connections && voice.live(name, kind)?.frames > 3, `the picture of ${name} in the new room`, 10_000);
      assert.equal(atDiscord(name).room, GAMING);
      assert.deepEqual(discord.voiceRequests.slice(before).filter(({ user, channel_id: room }) => user === name && room === LOUNGE), []);
    }));
  });

  test('a camera or stream goes along when the user moves the account, and stays when Discord does not', async () => {
    await Promise.all([enter('guest'), enter('held')]);
    await Promise.all([goLive('guest'), goLive('held', { selfStream: true })]);
    userOf('held').ignoreVoice = true;
    const [[moved], held] = await Promise.all([join(['guest'], HUB, GAMING), server.moveAccount('held', HUB, GAMING, { keepVoiceFlags: true })]);
    userOf('held').ignoreVoice = false;
    assert.deepEqual([moved.ok, held.ok], [true, false]);
    await until(() => voice.of('guest').length === 2 && voice.live('guest')?.frames > 3, 'the camera in the new room', 8000);
    await until(() => voice.of('held', 'stream').length === 2 && voice.live('held', 'stream')?.frames > 3, 'the stream in the old room', 8000);
    assert.deepEqual([atDiscord('guest').room, stateOf('guest').self_video], [GAMING, true]);
    assert.deepEqual([atDiscord('held').room, stateOf('held').self_stream], [LOUNGE, true]);
    // Mute or deafen in the request is another state, which ends the camera.
    assert.equal((await join(['guest'], HUB, LOUNGE, { selfMute: true }))[0].ok, true);
    await sleep(1500);
    assert.deepEqual([atDiscord('guest'), voice.live('guest')], [{ room: LOUNGE, mute: true, deaf: false }, null]);
  });

  test('an account that somebody removes from its room stays outside', async () => {
    await enter('removed');
    await sleep(1300); // the login looks once whether the account has to go back into its room
    await goLive('removed');
    const before = discord.voiceRequests.length;
    voice.live('removed').drop(4014, 'Disconnected');
    await sleep(100);
    discord.setVoice(userOf('removed').id, null);
    await until(() => !server.voiceSessions.has(`removed__${HUB}`) && [...server.voiceSessions.values()].every(({ name }) => name !== 'removed'), 'the end of its session');
    await sleep(1500);
    assert.equal(atDiscord('removed'), null);
    assert.deepEqual(discord.voiceRequests.slice(before).filter(({ user, channel_id: room }) => user === 'removed' && room), []);
    assert.equal((await outcomesOf('removed'))[0].nextTryMs, undefined, 'the page promises no other try');
  });

  test('an account that loses its place while the camera starts comes back when there is one', async () => {
    await enter('small-room', DUO);
    discord.addUser('newcomer', { guilds: [HUB] });
    const left = until(() => !stateOf('small-room'), 'the account to leave for a moment');
    const starting = show('small-room', { selfVideo: true });
    await left;
    discord.setVoice(userOf('newcomer').id, { guild_id: HUB, channel_id: DUO, self_mute: false, self_deaf: false, self_video: false, self_stream: false, session_id: 'elsewhere' });
    const { ok, error } = await starting;
    assert.deepEqual([ok, error, atDiscord('small-room')], [false, 'Voice channel is full', null]);
    discord.setVoice(userOf('newcomer').id, null);
    await until(() => atDiscord('small-room')?.room === DUO, 'its room', 8000);
    assert.ok((await outcomesOf('small-room'))[0].nextTryMs > 0);
  });

  test('a new Gateway session brings the camera back with the room', async () => {
    await enter('reconnected');
    await goLive('reconnected');
    const connections = voice.of('reconnected').length;
    discord.identify(server.clients.get('reconnected').client, userOf('reconnected'));
    await until(() => voice.of('reconnected').length > connections && voice.live('reconnected')?.frames > 3, 'the camera', 10_000);
    assert.deepEqual([atDiscord('reconnected').room, stateOf('reconnected').self_video], [LOUNGE, true]);
  });

  test('a login brings back the camera and the stream that were on before', async () => {
    for (const [name, flags] of [['returning-cam', { selfVideo: true }], ['returning-live', { selfStream: true }]]) {
      server.voiceSessions.set(`${name}__${HUB}`, { name, guildId: HUB, channelId: GAMING, selfMute: true, selfDeaf: false, selfVideo: false, selfStream: false, ...flags, updatedAt: Date.now() });
      const user = discord.addUser(name, { guilds: [HUB] });
      user.voiceEndpoint = `${name}.voice.test:443`;
      assert.equal((await post('/api/discord/connect', { name, token: user.token })).success, true);
    }
    await Promise.all([sending('returning-cam'), sending('returning-live', 'stream')]);
    assert.deepEqual([atDiscord('returning-cam'), stateOf('returning-cam').self_video], [{ room: GAMING, mute: true, deaf: false }, true]);
    assert.deepEqual([atDiscord('returning-live'), stateOf('returning-live').self_stream], [{ room: GAMING, mute: true, deaf: false }, true]);
  });

  test('Discord moves the room to another voice server', async () => {
    await enter('relocated');
    await goLive('relocated');
    userOf('relocated').voiceEndpoint = 'other.voice.test:443';
    discord.sendVoiceServer(userOf('relocated').id);
    await until(() => voice.sockets.includes('other.voice.test') && voice.of('relocated').length > 1 && voice.live('relocated')?.frames > 3, 'the camera on the other server', 8000);
    assert.equal(stateOf('relocated').self_video, true);
  });

  test('Discord has no voice server at first', async () => {
    await enter('patient');
    userOf('patient').voiceEndpoint = null;
    const starting = show('patient', { selfVideo: true });
    await until(() => !stateOf('patient'), 'the account to leave for a moment');
    await until(() => stateOf('patient'), 'the account to come back');
    await sleep(300);
    assert.equal(socketsOf('patient'), 0);
    userOf('patient').voiceEndpoint = 'patient.voice.test:443';
    discord.sendVoiceServer(userOf('patient').id);
    assert.deepEqual([(await starting).ok, socketsOf('patient')], [true, 1]);
  });
});

test('the watchdog gives a camera its lost icon back and leaves the picture alone', async () => {
  await enter('no-icon');
  await goLive('no-icon');
  const connection = voice.live('no-icon');
  discord.setVoice(userOf('no-icon').id, { ...stateOf('no-icon'), self_video: false });
  await server.runVoiceWatchdog();
  await server.runVoiceWatchdog();
  await until(() => stateOf('no-icon').self_video, 'the icon');
  assert.equal(voice.live('no-icon'), connection);
  assert.deepEqual((await outcomesOf('no-icon')).map(({ outcome }) => outcome), ['started']);
});

test('the pictures of the file are one second, and the first needs no other', () => {
  const file = require('node:fs').readFileSync(PICTURE_FILE);
  const pictures = splitPictures(file);
  assert.equal(pictures.length, 15);
  assert.deepEqual(Buffer.concat(pictures), file);
  assert.equal(decode(pictures[0]).length, 640 * 360);
  assert.equal(decode(file).length, 15 * 640 * 360);
});

test('a failed picture is not the end, and a lost connection is told once', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const sent = [];
  let fail = false;
  const connection = {
    ready: true, setPacketizer() {}, mediaConnection: { setSpeaking() {}, setVideoAttributes() {} },
    sendVideoFrame: (picture, ms) => { if (fail) throw new Error('refused'); sent.push([picture.length, Math.round(ms)]); },
  };
  const ends = [];
  const sender = () => new PictureSender({ voiceConnection: {} }, connection, (error) => ends.push(error.message));
  const pictures = splitPictures(require('node:fs').readFileSync(PICTURE_FILE)).map(({ length }) => length);

  const first = sender();
  for (const now of [100, 101, 102, 102, 105]) first.send(now);
  assert.deepEqual(sent.splice(0), [[pictures[0], 67], [pictures[1], 67], [pictures[2], 67], [pictures[3], 200]], 'one picture for each moment, dated by the real time');
  fail = true;
  first.send(106);
  fail = false;
  first.send(107);
  assert.deepEqual(sent.splice(0).map(([length]) => length), [pictures[0]], 'after a gap the viewers get a whole picture');
  connection.ready = false;
  for (let second = 0; second < 9; second += 1) { first.send(200 + second); t.mock.timers.tick(1000); }
  connection.ready = true;
  first.send(300);
  assert.deepEqual([ends, sent.splice(0).map(([length]) => length)], [[], [pictures[0]]]);
  connection.ready = false;
  for (let second = 0; second < 13; second += 1) { first.send(400 + second); t.mock.timers.tick(1000); }
  assert.deepEqual(ends.splice(0), ['The media connection to Discord was lost']);

  connection.ready = true;
  fail = true;
  const second = sender();
  for (let now = 500; now < 700; now += 1) second.send(now);
  assert.deepEqual(ends, ['refused']);
});
