const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const easternTime = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'short', year: 'numeric',
  month: 'numeric', day: 'numeric', hourCycle: 'h23', hour: 'numeric', minute: 'numeric',
});
const streamDays = new Set(['Mon', 'Tue', 'Thu', 'Fri']);

function scheduledSearchSlot(date) {
  const { weekday, year, month, day, hour, minute } = Object.fromEntries(
    easternTime.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  const minuteOfDay = Number(hour) * 60 + Number(minute);
  if (!streamDays.has(weekday) || minuteOfDay < 835 || minuteOfDay > 845) return null;
  return { day: [year, month, day].join('-'), slot: Math.floor((minuteOfDay - 835) / 2) };
}

// The streaming REST response wraps batches in a JSON array. Network chunks
// can split a JSON object (or a UTF-8 character) at any point.
async function* chatBatches(body) {
  const decoder = new TextDecoder();
  let batch = '';
  let depth = 0;
  let quoted = false;
  let escaped = false;

  for await (const chunk of body) {
    const text = decoder.decode(chunk, { stream: true });
    for (const char of text) {
      if (depth === 0) {
        if (char === '{') {
          batch = char;
          depth = 1;
        } else if (!/[\s,\[\]]/.test(char)) {
          throw new Error('Unexpected YouTube streaming response.');
        }
        continue;
      }
      batch += char;
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') {
        quoted = true;
      } else if (char === '{') {
        depth++;
      } else if (char === '}' && --depth === 0) {
        yield JSON.parse(batch);
        batch = '';
      }
    }
  }
  if (depth !== 0) throw new Error('YouTube chat stream ended mid-response.');
}

class YouTubeChat extends EventEmitter {
  static fromEnvironment() {
    const { YOUTUBE_CLIENT_ID: clientId, YOUTUBE_CLIENT_SECRET: clientSecret } = process.env;
    if (!clientId || !clientSecret) return null;
    try {
      const { refresh_token: refreshToken, channel_id: botChannelId } = JSON.parse(
        readFileSync(path.join(__dirname, '.youtube-token.json'), 'utf8'),
      );
      if (!refreshToken || !botChannelId) throw new Error('Incomplete token file');
      return new YouTubeChat({ clientId, clientSecret, refreshToken, botChannelId });
    } catch {
      console.warn('[YouTube] Run node authorize-youtube.js to set up the local token file.');
      return null;
    }
  }

  constructor({ clientId, clientSecret, refreshToken, botChannelId }) {
    super();
    this.credentials = { client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken };
    this.botChannelId = botChannelId;
  }

