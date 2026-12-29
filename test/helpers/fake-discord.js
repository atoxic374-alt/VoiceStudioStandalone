'use strict';
// A small Discord for tests. The app and the real login library run unchanged on
// top of it: its caches, events and voice states behave as they do in production.
// Only the network is replaced (login, Gateway messages and REST requests).
const path = require('node:path');

const LIBRARY = path.dirname(require.resolve('@lng2004/discord.js-selfbot-v13/package.json'));
const { Client } = require(LIBRARY);
// The library sends its requests with Impit. Here they go through `global.fetch`, which `install` answers.
require(require.resolve('impit', { paths: [LIBRARY] })).Impit.prototype.fetch = (url, init) => global.fetch(url, init);
const VoiceConnection = require(path.join(LIBRARY, 'src/client/voice/VoiceConnection'));

const JOINED_AT = '2024-01-01T00:00:00.000Z';
const bits = (...positions) => String(positions.reduce((sum, position) => sum | (1n << BigInt(position)), 0n));
const CONNECT = 20;
const VIEW_CHANNEL = 10;
const EVERYONE_PERMISSIONS = bits(6, 9, VIEW_CHANNEL, 11, 16, CONNECT, 21, 25);
const RULES = { field_type: 'TERMS', label: 'Read and agree to the server rules', description: null, automations: null, required: true, values: ['Be kind', 'No spam'] };
const FORM_VERSION = '2026-01-01T00:00:00.000000+00:00';

class FakeDiscord {
  constructor() {
    this.latencyMs = 10;
    this.users = new Map(); // name -> user
    this.guilds = new Map(); // id -> server
    this.voice = new Map(); // user id -> voice state
    this.online = new Map(); // user id -> { client, shard, sessionId, user }
    this.voiceRequests = []; // every OP4 the app sent
    this.streamRequests = []; // every request to begin (OP18) or end (OP19) a Go Live
    this.requests = []; // every REST request the app sent
    this.answers = []; // (request) => Response | undefined, asked before the default answer
    this.presences = new Map(); // user id -> the activities its connection shows to others
    this.voiceSockets = 0; // attempts to open the login library's voice socket
    this.voiceEndpoint = 'voice.invalid:443'; // where cameras and streams connect to, unless the user has its own `voiceEndpoint`
    this.messages = new Map(); // id -> message, with the reactions the app added
    this.invites = new Map(); // code -> { guild, afterMs, flags }
    this.voiceTokens = new Map(); // token -> who may connect to a voice server with it
    this.counter = 0;
  }

  /**
   * `admission`: "open", "rules" (a member who must still accept them), "gate" (a member only after accepting
   * them) or "approval" (a member once the staff agrees). `form`: the fields to answer, `questions`: the
   * questions for new members.
   */
  addGuild({ id, name, features = [], tag = null, badge = null, admission = 'open', form = [RULES], questions = [], channels }) {
    this.guilds.set(id, {
      id, name, features: questions.length ? [...features, 'GUILD_ONBOARDING'] : features, tag, badge, admission, form, questions, channels,
      pending: new Set(), requests: new Map(), chosen: new Map(),
    });
  }
  /** `afterMs`: how long Discord takes to tell the account about its new server. */
  addInvite(code, guildId, { afterMs = 0, flags = 0 } = {}) {
    this.invites.set(code, { guild: this.guilds.get(guildId), afterMs, flags });
  }
  addUser(name, { guilds, premiumType = 0 }) {
    const user = {
      id: String(800000000000000000n + BigInt(this.users.size + 1)), token: `fake.token.${name}`, username: name, guilds: new Set(guilds),
      globalName: name, bio: '', customStatus: null, premiumType, primaryGuild: null, ignoreVoice: false, refuseServerJump: false,
      members: new Map(), // server id → what only this server shows: { nick, bio }
    };
    this.users.set(name, user);
    return user;
  }
  userById(id) { return [...this.users.values()].find((user) => user.id === id); }

