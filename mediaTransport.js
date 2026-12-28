'use strict';
// What the streaming library (@dank074/discord-video-stream) leaves open for a
// server that runs for weeks: calm reconnects, the reason why a connection ended,
// and a picture that needs no FFmpeg process of its own.
const fs = require('node:fs');
const path = require('node:path');

const FRAMES_PER_SECOND = 15;
const FRAME_MS = 1000 / FRAMES_PER_SECOND;
const PICTURE_FORMAT = { width: 640, height: 360, fps: FRAMES_PER_SECOND };
// One second of black: a whole picture, then 14 that change nothing. Made with
// ffmpeg -f lavfi -i color=c=black:s=640x360:r=15 -frames:v 15 -c:v libx264
//   -preset ultrafast -tune zerolatency -pix_fmt yuv420p -threads 1 -bf 0 -g 15
//   -bsf:v filter_units=remove_types=6 -f h264 assets/black-640x360.h264
const PICTURE_FILE = path.join(__dirname, 'assets', 'black-640x360.h264');

// Waits before each new try to reach a voice server that was lost. One that was
// never reached gets fewer tries, because the app repeats the whole start.
const RESUME_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15_000];
const CONNECT_DELAYS_MS = [500, 1500];
const WORKED_AFTER_MS = 60_000; // a socket that lasted this long begins with the first wait again
const SILENT_AFTER_MS = 60_000; // Discord answers every heartbeat, so it is never silent for this long
const LOST_AFTER_MS = 10_000; // how long the media connection may repair itself
const FAILED_PICTURES_MAX = 5 * FRAMES_PER_SECOND;
const UNREACHABLE = 'The voice server of Discord could not be reached';

const connectionName = (connection) => ('streamKey' in connection ? 'screen share' : 'media voice');
function endConnection(connection, reason) {
  if (connection._closed) return;
  connection.endReason = reason;
  connection.stop();
}

/**
 * The library opens a lost socket again at once and without end. While a voice
 * server cannot be reached that is thousands of sockets a second: they fill the
 * memory and end the whole process. It also takes "no server yet" for an address.
 */
function calmReconnects(BaseMediaConnection) {
  Object.assign(BaseMediaConnection.prototype, {
    setTokens(server, token) {
      // Discord is still looking for a server; its address comes with the next event.
      if (!server) return;
      const moved = this._webRtcParams && this.server !== server;
      this.server = server;
      this.token = token;
      this.status.hasToken = true;
      if (moved) endConnection(this, `Discord moved the ${connectionName(this)} connection to another server`);
      else this.start();
    },
    start() {
      const { status } = this;
      if (!status.hasSession || !status.hasToken || status.started || this._closed) return;
      clearTimeout(this.nextTry);
      status.started = true;
      let socket;
      try { socket = new WebSocket(`wss://${this.server}/?v=8`); }
      catch { endConnection(this, UNREACHABLE); return; }
      socket.binaryType = 'arraybuffer';
      this.ws = socket;
      let openedAt = 0;
      socket.addEventListener('open', () => {
        if (this.ws !== socket) return;
        openedAt = this.heardAt = Date.now();
        // Only a session that was ready before can be resumed.
        try { if (this._webRtcParams) this.resume(); else this.identify(); }
        catch (error) { endConnection(this, error.message); }
      });
      socket.addEventListener('message', () => { this.heardAt = Date.now(); });
      socket.addEventListener('error', () => {}); // a close event follows
      socket.addEventListener('close', ({ code, reason }) => {
        if (this.ws !== socket) return;
        clearInterval(this.interval);
        status.started = false;
        if (this._closed) return;
        // 4015: the voice server restarts. Every other code of Discord ends the session.
        if (code >= 4000 && code !== 4015) {
          const why = [`code ${code}`, reason].filter(Boolean).join(': ');
          endConnection(this, `Discord closed the ${connectionName(this)} connection (${why})`);
          return;
        }
        if (openedAt && Date.now() - openedAt >= WORKED_AFTER_MS) this.tries = 0;
        const delay = (this._webRtcParams ? RESUME_DELAYS_MS : CONNECT_DELAYS_MS)[this.tries || 0];
        if (delay === undefined) { endConnection(this, UNREACHABLE); return; }
        this.tries = (this.tries || 0) + 1;
        this.nextTry = setTimeout(() => this.start(), delay);
        this.nextTry.unref();
      });
      this.setupEvents();
    },
  });
}
/** A socket can stay open although nothing comes through any more. The session goes on over a new one. */
function replaceSilentSocket(connection) {
  const socket = connection?.ws;
  if (socket?.readyState !== WebSocket.OPEN || Date.now() - connection.heardAt < SILENT_AFTER_MS) return;
  connection.ws = null;
  connection.status.started = false;
  clearInterval(connection.interval);
  try { socket.close(); } catch {}
  connection.start();
}

let library = null;
function loadStreamingLibrary() {
  library ||= import('@dank074/discord-video-stream').then((module) => { calmReconnects(module.BaseMediaConnection); return module; })
    .catch((error) => { library = null; throw error; });
  return library;
}

