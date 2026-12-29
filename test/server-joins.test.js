'use strict';
// Joining a server by invite on a simulated Discord: what the account is asked, what
// Discord refuses, what is left to the person, and several accounts one after another.
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.Limit = '100'; // accounts, read when the server starts
const app = require('./helpers/app');
const { HumanBehaviorSimulator } = require('../humanBehaviorModule');
const { FakeDiscord, discord, server, get, post, join, until, eventsOf } = app;

HumanBehaviorSimulator.prototype.stepDelayMs = () => 0; // The tests skip only the waiting.
before(app.start);
after(app.stop);

let servers = 0;
/** A new server with one voice room and an invite named `code`. */
function serverFor(code, { afterMs, flags, ...details } = {}) {
  const number = String(servers += 1).padStart(3, '0');
  const guild = { id: `710000000000000${number}`, room: `720000000000000${number}` };
  discord.addGuild({ id: guild.id, name: `Server ${code}`, features: ['GUILD_TAGS'], tag: 'JOIN', badge: 'aa11', channels: [{ id: guild.room, name: 'Room' }], ...details });
  discord.addInvite(code, guild.id, { afterMs, flags });
  return guild;
}
/** Links accounts as the page does it. They are in one other server. */
async function link(...names) {
  for (const name of names) assert.equal((await post('/api/discord/connect', { name, token: discord.addUser(name, { guilds: [app.places.FRIENDS] }).token })).name, name);
}
const requestsOf = (name, method, pattern) => discord.requests.filter((request) => request.user === name && request.method === method && pattern.test(request.endpoint));
const invitesUsed = (name) => requestsOf(name, 'POST', /^\/invites\//).length;
const record = async (name) => (await get('/api/ts/joins')).processes.find(({ account }) => account === name);
const enter = (name, code, postJoin = { acceptRules: true, applyTag: true }) => post('/api/ts/join-server', { account: name, inviteUrl: `https://discord.gg/${code}`, postJoin });
const tagOf = (name) => discord.users.get(name).primaryGuild?.identity_guild_id;
const refuse = (code, answer) => discord.answers.push(({ method, endpoint }) => (method === 'POST' && endpoint === `/invites/${code}` ? answer() : undefined));

const QUESTIONS = [
  { id: '1', title: 'What do you play?', type: 0, single_select: true, required: true, in_onboarding: true, options: [{ id: '11', title: 'Football' }, { id: '12', title: 'Chess' }] },
  { id: '2', title: 'Anything else?', type: 0, single_select: false, required: false, in_onboarding: true, options: [{ id: '21', title: 'Music' }] },
  { id: '3', title: 'Only in the channel list', type: 0, single_select: true, required: true, in_onboarding: false, options: [{ id: '31', title: 'News' }] },
];

describe('one account', { concurrency: 32 }, () => {
  test('joins with one request and sets the tag', async () => {
    const guild = serverFor('open');
    await link('open');
    const answer = await enter('open', 'open');
    assert.equal(answer.joined && answer.verified, true, JSON.stringify(answer));
    assert.equal(invitesUsed('open'), 1);
    assert.equal(tagOf('open'), guild.id);
    const { status, needs, rulesAccepted, answers, problems, postJoin } = await record('open');
    assert.deepEqual({ status, needs, rulesAccepted, answers, problems }, { status: 'done', needs: null, rulesAccepted: false, answers: [], problems: [] });
    assert.equal(postJoin.tag.status, 'done');
    assert.equal(discord.requests.some(({ user, endpoint }) => user === 'open' && /onboarding|verification|requests/.test(endpoint)), false, 'nothing is asked for that this server does not have');
    assert.deepEqual(discord.requests.filter(({ user, context }) => user === 'open' && context).map(({ endpoint }) => endpoint), ['/invites/open'], 'no other request claims to be a join');
  });

  test('accepts the rules, takes the first answer of a required question, and shows both', async () => {
    const guild = serverFor('rules', { admission: 'rules', questions: QUESTIONS });
    await link('rules');
    const answer = await enter('rules', 'rules');
    assert.equal(answer.verified, true, JSON.stringify(answer));
    assert.equal(discord.guilds.get(guild.id).pending.size, 0);
    assert.deepEqual(discord.guilds.get(guild.id).chosen.get('rules'), ['11'], 'optional questions and those outside of joining stay open');
    const { needs, rulesAccepted, answers, problems } = await record('rules');
    assert.deepEqual({ needs, rulesAccepted, answers, problems }, { needs: null, rulesAccepted: true, answers: [{ question: 'What do you play?', answer: 'Football' }], problems: [] });
    assert.equal(tagOf('rules'), guild.id);
    assert.equal((await join(['rules'], guild.id, guild.room))[0].ok, true);
  });

  test('leaves the rules to the person unless told otherwise, and continues once they accept', async () => {
    const guild = serverFor('own', { admission: 'rules', questions: QUESTIONS });
    await link('own');
    assert.equal((await enter('own', 'own', {})).needs, 'rules');
    assert.equal(requestsOf('own', 'PUT', /requests/).length + requestsOf('own', 'POST', /onboarding/).length, 0);
    const [refused] = await join(['own'], guild.id, guild.room);
    assert.match(refused.error, /لم يكمل الحساب انضمامه/);
    discord.acceptRules('own', guild.id);
    assert.equal((await until(async () => { const now = await record('own'); return !now.needs && now; }, 'the accepted rules')).status, 'done');
    assert.equal((await join(['own'], guild.id, guild.room))[0].ok, true);
  });

  test('completes an account that is inside but has not accepted the rules', async () => {
    const guild = serverFor('inside', { admission: 'rules' });
    await link('inside');
    discord.admit('inside', guild.id);
    const answer = await enter('inside', 'inside');
    assert.deepEqual([answer.alreadyJoined, answer.needs, answer.rulesAccepted], [true, null, true]);
    assert.equal(invitesUsed('inside'), 0);
  });

  test('never makes up a written answer', async () => {
    const written = [{ field_type: 'TERMS', label: 'Rules', required: true, values: ['Be kind'] }, { field_type: 'TEXT_INPUT', label: 'Why do you want to join?', required: true }];
    const guild = serverFor('written', { admission: 'approval', form: written });
    await link('written');
    const answer = await enter('written', 'written');
    assert.deepEqual([answer.verified, answer.needs, answer.rulesAccepted], [false, 'approval', false]);
    assert.equal(discord.guilds.get(guild.id).requests.size, 0);
    assert.match((await record('written')).problems[0].text, /إجابة مكتوبة/);
  });

  test('sends a request for approval and goes on when the staff agrees', async () => {
    const form = [{ field_type: 'TERMS', label: 'Rules', required: true, values: ['Be kind'] }, { field_type: 'MULTIPLE_CHOICE', label: 'Where are you from?', required: true, choices: ['Riyadh', 'Kuwait'] }, { field_type: 'TEXT_INPUT', label: 'Anything to add?', required: false }];
    const guild = serverFor('approval', { admission: 'approval', form, questions: QUESTIONS });
    await link('approval');
    assert.equal((await enter('approval', 'approval')).needs, 'staff');
    assert.deepEqual(discord.guilds.get(guild.id).requests.get('approval'), [true, 0, undefined]);
    assert.equal((await record('approval')).status, 'pending');
    discord.admit('approval', guild.id);
    const done = await until(async () => { const now = await record('approval'); return now.postJoin && now; }, 'the approved account');
    assert.deepEqual([done.status, done.needs, done.answers.map(({ answer }) => answer)], ['done', null, ['Riyadh', 'Football']]);
    assert.equal(tagOf('approval'), guild.id);
    assert.equal(invitesUsed('approval'), 1);
  });

  test('opens a server that lets nobody in before the rules', async () => {
    const guild = serverFor('gate', { admission: 'gate' });
    await link('gate');
    const answer = await enter('gate', 'gate');
    assert.deepEqual([answer.verified, answer.needs, answer.rulesAccepted], [true, null, true], JSON.stringify(answer));
    assert.equal(tagOf('gate'), guild.id);
  });

  test('stays a member when an answer fails, and says which one', async () => {
    const guild = serverFor('half', { admission: 'rules', questions: QUESTIONS });
    await link('half');
    discord.answers.push(({ endpoint }) => (endpoint === `/guilds/${guild.id}/onboarding` ? FakeDiscord.json(403, { message: 'Missing Permissions', code: 50013 }) : undefined));
    const answer = await enter('half', 'half');
    assert.deepEqual([answer.verified, answer.needs, answer.rulesAccepted], [true, null, true]);
    const { problems } = await record('half');
    assert.deepEqual(problems.map(({ step }) => step), ['questions']);
    assert.match(problems[0].text, /Missing Permissions/);
  });

  test('is confirmed when Discord announces the server late, without a second request', async () => {
    const guild = serverFor('late', { afterMs: 9000 });
    await link('late');
    const answer = await enter('late', 'late');
    assert.deepEqual([answer.verified, answer.success], [false, true]);
    assert.equal((await record('late')).status, 'pending');
    await until(() => tagOf('late') === guild.id, 'the tag after the late membership');
    assert.equal((await record('late')).status, 'done');
    assert.equal(invitesUsed('late'), 1);
  });

  test('says that a guest leaves again', async () => {
    serverFor('guest', { flags: 1 });
    await link('visitor');
    const answer = await enter('visitor', 'guest');
    assert.equal(answer.guest, true);
    assert.match(answer.message, /ضيفًا/);
  });

  test('sends nothing for paused and expired invites', async () => {
    serverFor('paused', { features: ['INVITES_DISABLED'] });
    await link('paused', 'expired');
    assert.match((await enter('paused', 'paused')).error, /أوقفت إدارة السيرفر الدخول/);
    assert.match((await enter('expired', 'expired')).error, /منتهي الصلاحية/);
    assert.equal(invitesUsed('paused') + invitesUsed('expired'), 0);
  });

  for (const [code, status, body, reason, needs] of [
    ['suspicious', 403, { message: 'Unknown Message', code: 10008 }, /نشاطًا غير معتاد/, 'byHand'],
    ['captcha', 400, { captcha_key: ['captcha-required'], captcha_sitekey: 'x', captcha_service: 'hcaptcha' }, /CAPTCHA/, 'byHand'],
    ['limited', 403, { message: 'Access to joining new servers has been limited', code: 340015 }, /قيّد Discord/],
    ['full', 400, { message: 'Maximum number of guilds reached (100)', code: 30001 }, /الحد الأقصى من السيرفرات/],
    ['banned', 403, { message: 'The user is banned from this guild.', code: 40007 }, /محظور/],
    ['unverified', 403, { message: 'You need to verify your account', code: 40002 }, /توثيق/],
  ]) {
    test(`asks once and explains the refusal: ${code}`, async () => {
      serverFor(code);
      await link(code);
      refuse(code, () => FakeDiscord.json(status, body));
      const answer = await enter(code, code);
      assert.equal(answer.success, false);
      assert.match(answer.error, reason);
      assert.equal(answer.needs, needs ?? null);
      assert.equal(invitesUsed(code), 1);
    });
  }

  test('explains an outage of Discord', async () => {
    serverFor('outage');
    await link('outage');
    refuse('outage', () => FakeDiscord.json(503, { message: 'Service Unavailable' }));
    const answer = await enter('outage', 'outage');
    assert.equal(answer.status, 503);
    assert.match(answer.error, /خوادم Discord لا ترد/);
  });

  test('goes on by itself after the person joined in the Discord app, and answers nothing for them', async () => {
    const guild = serverFor('byhand', { admission: 'rules', questions: QUESTIONS });
    await link('byhand');
    refuse('byhand', () => FakeDiscord.json(403, { message: 'Unknown Message', code: 10008 }));
    await enter('byhand', 'byhand');
    discord.admit('byhand', guild.id);
    const inside = await until(async () => { const now = await record('byhand'); return now.postJoin && now; }, 'the account that joined by hand');
    assert.deepEqual([inside.status, inside.needs, inside.postJoin.tag.status], ['done', 'rules', 'done']);
    assert.equal(discord.guilds.get(guild.id).requests.size + discord.guilds.get(guild.id).chosen.size, 0, 'the person is answering in the app');
    discord.acceptRules('byhand', guild.id);
    assert.equal((await record('byhand')).needs, null);
  });

  test('reports a long limit at once and waits for a short one', async () => {
    serverFor('long');
    serverFor('short');
    await link('long', 'short');
    const limit = (seconds) => FakeDiscord.json(429, { message: 'You are being rate limited.', retry_after: seconds, global: false }, { 'retry-after': String(seconds) });
    refuse('long', () => limit(600));
    let first = true;
    refuse('short', () => { const limited = first; first = false; return limited ? limit(1) : undefined; });
    const [long, short] = await Promise.all([enter('long', 'long'), enter('short', 'short')]);
    assert.equal(long.status, 429);
    assert.ok(Math.abs((await record('long')).retryAt - Date.now() - 600_000) < 20_000, 'the time that Discord named');
    assert.equal(short.verified, true, JSON.stringify(short));
    assert.deepEqual([invitesUsed('long'), invitesUsed('short')], [1, 2]);
  });
});

describe('several accounts', () => {
  const start = (accounts, code, cooldownSeconds = 0) => post('/api/ts/join-server-bulk', { accounts, inviteUrl: `discord.gg/${code}`, postJoin: { acceptRules: true }, cooldownSeconds, background: true });
  const finished = () => until(async () => { const { run, processes } = await get('/api/ts/joins'); return !run.active && { run, processes }; }, 'the end of the run', 30_000);
  const statuses = ({ run, processes }) => processes.filter(({ runId }) => runId === run.id).map(({ account, status }) => `${account}:${status}`);

  test('join one after another on the server, and can be stopped', async () => {
    serverFor('many', { admission: 'rules' });
    await link('one', 'two', 'three', 'four');
    refuse('many', () => (invitesUsed('two') && !invitesUsed('three') ? FakeDiscord.json(403, { message: 'banned', code: 40007 }) : undefined));
    const { run } = await start(['one', 'two', 'three', 'four'], 'many');
    assert.deepEqual([run.active, run.total], [true, 4]);
    assert.equal((await start(['four'], 'many')).status, 409, 'one run at a time');
    await until(async () => (await get('/api/ts/joins')).run.current === 'three', 'the third account', 15_000);
    await post('/api/ts/joins/stop');
    const end = await finished();
    assert.deepEqual(statuses(end), ['one:done', 'two:failed', 'three:done', 'four:stopped']);
    assert.deepEqual([end.run.done, invitesUsed('four')], [3, 0]);
    const order = discord.requests.filter(({ method, endpoint }) => method === 'POST' && endpoint === '/invites/many').map(({ user }) => user);
    assert.deepEqual(order, ['one', 'two', 'three']);
    assert.equal(eventsOf('join.run').at(-1).run.active, false);
  });

  test('go on to the last account, however many Discord refuses in a row', async () => {
    serverFor('watched');
    const names = ['w1', 'w2', 'w3', 'w4', 'w5'];
    await link(...names);
    refuse('watched', () => (invitesUsed('w5') ? undefined : FakeDiscord.json(403, { message: 'Unknown Message', code: 10008 })));
    await start(names, 'watched');
    const end = await finished();
    assert.deepEqual([end.run.done, statuses(end)], [5, ['w1:failed', 'w2:failed', 'w3:failed', 'w4:failed', 'w5:done']]);
    assert.deepEqual(names.map(invitesUsed), [1, 1, 1, 1, 1], 'a refused account is not asked again');
  });

  test('wait between two accounts, but not after one that was inside already', async () => {
    const guild = serverFor('turns');
    await link('p1', 'p2', 'p3', 'p4');
    discord.admit('p1', guild.id);
    const at = {};
    refuse('turns', () => { for (const name of ['p2', 'p3']) if (invitesUsed(name)) at[name] ??= Date.now(); });
    const { run } = await start(['p1', 'p2', 'p3', 'p4'], 'turns', 1);
    assert.equal(run.cooldownMs, 1000);
    const pause = await until(async () => { const now = (await get('/api/ts/joins')).run; return now.nextAt && now; }, 'the first pause', 15_000);
    assert.deepEqual([pause.done, pause.current], [2, 'p3']);
    assert.ok(pause.nextAt > Date.now() && pause.nextAt <= Date.now() + 1000);
    const end = await finished();
    assert.deepEqual(statuses(end), ['p1:done', 'p2:done', 'p3:done', 'p4:done']);
    assert.ok(at.p3 - at.p2 >= 990, `${at.p3 - at.p2} ms`);
  });

  test('wait ten seconds unless told otherwise, and a stop ends the wait', async () => {
    serverFor('usual');
    await link('u1', 'u2');
    const { run } = await start(['u1', 'u2'], 'usual', undefined);
    assert.equal(run.cooldownMs, 0);
    await finished();
    const { run: usual } = await post('/api/ts/join-server-bulk', { accounts: ['u1', 'u2'], inviteUrl: 'discord.gg/usual', background: true });
    assert.equal(usual.cooldownMs, 10_000);
    await finished();
    serverFor('again');
    await start(['u1', 'u2'], 'again', 60);
    await until(async () => (await get('/api/ts/joins')).run.nextAt, 'the pause', 15_000);
    const began = Date.now();
    await post('/api/ts/joins/stop');
    assert.deepEqual(statuses(await finished()), ['u1:done', 'u2:stopped']);
    assert.ok(Date.now() - began < 2000);
    assert.equal(requestsOf('u2', 'POST', /^\/invites\/again/).length, 0);
  });

  test('a stop cuts the wait of an account that Discord limited', async () => {
    serverFor('slow');
    await link('lone');
    refuse('slow', () => FakeDiscord.json(429, { message: 'You are being rate limited.', retry_after: 15, global: false }, { 'retry-after': '15' }));
    await start(['lone'], 'slow');
    await until(async () => invitesUsed('lone') === 1, 'the first try', 10_000);
    const began = Date.now();
    await post('/api/ts/joins/stop');
    const end = await finished();
    assert.ok(Date.now() - began < 5000, 'the account did not wait out the limit');
    assert.equal(invitesUsed('lone'), 1, 'no try after the stop');
    assert.deepEqual(statuses(end), ['lone:failed']);
  });

  test('a membership check sends no join request and keeps the reason of a refusal', async () => {
    const guild = serverFor('check');
    await link('member', 'stranger', 'refused');
    discord.admit('member', guild.id);
    refuse('check', () => FakeDiscord.json(403, { message: 'banned', code: 40007 }));
    await enter('refused', 'check');
    const { summary } = await post('/api/ts/check-membership', { accounts: ['member', 'stranger', 'refused'], inviteUrl: 'discord.gg/check' });
    assert.deepEqual([summary.members, summary.notMembers], [1, 2]);
    assert.deepEqual(await Promise.all(['member', 'stranger', 'refused'].map(async (name) => (await record(name)).status)), ['done', 'outside', 'failed']);
    assert.match((await record('refused')).message, /محظور/);
    assert.equal(invitesUsed('member') + invitesUsed('stranger'), 0);
  });

  test('clearing the list keeps nothing', async () => {
    const { run, processes } = await post('/api/ts/joins/clear');
    assert.deepEqual([run, processes], [null, []]);
  });
});

test('a removed account leaves no session data for the next one with its name', async () => {
  const stored = () => Object.values(JSON.parse(fs.readFileSync(path.join(app.DATA_DIR, 'account-session-contexts.json'), 'utf8')).contexts).filter(({ accountLabel }) => accountLabel === 'shared');
  const linkShared = (owner) => post('/api/discord/connect', { name: 'shared', token: discord.addUser(owner, { guilds: [app.places.HUB] }).token });
  await linkShared('first-owner');
  await until(() => stored().length === 1, 'the saved account of the first owner');
  const firstSession = server.clients.get('shared').client.sessionId;
  assert.ok(firstSession);
  // The session_id is kept in memory only: nothing on disk holds it.
  assert.ok(stored().every((ctx) => !('sessionId' in ctx)), 'session ids are not written to the disk');
  discord.say('first-owner', 'disconnect', app.places.CHAT);
  await until(() => !server.clients.has('shared'), 'the removal');
  await until(() => stored().length === 0, 'the removed account leaves the saved file');
  await linkShared('second-owner');
  await until(() => server.clients.has('shared'), 'the second owner to connect');
  assert.ok(server.clients.get('shared').client.sessionId);
  assert.notEqual(server.clients.get('shared').client.sessionId, firstSession);
});

test('a connected account sends the cookies held in memory, read at each request', async () => {
  await post('/api/discord/connect', { name: 'cookie-check', token: discord.addUser('cookie-owner', { guilds: [app.places.HUB] }).token });
  await until(() => server.clients.has('cookie-check'), 'the account to connect');
  const headers = server.clients.get('cookie-check').client.options.http.headers;
  // The library copies these headers for every request: the Cookie entry must be read then, not copied once.
  assert.equal(typeof Object.getOwnPropertyDescriptor(headers, 'Cookie')?.get, 'function');
});