  // ------------------------------------------------------------ payloads
  userPayload(user) {
    return {
      id: user.id, username: user.username, global_name: user.globalName, bio: user.bio, discriminator: '0', avatar: null, banner: null,
      premium_type: user.premiumType, primary_guild: user.primaryGuild, bot: false, verified: true,
    };
  }
  memberPayload(user, guild) {
    return {
      user: { id: user.id, username: user.username, global_name: user.username, discriminator: '0', avatar: null },
      roles: [], joined_at: JOINED_AT, nick: user.members.get(guild?.id)?.nick || null, deaf: false, mute: false, communication_disabled_until: null, pending: !!guild?.pending.has(user.id),
    };
  }
  voicePayload(userId, state) {
    return {
      member: this.memberPayload(this.userById(userId), this.guilds.get(state.guild_id)), user_id: userId, ...state,
      mute: false, deaf: false, suppress: false, request_to_speak_timestamp: null,
    };
  }
  guildPayload(guild, viewer) {
    const inVoice = [...this.voice].filter(([, state]) => state.guild_id === guild.id);
    const members = new Set([viewer.id, ...inVoice.map(([id]) => id)]);
    return {
      id: guild.id, name: guild.name, icon: null, owner_id: '1', features: guild.features, joined_at: JOINED_AT, large: false, member_count: members.size,
      roles: [{ id: guild.id, name: '@everyone', color: 0, hoist: false, position: 0, permissions: EVERYONE_PERMISSIONS, managed: false, mentionable: false }],
      emojis: [], stickers: [], threads: [], presences: [], stage_instances: [], guild_scheduled_events: [],
      members: [...members].map((id) => this.memberPayload(this.userById(id), guild)),
      voice_states: inVoice.map(([id, state]) => this.voicePayload(id, state)),
      channels: guild.channels.map((channel, position) => ({
        type: 2, user_limit: 0, bitrate: 64000, parent_id: null, position, guild_id: guild.id, ...channel, denied: undefined,
        permission_overwrites: (channel.denied || []).map((name) => ({ id: this.users.get(name).id, type: 1, allow: '0', deny: bits(VIEW_CHANNEL, CONNECT) })),
      })),
    };
  }