/** Why a camera or Go Live cannot go on over its connections, or null while it can. */
function transportProblem(streamer) {
  if (streamer?.goLiveEnd) return streamer.goLiveEnd;
  const voice = streamer?.voiceConnection;
  const ended = [voice, voice?.streamConnection].find((connection) => connection?._closed === true);
  return ended ? new Error(ended.endReason || 'The media connection to Discord was lost') : null;
}
/** Asks Discord for a Go Live. What Discord says against it, now or later, is a transportProblem(). */
function openGoLive(streamer) {
  const { guildId, channelId, botId } = streamer.voiceConnection;
  const streamKey = `guild:${guildId}:${channelId}:${botId}`;
  streamer._gatewayEmitter.on('STREAM_DELETE', ({ stream_key: key, reason, unavailable } = {}) => {
    if (key !== streamKey) return;
    const running = !!streamer.voiceConnection?.streamConnection?.webRtcParams;
    // The goodbye of an earlier one can still arrive while this one begins.
    if (!running && ['user_requested', 'stream_ended'].includes(reason)) return;
    const why = reason || (unavailable ? 'unavailable' : 'no reason given');
    streamer.goLiveEnd ||= Object.assign(new Error(running ? `Discord ended the screen share (${why})` : `Discord refused the screen share (${why})`), {
      permanent: ['unauthorized', 'invalid_channel'].includes(why), retryAfterMs: why.includes('rate_limited') ? 5 * 60_000 : 0,
    });
  });
  return streamer.createStream();
}

/** The pictures of an H.264 stream. What a picture needs to be read stays with it. */
function splitPictures(stream) {
  const mark = Buffer.from([0, 0, 1]);
  const units = [];
  for (let at = stream.indexOf(mark); at >= 0; at = stream.indexOf(mark, at + mark.length)) {
    units.push({ start: stream[at - 1] === 0 ? at - 1 : at, type: stream[at + mark.length] & 0x1f });
  }
  const pictures = [];
  let start = 0;
  units.forEach(({ type }, index) => {
    if (type !== 1 && type !== 5) return; // settings for the next picture
    const end = units[index + 1]?.start ?? stream.length;
    pictures.push(stream.subarray(start, end));
    start = end;
  });
  return pictures;
}
let blackPictures = null;

// All accounts send in step with one clock, which runs only while one of them sends.
const senders = new Set();
let clock = null;
const pictureNow = () => Math.floor(performance.now() / FRAME_MS);
function keepTime() {
  const wait = (pictureNow() + 1) * FRAME_MS - performance.now();
  clock = senders.size ? setTimeout(sendDuePictures, Math.ceil(wait)) : null;
  clock?.unref();
}
function sendDuePictures() {
  const now = pictureNow();
  for (const sender of senders) {
    try { sender.send(now); } catch (error) { console.warn('[media] sending the picture failed:', error.message); }
  }
  keepTime();
}
/** Sends the black picture over a connection until stop(). onEnd is told once why it could not go on. */
class PictureSender {
  constructor(streamer, connection, onEnd) {
    blackPictures ||= splitPictures(fs.readFileSync(PICTURE_FILE));
    Object.assign(this, { streamer, connection, onEnd, stopped: false, position: 0, nextAt: 0, failures: 0, lostAt: 0 });
    // The order of the library's own player.
    connection.setPacketizer('H264');
    connection.mediaConnection.setSpeaking(true);
    connection.mediaConnection.setVideoAttributes(true, PICTURE_FORMAT);
  }
  start() {
    if (this.stopped) return;
    senders.add(this);
    if (!clock) keepTime();
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    senders.delete(this);
    const { mediaConnection } = this.connection;
    try { mediaConnection.setSpeaking(false); mediaConnection.setVideoAttributes(false); } catch {}
  }
  end(error) {
    if (this.stopped) return;
    this.stop();
    this.onEnd(error);
  }
  send(now) {
    const { connection, streamer: { voiceConnection } } = this;
    const problem = transportProblem(this.streamer);
    if (problem) { this.end(problem); return; }
    replaceSilentSocket(voiceConnection);
    replaceSilentSocket(voiceConnection?.streamConnection);
    if (!connection.ready) {
      // Afterwards the viewers need a whole picture first.
      this.position = 0;
      this.lostAt ||= Date.now();
      if (Date.now() - this.lostAt >= LOST_AFTER_MS) this.end(new Error('The media connection to Discord was lost'));
      return;
    }
    this.lostAt = 0;
    if (now < this.nextAt) return;
    try {
      // The library dates the next picture by the length of this one.
      connection.sendVideoFrame(blackPictures[this.position], (now + 1 - (this.nextAt || now)) * FRAME_MS);
    } catch (error) {
      this.position = 0;
      this.failures += 1;
      if (this.failures >= FAILED_PICTURES_MAX) this.end(error);
      return;
    }
    this.failures = 0;
    this.nextAt = now + 1;
    this.position = (this.position + 1) % blackPictures.length;
  }
}

module.exports = { loadStreamingLibrary, transportProblem, openGoLive, PictureSender, splitPictures, PICTURE_FILE };
