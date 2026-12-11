const EventEmitter = require('node:events');
const WebSocket = require('ws');

const API = 'https://razo.tv/api/bot/v1';
const USERNAME = /^[a-z0-9_.-]{1,64}$/i;

class RazoChat extends EventEmitter {
  static fromEnvironment(env = process.env) {
    const key = env.RAZO_BOT_KEY?.trim();
    const channel = env.RAZO_CHANNEL?.trim();
    if (!key && !channel) return null;
    if (!key || !channel || !USERNAME.test(channel)) {
      console.warn('[Razo] Set RAZO_BOT_KEY and RAZO_CHANNEL (the streamer username) to enable chat.');
      return null;
    }
    return new RazoChat(key, channel.toLowerCase());
  }

  constructor(key, channel) {
    super();
    this.channel = channel;
    this.headers = { Authorization: `Bearer ${key}` };
    this.query = `?channel=${encodeURIComponent(channel)}`;
    this.seen = new Map();
    this.retryDelay = 1000;
    this.isLive = null;
  }

  start() {
    if (this.socket || this.retry) return;
    this.isLive = null;
    const socket = new WebSocket(API.replace(/^https:/, 'wss:') + '/events' + this.query, {
      headers: this.headers,
      handshakeTimeout: 10000,
    });
    this.socket = socket;
    let refused = false;
    let retryAfter = 0;
    socket.on('unexpected-response', (_request, response) => {
      refused = [400, 401, 403, 404].includes(response.statusCode);
      retryAfter = (Number(response.headers['retry-after']) || 0) * 1000;
      console.warn(`[Razo] Event feed returned HTTP ${response.statusCode}.`,
        refused ? 'Check the bot key and channel permissions, then restart BidloBot.' : 'Retrying.');
      response.resume();
      socket.terminate();
    });
    socket.on('error', (error) => console.warn('[Razo] Event feed:', error.message));
    socket.on('message', (raw) => {
      if (this.socket !== socket) return;
      let frame;
      try { frame = JSON.parse(raw.toString()); } catch { return; }
      this.handleFrame(frame);
    });
    socket.on('close', (code) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (refused) return;
      if ([4000, 4001, 4003].includes(code)) {
        console.warn(`[Razo] Event feed closed (${code}). Check for another instance using this key or revoked access, then restart.`);
        return;
      }
      const delay = Math.max(this.retryDelay, retryAfter);
      this.retryDelay = Math.min(this.retryDelay * 2, 60000);
      this.retry = setTimeout(() => {
        this.retry = null;
        this.start();
      }, delay);
    });
  }

  handleFrame(frame) {
    const { type, data } = frame || {};
    if (type === 'hello') {
      this.retryDelay = 1000;
      if (typeof data?.bot?.username === 'string') this.botUsername = data.bot.username.toLowerCase();
      console.log(`[Razo] Listening to ${this.channel}`);
      if (Array.isArray(data?.scopes) && !['chat:read', 'chat:write', 'stream:read'].every((scope) => data.scopes.includes(scope))) {
        console.warn('[Razo] Grant the bot chat:read, chat:write, and stream:read in the stream’s bot settings.');
      }
      return;
    }

    if (type === 'stream.online' || type === 'stream.offline') {
      this.isLive = type === 'stream.online';
      return;
    }

    if (type !== 'chat.message' && type !== 'chat.command') return;
    if (typeof data?.id !== 'string' || !data.id || typeof data.username !== 'string' ||
        !USERNAME.test(data.username) || typeof data.message !== 'string' || !data.message.trim().startsWith('!')) return;

    const username = data.username.toLowerCase();
    const isBot = Array.isArray(data.badges) && data.badges.some((badge) =>
      String(badge?.type || badge?.id || badge?.name || badge).toLowerCase() === 'bot');
    if (username === this.botUsername || isBot || this.isLive === false || this.seen.has(data.id)) return;

    // Razo can send the same command as both chat.message and chat.command.
    const now = Date.now();
    this.seen.set(data.id, now);
    for (const [id, time] of this.seen) {
      if (now - time <= 600000 && this.seen.size <= 5000) break;
      this.seen.delete(id);
    }

    this.emit('chatMessage', {
      username: data.username,
      userId: `razo:${username}`,
      text: data.message,
      isOwner: username === this.channel,
    });
  }

  async sendMessage(message) {
    if (this.isLive === false) return;
    const response = await fetch(API + '/chat' + this.query, {
      method: 'POST',
      headers: { ...this.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: message.length > 500 ? message.slice(0, 499).trimEnd() + '…' : message }),
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) return;
    const body = await response.json().catch(() => null);
    if (body?.error?.code === 'CHANNEL_OFFLINE') {
      // A channel already live at startup may not emit stream.online on connection.
      // Keep checking on subsequent commands until the feed reports a live state.
      return;
    }
    throw new Error(`Razo chat reply failed (HTTP ${response.status})`);
  }

  stop() {
    clearTimeout(this.retry);
    this.retry = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }
}

module.exports = RazoChat;