  // ------------------------------------------------------------ Gateway
  /** Starts a Gateway session. A second one for the same client replaces the first, as after a lost connection. */
  identify(client, user) {
    const previous = this.online.get(user.id);
    const restarted = previous?.client === client;
    if (restarted) this.setVoice(user.id, null, { silentFor: user.id });
    const shard = restarted ? previous.shard : {
      id: 0, status: 0, ping: 10, checkReady() {}, removeAllListeners() {}, send: (packet) => this.receive(user, packet),
      destroy: () => {
        shard.status = 4;
        const session = this.online.get(user.id);
        if (session?.shard !== shard) return;
        // Another session of the same user goes on, with the room it is in.
        if (previous?.shard.status === 0) this.online.set(user.id, previous); else this.online.delete(user.id);
        if (this.voice.get(user.id)?.session_id === session.sessionId) this.setVoice(user.id, null);
      },
    };
    const sessionId = `session-${++this.counter}`;
    shard.sessionId = sessionId; // as the library's own shard does on READY
    this.online.set(user.id, { client, shard, sessionId, user });
    client.ws.shards.set(0, shard);
    client.ws.status = 0;
    client.readyAt ??= new Date();
    client.rest.fetch = (url, init) => this.request(url, init);
    client.ws.handlePacket({ op: 0, t: 'READY', d: {
      user: this.userPayload(user), guilds: [...user.guilds].map((id) => this.guildPayload(this.guilds.get(id), user)), session_id: sessionId,
      private_channels: [], notes: {}, relationships: [], user_settings: user.customStatus ? { custom_status: user.customStatus } : {}, user_guild_settings: [], auth_session_id_hash: 'x',
    } }, shard);
    client.emit('shardReady', 0, new Set());
    if (!restarted) client.emit('ready', client);
  }
  /** Same order as the library's own shard: raw event, voice listeners, then the cache. */
  dispatch({ client, shard }, type, data) {
    const packet = { op: 0, t: type, d: data };
    client.emit('raw', packet, 0);
    client.ws.emit(type, data, 0);
    client.ws.handlePacket(packet, shard);
  }
  /** A person writes in a text channel. Every connected account of that server receives the message. */
  say(name, content, channelId) {
    const author = this.users.get(name);
    const guild = [...this.guilds.values()].find(({ channels }) => channels.some(({ id }) => id === channelId));
    const { user, ...member } = this.memberPayload(author);
    const message = { id: String(900000000000000000n + BigInt(++this.counter)), content, reactions: [] };
    this.messages.set(message.id, message);
    for (const session of [...this.online.values()]) {
      if (!session.user.guilds.has(guild.id)) continue;
      this.dispatch(session, 'MESSAGE_CREATE', {
        id: message.id, channel_id: channelId, guild_id: guild.id, content, type: 0, timestamp: new Date().toISOString(), edited_timestamp: null,
        author: user, member, mentions: [], mention_roles: [], attachments: [], embeds: [], components: [],
      });
    }
    return message;
  }
  /** The account becomes a member: after an invite, or when the staff agrees. */
  admit(name, guildId) {
    const user = this.users.get(name);
    const guild = this.guilds.get(guildId);
    if (user.guilds.has(guildId)) return;
    user.guilds.add(guildId);
    if (guild.admission === 'rules') guild.pending.add(user.id);
    const session = this.online.get(user.id);
    if (session) this.dispatch(session, 'GUILD_CREATE', this.guildPayload(guild, user));
  }
  /** The account accepts the rules of the server in the Discord app. */
  acceptRules(name, guildId) {
    const user = this.users.get(name);
    const guild = this.guilds.get(guildId);
    guild.pending.delete(user.id);
    this.dispatch(this.online.get(user.id), 'GUILD_MEMBER_UPDATE', { guild_id: guildId, ...this.memberPayload(user, guild) });
  }
  /** What a new member is asked, and the answers that complete it. */
  answerServer(guild, user, method, topic, body, query) {
    const { json } = FakeDiscord;
    const isMember = user.guilds.has(guild.id);
    const noAccess = json(403, { message: 'Missing Access', code: 50001 });
    const invalid = json(400, { message: 'Invalid Form Body', code: 50035, errors: {} });
    if (topic === 'member-verification' && method === 'GET') {
      const invited = this.invites.get(query.get('invite_code'))?.guild === guild && ['gate', 'approval'].includes(guild.admission);
      if (!isMember && !invited) return noAccess;
      return guild.admission === 'open' ? json(404, { message: 'Unknown Guild Member Verification Form', code: 10068 }) : json(200, { version: FORM_VERSION, description: null, form_fields: guild.form });
    }
    if (topic === 'requests/@me' && method === 'PUT') {
      const complete = body.version === FORM_VERSION && body.form_fields.length === guild.form.length && guild.form.every(({ required, field_type: type }, index) => {
        const { response } = body.form_fields[index];
        return type === 'TERMS' ? response === true : !required || (type === 'MULTIPLE_CHOICE' ? Number.isInteger(response) : typeof response === 'string');
      });
      if (!complete) return invalid;
      guild.requests.set(user.username, body.form_fields.map(({ response }) => response));
      if (guild.admission === 'rules') setTimeout(() => this.acceptRules(user.username, guild.id), this.latencyMs).unref();
      if (guild.admission === 'gate') setTimeout(() => this.admit(user.username, guild.id), this.latencyMs).unref();
      return json(200, { user_id: user.id, guild_id: guild.id, application_status: guild.admission === 'approval' ? 'SUBMITTED' : 'APPROVED', rejection_reason: null });
    }
    if (topic === 'onboarding' && method === 'GET') {
      if (!isMember) return noAccess;
      if (!guild.questions.length) return json(403, { message: 'Missing Permissions', code: 50013 });
      return json(200, { guild_id: guild.id, enabled: true, mode: 0, default_channel_ids: [], prompts: guild.questions, responses: guild.chosen.get(user.username) || [], onboarding_prompts_seen: {}, onboarding_responses_seen: {} });
    }
    if (topic === 'onboarding-responses' && method === 'POST') {
      if (!isMember) return noAccess;
      const chosen = body.onboarding_responses;
      const valid = guild.questions.every(({ id, options, required, single_select: single, in_onboarding: first }) => {
        const answers = options.filter((option) => chosen.includes(option.id)).length;
        return !first || (body.onboarding_prompts_seen[id] > 0 && options.every((option) => body.onboarding_responses_seen[option.id] > 0) && (!required || answers > 0) && (!single || answers < 2));
      });
      if (!valid) return invalid;
      guild.chosen.set(user.username, chosen);
      return json(200, { guild_id: guild.id, user_id: user.id, ...body });
    }
    return null;
  }
  /** The key of a Go Live and the server id of its connection, as Discord builds them. */
  static streamOf(state, userId) { return { key: `guild:${state.guild_id}:${state.channel_id}:${userId}`, serverId: String(BigInt(state.channel_id) + 5000n) }; }
  /** Lets a session connect to a voice server: `kind` is "voice" for its room and "stream" for its Go Live. */
  grantVoiceAccess(kind, userId, serverId, sessionId) {
    const token = `${kind}-${++this.counter}`;
    this.voiceTokens.set(token, { kind, userId, serverId, sessionId });
    return token;
  }
  /** Who a voice token belongs to, while that account is still in the room it was given for. */
  voiceAccess(token) {
    const access = this.voiceTokens.get(token);
    return access && this.voice.get(access.userId)?.session_id === access.sessionId ? access : null;
  }
  receiveStream(user, { op, d }) {
    const { sessionId } = this.online.get(user.id);
    this.streamRequests.push({ user: user.username, op, ...d });
    setTimeout(() => {
      const session = this.online.get(user.id);
      const state = this.voice.get(user.id);
      if (session?.sessionId !== sessionId || !state) return;
      const { key, serverId } = FakeDiscord.streamOf(state, user.id);
      if (op === 18 && d.guild_id === state.guild_id && d.channel_id === state.channel_id) {
        const refused = user.refuseStream;
        if (refused) { if (refused !== 'silent') this.dispatch(session, 'STREAM_DELETE', { stream_key: key, reason: refused }); return; }
        this.dispatch(session, 'STREAM_CREATE', { stream_key: key, rtc_server_id: serverId, region: 'test', viewer_ids: [], paused: false });
        this.dispatch(session, 'STREAM_SERVER_UPDATE', { stream_key: key, guild_id: null, endpoint: user.voiceEndpoint ?? this.voiceEndpoint, token: this.grantVoiceAccess('stream', user.id, serverId, sessionId) });
        this.setVoice(user.id, { ...state, self_stream: true });
      }
      if (op === 19 && d.stream_key === key && state.self_stream) this.endStream(user.username, 'user_requested');
    }, this.latencyMs).unref();
  }
  /** Ends the Go Live of an account, also without its own request. */
  endStream(name, reason) {
    const user = this.users.get(name);
    const state = this.voice.get(user.id);
    this.dispatch(this.online.get(user.id), 'STREAM_DELETE', { stream_key: FakeDiscord.streamOf(state, user.id).key, reason });
    this.setVoice(user.id, { ...state, self_stream: false });
  }
  receive(user, packet) {
    if ([18, 19].includes(packet?.op)) { this.receiveStream(user, packet); return; }
    if (packet?.op === 3) this.presences.set(user.id, packet.d.activities);
    if (packet?.op !== 4) return;
    const request = packet.d;
    const { sessionId } = this.online.get(user.id);
    this.voiceRequests.push({ user: user.username, ...request });
    setTimeout(() => {
      if (this.online.get(user.id)?.sessionId !== sessionId || user.ignoreVoice) return;
      if (!request.channel_id) return this.setVoice(user.id, null);
      const current = this.voice.get(user.id);
      const channel = user.guilds.has(request.guild_id) && this.guilds.get(request.guild_id).channels.find(({ id }) => id === request.channel_id);
      if (!channel || channel.denied?.includes(user.username) || this.guilds.get(request.guild_id).pending.has(user.id)) return;
      if (user.refuseServerJump && current && current.guild_id !== request.guild_id) return;
      const others = [...this.voice].filter(([id, state]) => id !== user.id && state.channel_id === channel.id).length;
      if (channel.user_limit && others >= channel.user_limit) return;
      const { guild_id, channel_id, self_mute = false, self_deaf = false, self_video = false } = request;
      const self_stream = current?.channel_id === channel_id && current.self_stream;
      this.setVoice(user.id, { guild_id, channel_id, self_mute, self_deaf, self_video, self_stream, session_id: sessionId });
    }, this.latencyMs).unref();
  }
  /** Changes a voice state as Discord does, also when a moderator moves or removes someone. */
  setVoice(userId, next, { silentFor = null } = {}) {
    const previous = this.voice.get(userId);
    if (next) this.voice.set(userId, next); else this.voice.delete(userId);
    const updates = [];
    if (previous && previous.guild_id !== next?.guild_id) updates.push(this.voicePayload(userId, { ...previous, channel_id: null }));
    if (next) updates.push(this.voicePayload(userId, next));
    for (const [id, session] of this.online) {
      if (id === silentFor) continue;
      for (const update of updates) if (session.user.guilds.has(update.guild_id)) this.dispatch(session, 'VOICE_STATE_UPDATE', { ...update });
    }
    // Somebody who is no account of the app has no session here.
    if (next && previous?.channel_id !== next.channel_id && this.online.has(userId)) this.sendVoiceServer(userId);
  }
  /** Tells an account which voice server its room uses: when it enters, or when Discord moves the room to another one. */
  sendVoiceServer(userId) {
    const session = this.online.get(userId);
    const { guild_id, session_id } = this.voice.get(userId);
    const endpoint = session.user.voiceEndpoint === undefined ? this.voiceEndpoint : session.user.voiceEndpoint;
    this.dispatch(session, 'VOICE_SERVER_UPDATE', { guild_id, token: this.grantVoiceAccess('voice', userId, guild_id, session_id), endpoint });
  }

