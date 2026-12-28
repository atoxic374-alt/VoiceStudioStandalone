'use strict';
// Discord's voice servers for tests: a Voice Gateway (version 8) and the other end
// of the WebRTC connection. The streaming library runs unchanged, connects here
// over the network of this machine and sends its picture, which is kept.
const { PeerConnection } = require('@lng2004/node-datachannel');
const { WebSocketServer } = require('ws');

const OP = { IDENTIFY: 0, SELECT_PROTOCOL: 1, READY: 2, HEARTBEAT: 3, SESSION_DESCRIPTION: 4, SPEAKING: 5, HEARTBEAT_ACK: 6, RESUME: 7, HELLO: 8, RESUMED: 9, VIDEO: 12 };
const HOST = 'voice.test'; // and every name below it, so that an account can have a server of its own
const H264_PAYLOAD_TYPE = 101;

class FakeVoiceServer {
  constructor(discord) {
    this.discord = discord;
    this.connections = []; // every socket that reached a server, the newest last
    this.sockets = []; // the server name of every socket the app opened
    this.unreachable = new Set(); // server names
    this.rules = []; // (connection, step) => close code, 'silent' or nothing; step: 'open', 'identify' or 'protocol'
    this.daveVersion = 0;
  }
  async start() {
    this.server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => this.server.once('listening', resolve));
    this.server.on('connection', (socket) => this.accept(socket));
    const { port } = this.server.address();
    this.discord.voiceEndpoint = `${HOST}:443`;
    // The library asks for wss://<endpoint>/?v=8.
    const { WebSocket } = globalThis;
    const fake = this;
    globalThis.WebSocket = class extends WebSocket {
      constructor(address, ...rest) {
        const { hostname } = new URL(address);
        const ours = hostname === HOST || hostname.endsWith(`.${HOST}`);
        if (ours) fake.sockets.push(hostname);
        super(ours ? `ws://127.0.0.1:${fake.unreachable.has(hostname) ? 1 : port}/?v=8` : address, ...rest);
      }
    };
    this.restore = () => { globalThis.WebSocket = WebSocket; };
  }
  stop() {
    this.restore();
    for (const connection of this.connections) connection.drop();
    this.server.close();
    // The threads of the WebRTC library go on and would keep this process alive.
    setTimeout(() => process.exit(), 500).unref();
  }
  /** The open connections of an account: "voice" is its room and carries the camera, "stream" is its Go Live. */
  of(name, kind = 'voice') {
    const { id } = this.discord.users.get(name);
    return this.connections.filter((connection) => connection.userId === id && connection.kind === kind);
  }
  live(name, kind = 'voice') { return this.of(name, kind).find((connection) => connection.open && connection.peer?.state() === 'connected') || null; }

  accept(socket) {
    const connection = {
      socket, open: true, kind: null, userId: null, peer: null, speaking: 0, video: null, heartbeats: 0, resumed: 0, closedWith: null,
      media: { frames: 0, bytes: 0, packets: [], lastAt: 0 }, get frames() { return this.media.frames; },
      send: (op, d) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ op, d, seq: ++connection.sequence })); },
      sequence: 0,
      /** Ends it as Discord does, with a close code and without its media. */
      drop: (code, reason = '') => { connection.open = false; if (code) socket.close(code, reason); else socket.terminate(); connection.peer?.close(); },
      /** Loses only the socket, as with a short network failure. The media stays for a client that resumes. */
      cut: () => { connection.lost = true; socket.terminate(); },
    };
    this.connections.push(connection);
    socket.on('error', () => {});
    socket.on('close', (code) => { connection.open = false; connection.closedWith = code; if (!connection.lost) connection.peer?.close(); });
    socket.on('message', (data, isBinary) => {
      if (isBinary) { connection.keyPackage = data; return; }
      const { op, d } = JSON.parse(data);
      this.receive(connection, op, d);
    });
    if (this.stopped(connection, 'open')) return;
    connection.send(OP.HELLO, { v: 8, heartbeat_interval: 200 });
  }
  /** Whether the test wants this step to fail. */
  stopped(connection, step) {
    for (const rule of this.rules) {
      const answer = rule(connection, step);
      if (!answer) continue;
      if (answer !== 'silent') connection.drop(answer, 'refused by the test');
      return true;
    }
    return false;
  }
  receive(connection, op, d) {
    if (op === OP.HEARTBEAT) { connection.heartbeats += 1; connection.send(OP.HEARTBEAT_ACK, { t: d.t }); }
    if (op === OP.IDENTIFY || op === OP.RESUME) {
      const access = this.discord.voiceAccess(d.token);
      connection.userId = d.user_id || access?.userId;
      connection.kind = access?.kind || null;
      if (this.stopped(connection, 'identify')) return;
      if (!access) { connection.drop(4004, 'Authentication failed'); return; }
      if (access.sessionId !== d.session_id || access.serverId !== d.server_id) { connection.drop(4006, 'Session is no longer valid'); return; }
      const before = this.connections.find((other) => other !== connection && other.token === d.token);
      if (op === OP.RESUME) {
        if (!before) { connection.drop(4006, 'Session is no longer valid'); return; }
        // The media goes on over the WebRTC connection it already has.
        Object.assign(connection, { token: d.token, resumed: before.resumed + 1, ssrc: before.ssrc, answered: true, peer: before.peer, media: before.media });
        before.peer = null;
        connection.send(OP.RESUMED, null);
        return;
      }
      connection.token = d.token;
      connection.daveOffered = d.max_dave_protocol_version;
      connection.ssrc = 1000 + this.connections.length * 10;
      connection.send(OP.READY, {
        ssrc: connection.ssrc, ip: '127.0.0.1', port: 50000, modes: ['aead_aes256_gcm_rtpsize', 'aead_xchacha20_poly1305_rtpsize'], experiments: [],
        streams: [{ type: 'video', rid: '100', quality: 100, active: false, ssrc: connection.ssrc + 1, rtx_ssrc: connection.ssrc + 2 }],
      });
    }
    if (op === OP.SELECT_PROTOCOL) { if (!this.stopped(connection, 'protocol')) this.connectPeer(connection, d.sdp); }
    if (op === OP.SPEAKING) connection.speaking = d.speaking;
    if (op === OP.VIDEO) connection.video = d.streams[0] || null;
  }
  connectPeer(connection, offer) {
    connection.peer?.close();
    const peer = new PeerConnection('voice-server', { iceServers: [], bindAddress: '127.0.0.1' });
    const { media } = connection;
    connection.peer = peer;
    connection.answered = false;
    peer.onTrack((track) => {
      media.tracks = [...(media.tracks || []), track];
      track.onMessage((packet) => this.packet(media, packet));
    });
    peer.onGatheringStateChange((state) => {
      if (state !== 'complete' || connection.answered) return;
      connection.answered = true;
      const line = (start) => peer.localDescription().sdp.split(/\r?\n/).find((item) => item.startsWith(start));
      const candidate = line('a=candidate');
      const [address, port] = candidate.split(' ').slice(4, 6);
      connection.send(OP.SESSION_DESCRIPTION, {
        audio_codec: 'opus', video_codec: 'H264', media_session_id: `media-${connection.ssrc}`, dave_protocol_version: this.daveVersion,
        sdp: [`m=audio ${port} ICE/SDP`, `c=IN IP4 ${address}`, `a=rtcp:${port}`, line('a=ice-ufrag'), line('a=ice-pwd'), line('a=fingerprint'), candidate, ''].join('\n'),
      });
    });
    // Discord waits for the client to begin the encryption, and it gave out the
    // numbers by which packets belong to the sound or the picture itself.
    const [sound, picture] = [connection.ssrc, connection.ssrc + 1].map((ssrc) => `a=ssrc:${ssrc} cname:client`);
    const described = offer.replaceAll('a=setup:actpass', 'a=setup:active').replace(/a=mid:0\r?\n/, `$&${sound}\r\n`).replace(/a=mid:1\r?\n/, `$&${picture}\r\n`);
    peer.setRemoteDescription(described, 'offer');
  }
  packet(media, packet) {
    if (packet.length < 12 || (packet[1] & 0x7f) !== H264_PAYLOAD_TYPE) return;
    media.bytes += packet.length;
    media.lastAt = Date.now();
    media.packets.push(packet);
    if (media.packets.length > 400) media.packets.shift();
    if (packet[1] & 0x80) media.frames += 1; // the last packet of a picture
  }
}

module.exports = { FakeVoiceServer };