  async refreshAccessToken() {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({ ...this.credentials, grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`YouTube authorization failed (HTTP ${response.status}).`);
    const { access_token, expires_in } = await response.json();
    this.token = { value: access_token, expiresAt: Date.now() + (expires_in - 60) * 1000 };
  }

  async request(resource, params, body, signal) {
    if (!this.token || this.token.expiresAt <= Date.now()) {
      this.refreshing ??= this.refreshAccessToken().finally(() => { this.refreshing = null; });
      await this.refreshing;
    }
    const token = this.token;
    const response = await fetch(
      `https://youtube.googleapis.com/youtube/v3/${resource}?${new URLSearchParams(params)}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token.value}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal,
      },
    );
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      if (response.status === 401 && this.token === token) this.token = null;
      const reason = data.error?.errors?.[0]?.reason;
      throw Object.assign(new Error(`YouTube ${resource} failed (${reason || response.status}).`), { reason });
    }
    return response;
  }

  async api(resource, params, body) {
    const response = await this.request(resource, params, body, AbortSignal.timeout(15000));
    return response.json();
  }

  start() {
    this.stopped = false;
    const checkSchedule = async () => {
      const scheduled = scheduledSearchSlot(new Date());
      if (!scheduled || this.foundDay === scheduled.day) return;
      const slot = `${scheduled.day}:${scheduled.slot}`;
      if (this.lastSlot === slot) return;
      this.lastSlot = slot;
      try {
        if ((await this.search()).connected) this.foundDay = scheduled.day;
      } catch (error) {
        console.warn('[YouTube]', error.message);
      }
    };
    this.scheduleTimer = setInterval(checkSchedule, 15000);
    void checkSchedule();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.scheduleTimer);
    clearTimeout(this.chatTimer);
    this.chat?.controller.abort();
    this.chat = null;
  }

  async search() {
    if (this.chat) return { connected: true, videoId: this.chat.videoId };
    this.discovery ??= this.discover().finally(() => { this.discovery = null; });
    return this.discovery;
  }

  async discover() {
    if (!this.streamerChannelId) {
      const channels = await this.api('channels', { part: 'id', forHandle: '@TheMakeItMetal' });
      this.streamerChannelId = channels.items?.[0]?.id;
      if (!this.streamerChannelId) throw new Error('YouTube channel @TheMakeItMetal was not found.');
    }
    const results = await this.api('search', {
      part: 'snippet', channelId: this.streamerChannelId, type: 'video', eventType: 'live',
    });
    const ids = (results.items || []).map((item) => item.id.videoId).filter(Boolean);
    if (!ids.length || this.stopped) return { connected: false };

    const videos = await this.api('videos', {
      part: 'snippet,liveStreamingDetails', id: ids.join(','),
    });
    const video = videos.items?.find((item) => item.snippet.channelId === this.streamerChannelId &&
      item.liveStreamingDetails?.activeLiveChatId);
    if (!video || this.stopped) return { connected: false };

    const chat = {
      id: video.liveStreamingDetails.activeLiveChatId, videoId: video.id,
      joinedAt: Date.now(), pageToken: null, seen: new Set(), controller: new AbortController(),
    };
    const response = await this.openChatStream(chat);
    if (this.stopped) {
      chat.controller.abort();
      return { connected: false };
    }
    this.chat = chat;
    console.log(`[YouTube] Connected to broadcast ${chat.videoId} using streaming chat`);
    void this.consumeChatStream(chat, response);
    return { connected: true, videoId: video.id };
  }

  openChatStream(chat) {
    const params = { part: 'id,snippet,authorDetails', liveChatId: chat.id };
    if (chat.pageToken) params.pageToken = chat.pageToken;
    const signal = AbortSignal.any([chat.controller.signal, AbortSignal.timeout(35000)]);
    return this.request('liveChat/messages/stream', params, undefined, signal);
  }

  receiveChat(chat, data) {
    if (this.chat !== chat) return;
    if (data.offlineAt || data.items?.some(({ snippet }) => snippet?.type === 'chatEndedEvent')) {
      this.chat = null;
      chat.controller.abort();
      return;
    }
    if (data.nextPageToken) chat.pageToken = data.nextPageToken;
    for (const { id, snippet, authorDetails } of data.items || []) {
      const text = snippet?.textMessageDetails?.messageText;
      const userId = authorDetails?.channelId;
      if (!text || !userId || userId === this.botChannelId || chat.seen.has(id) ||
          Date.parse(snippet.publishedAt) < chat.joinedAt) continue;

      chat.seen.add(id);
      if (chat.seen.size > 2000) chat.seen.delete(chat.seen.values().next().value);
      this.emit('chatMessage', {
        platform: 'youtube', liveChatId: chat.id, messageId: id, text, userId,
        username: authorDetails.displayName, avatar: authorDetails.profileImageUrl,
        isOwner: userId === this.streamerChannelId,
      });
    }
  }

  async consumeChatStream(chat, response) {
    let delay = 1000;
    try {
      response ??= await this.openChatStream(chat);
      for await (const batch of chatBatches(response.body)) {
        if (this.chat !== chat) return;
        if (batch.error) {
          const reason = batch.error.errors?.[0]?.reason ??
            batch.error.details?.find((detail) => detail.reason)?.reason;
          throw Object.assign(new Error(`YouTube chat stream failed (${reason || batch.error.code}).`), { reason });
        }
        this.receiveChat(chat, batch);
      }
    } catch (error) {
      if (this.chat !== chat) return;
      if (['liveChatEnded', 'liveChatDisabled', 'liveChatNotFound'].includes(error.reason)) {
        this.chat = null;
        chat.controller.abort();
        return;
      }
      console.warn('[YouTube]', error.message);
      if (error.reason === 'pageTokenInvalid') chat.pageToken = null;
      delay = 30000;
    }
    if (this.chat === chat) {
      this.chatTimer = setTimeout(() => this.consumeChatStream(chat), delay);
    }
  }

  sendMessage(liveChatId, message) {
    if (this.chat?.id !== liveChatId) return;
    return this.api('liveChat/messages', { part: 'snippet' }, {
      snippet: {
        liveChatId, type: 'textMessageEvent',
        textMessageDetails: { messageText: [...message].slice(0, 200).join('') },
      },
    });
  }
}

module.exports = { YouTubeChat, scheduledSearchSlot };