  // ------------------------------------------------------------ REST
  /** The texts of a profile. Only the named field changes, and all sessions of the account hear of it. */
  changeProfile(user, endpoint, body) {
    const { json } = FakeDiscord;
    const session = this.online.get(user.id);
    const tooLong = (key, text, max) => [...(text || '')].length > max && json(400, {
      message: 'Invalid Form Body', code: 50035, errors: { [key]: { _errors: [{ code: 'BASE_TYPE_MAX_LENGTH', message: `Must be ${max} or fewer in length.` }] } },
    });
    if (endpoint === '/users/@me/settings') {
      const status = body.custom_status;
      const refused = tooLong('custom_status', status?.text, 128);
      if (refused) return refused;
      user.customStatus = status && { ...status, text: status.text.trim() };
      if (session && !user.quiet) this.dispatch(session, 'USER_SETTINGS_UPDATE', { custom_status: user.customStatus });
      return json(200, { locale: 'ar', status: 'online', custom_status: user.customStatus });
    }
    const [, guildId] = endpoint.match(/^\/guilds\/(\d+)\/members\/@me$/) || [];
    if (guildId) {
      if (!user.guilds.has(guildId)) return json(403, { message: 'Missing Access', code: 50001 });
      const refused = tooLong('nick', body.nick, 32) || tooLong('bio', body.bio, 190);
      if (refused) return refused;
      // Only an account with Nitro has a bio of its own in a server.
      if ('bio' in body && user.premiumType !== 2) return json(403, { message: 'Missing Permissions', code: 50013 });
      user.members.set(guildId, { ...user.members.get(guildId), ...body });
      const member = this.memberPayload(user, this.guilds.get(guildId));
      if (session && !user.quiet) this.dispatch(session, 'GUILD_MEMBER_UPDATE', { guild_id: guildId, ...member });
      return json(200, { ...member, bio: user.members.get(guildId).bio || '' });
    }
    if (endpoint !== '/users/@me' && endpoint !== '/users/@me/profile') return null;
    const refused = tooLong('global_name', body.global_name, 32) || tooLong('bio', body.bio, 190);
    if (refused) return refused;
    if ('global_name' in body) user.globalName = body.global_name;
    if ('bio' in body) user.bio = body.bio;
    if (session && !user.quiet) this.dispatch(session, 'USER_UPDATE', this.userPayload(user));
    // The answer to a new nickname holds the token of the account; that of a bio is only its profile.
    return json(200, endpoint === '/users/@me' ? { ...this.userPayload(user), token: user.token } : { guild_id: '', bio: user.bio, pronouns: '' });
  }
  static json(status, value, headers = {}) {
    return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
  }
  async request(url, init = {}) {
    const { json } = FakeDiscord;
    const method = String(init.method || 'GET').toUpperCase();
    const { pathname, searchParams } = new URL(url);
    const endpoint = pathname.replace(/^\/api\/v\d+/, '');
    const headers = new Headers(init.headers);
    const user = [...this.users.values()].find(({ token }) => token === headers.get('authorization'));
    const request = { method, endpoint, user: user?.username, body: init.body ? JSON.parse(init.body) : null, context: headers.get('x-context-properties') };
    this.requests.push(request);
    for (const answer of this.answers) { const response = answer(request); if (response) return response; }
    if (!user) return json(401, { message: '401: Unauthorized', code: 0 });
    if (endpoint === '/users/@me' && method === 'GET') return json(200, this.userPayload(user));
    if (endpoint === '/users/@me/guilds') return json(200, [...user.guilds].map((id) => { const { name, features } = this.guilds.get(id); return { id, name, features, icon: null, owner: false, permissions: '0' }; }));
    if (endpoint === '/users/@me/clan' && method === 'PUT') {
      const guild = request.body.identity_enabled && this.guilds.get(request.body.identity_guild_id);
      if (request.body.identity_enabled && (!guild?.tag || !user.guilds.has(guild.id))) return json(400, { message: 'Invalid Guild', code: 50055 });
      user.primaryGuild = guild ? { identity_enabled: true, identity_guild_id: guild.id, tag: guild.tag, badge: guild.badge } : { identity_enabled: false, identity_guild_id: null, tag: null, badge: null };
      return json(200, this.userPayload(user));
    }
    const changed = method === 'PATCH' && this.changeProfile(user, endpoint, request.body);
    if (changed) return changed;
    const [, code] = endpoint.match(/^\/invites\/([\w-]+)$/) || [];
    if (code) {
      const invite = this.invites.get(code);
      if (!invite) return json(404, { message: 'Unknown Invite', code: 10006 });
      const { guild, afterMs, flags } = invite;
      const answer = {
        code, type: 0, flags, expires_at: null, approximate_member_count: 12, approximate_presence_count: 5, channel: { id: guild.channels[0].id, name: guild.channels[0].name, type: 0 }, guild_id: guild.id,
        guild: { id: guild.id, name: guild.name, icon: null, splash: null, banner: null, description: null, features: guild.features, verification_level: 0, vanity_url_code: null, nsfw_level: 0, nsfw: false, premium_subscription_count: 0 },
      };
      if (method === 'GET') return json(200, answer);
      // Here the invite only starts a request, and no server arrives.
      if (['gate', 'approval'].includes(guild.admission)) return json(200, { ...answer, show_verification_form: true });
      const newMember = !user.guilds.has(guild.id);
      setTimeout(() => this.admit(user.username, guild.id), afterMs).unref();
      return json(200, { ...answer, new_member: newMember, show_verification_form: guild.admission === 'rules' });
    }
    const [, messageId, emoji] = endpoint.match(/^\/channels\/\d+\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/) || [];
    if (this.messages.has(messageId)) {
      const { reactions } = this.messages.get(messageId);
      if (method === 'PUT') reactions.push(decodeURIComponent(emoji));
      else reactions.splice(reactions.indexOf(decodeURIComponent(emoji)), 1);
      return new Response(null, { status: 204 });
    }
    const [, guildId, topic] = endpoint.match(/^\/guilds\/(\d+)\/(.+)$/) || [];
    const guild = this.guilds.get(guildId);
    const asked = guild && this.answerServer(guild, user, method, topic, request.body, searchParams);
    if (asked) return asked;
    // Here "badge" is a number; the image hash has its own field.
    if (guild && topic === 'profile') return json(200, { id: guild.id, name: guild.name, icon_hash: null, tag: guild.tag, badge: guild.badge && 3, badge_hash: guild.badge, features: guild.features });
    return json(404, { message: 'Unknown', code: 0 });
  }

  install() {
    const fake = this;
    const realFetch = global.fetch;
    global.fetch = (url, init) => (/^https:\/\/([\w-]+\.)?discord\.com\//.test(String(url)) ? fake.request(String(url), init) : realFetch(url, init));
    Client.prototype.login = async function login(token) {
      const user = [...fake.users.values()].find((item) => item.token === token);
      if (!user) throw Object.assign(new Error('An invalid token was provided.'), { code: 'TOKEN_INVALID' });
      this.token = token;
      fake.identify(this, user);
      return token;
    };
    // The streaming library carries all media, so nothing should open this socket.
    VoiceConnection.prototype.connect = function connect() { fake.voiceSockets += 1; };
    return this;
  }
}

module.exports = { FakeDiscord, Client };
