'use strict';
// Joining by invite when Discord asks for a CAPTCHA. The solver is a stub here: it answers
// the first challenge and, when told to, refuses the next one.
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');

const SOLVER = 'http://captcha.invalid/solve';
process.env.Limit = '100'; // accounts, read when the server starts
process.env.CAPTCHA_WEBHOOK_URL = SOLVER; // read when the server starts
const app = require('./helpers/app');
const { HumanBehaviorSimulator } = require('../humanBehaviorModule');
const { FakeDiscord, discord, post, eventsOf } = app;

HumanBehaviorSimulator.prototype.stepDelayMs = () => 0; // The tests skip only the waiting.

// The solver's webhook is the only place a CAPTCHA is solved; every other request is real.
const realFetch = globalThis.fetch;
const solverCalls = [];
let solverAnswer = (call) => ({ captchaKey: `solved-${call}` });
globalThis.fetch = async (url, init) => {
  if (String(url) !== SOLVER) return realFetch(url, init);
  solverCalls.push(JSON.parse(init.body));
  return Response.json(solverAnswer(solverCalls.length));
};
before(app.start);
after(async () => { globalThis.fetch = realFetch; await app.stop(); });

const CAPTCHA = () => FakeDiscord.json(400, { captcha_key: ['captcha-required'], captcha_sitekey: 'site-key', captcha_service: 'hcaptcha' });
let servers = 0;
/** A new server with an invite named `code`. */
function serverFor(code) {
  const number = String(servers += 1).padStart(3, '0');
  const guildId = `730000000000000${number}`;
  discord.addGuild({ id: guildId, name: `Captcha ${code}`, features: ['GUILD_TAGS'], tag: 'JOIN', badge: 'aa11', channels: [{ id: `740000000000000${number}`, name: 'Room' }] });
  discord.addInvite(code, guildId);
  return guildId;
}
async function link(...names) {
  for (const name of names) assert.equal((await post('/api/discord/connect', { name, token: discord.addUser(name, { guilds: [app.places.FRIENDS] }).token })).name, name);
}
/** Answers the invite requests of `code` in order: `answer(count)` for the count-th one. */
function refuseInOrder(code, answer) {
  let count = 0;
  discord.answers.push(({ method, endpoint }) => (method === 'POST' && endpoint === `/invites/${code}` ? answer(++count) : undefined));
}
const enter = (name, code) => post('/api/ts/join-server', { account: name, inviteUrl: `https://discord.gg/${code}`, postJoin: {} });
const processesOf = (name) => eventsOf('join.process').filter((event) => event.account === name);

describe('a join that meets a CAPTCHA', () => {
  test('a second CAPTCHA that cannot be solved is reported as not solved', async () => {
    serverFor('second');
    await link('second');
    solverAnswer = (call) => (call === 1 ? { captchaKey: 'solved-1' } : {}); // the second challenge gets no token
    refuseInOrder('second', (count) => (count <= 2 ? CAPTCHA() : undefined));
    const answer = await enter('second', 'second');
    assert.equal(answer.success, false, JSON.stringify(answer));
    assert.equal(answer.captchaSolved, false, 'the last challenge was not solved');
  });

  test('the wait for Discord is the one it asks for, also after a CAPTCHA was solved', async () => {
    serverFor('limited');
    await link('limited');
    solverAnswer = (call) => ({ captchaKey: `solved-${call}` });
    refuseInOrder('limited', (count) => {
      if (count === 1) return CAPTCHA();
      if (count === 2) return FakeDiscord.json(429, { message: 'You are being rate limited.', retry_after: 1, global: false }, { 'retry-after': '1' });
      return undefined;
    });
    const answer = await enter('limited', 'limited');
    assert.equal(answer.joined && answer.verified, true, JSON.stringify(answer));
    // Retry-After is 1 s; the floor is 1.5 s, shown as 2 s. The old fallback waited 4 s.
    const waits = processesOf('limited').map(({ message }) => message).filter((text) => /انتظار/.test(text));
    assert.deepEqual(waits, ['تأخير مؤقت (Rate Limit) — انتظار 2 ث...']);
  });

  test('the solver is told the browser of the account, never the stale Chrome 126', async () => {
    serverFor('agent');
    await link('agent');
    solverAnswer = (call) => ({ captchaKey: `solved-${call}` });
    refuseInOrder('agent', (count) => (count === 1 ? CAPTCHA() : undefined));
    const before = solverCalls.length;
    await enter('agent', 'agent');
    const sent = solverCalls[before]?.userAgent;
    assert.ok(sent, 'a User-Agent is sent');
    assert.doesNotMatch(sent, /Chrome\/126\./);
  });
});
