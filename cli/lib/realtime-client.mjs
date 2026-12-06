// Lyrcloud Realtime client for browsers and Node 22+ (anything with a global WebSocket).
// In a page:   <script src="https://www.lyrcloud.com/realtime.js"></script>  (defines window.LyrRealtime)
// With npm:    import { LyrRealtime } from 'lyrcloud/realtime';
//
//   const rt = new LyrRealtime({ auth: () => fetch('/realtime-token').then((r) => r.json()) }); // -> { url, token }
//   const stop = rt.subscribe('room-1', (data, message) => console.log(message.from, data));
//   await rt.publish('room-1', { text: 'Hello' });        // -> { delivered }
//   const { members } = await rt.presence('room-1');
//   rt.on('join', (e) => ...); rt.on('leave', ...); rt.on('status', (s) => ...); // connecting|open|closed
//
// It reconnects by itself (asking `auth` for a fresh token), joins its channels again, and keeps the
// connection alive. Your server makes tokens with env.REALTIME.token({ user, channels, publish }).

const KEEPALIVE_MS = 8 * 60 * 1000; // API Gateway closes connections idle for 10 minutes
const REQUEST_MS = 10_000;

export class LyrRealtime {
  #options;
  #ws = null;
  #channels = new Map(); // channel -> Set(callback)
  #listeners = new Map(); // event -> Set(callback)
  #pending = new Map(); // ref -> { resolve, reject, timer }
  #queue = [];
  #ref = 0;
  #attempt = 0;
  #closed = false;
  #keepalive = null;
  #retry = null;
  status = 'connecting';

  // options: { url, token } or { auth: async () => ({ url, token }) }, plus WebSocket (for older runtimes).
  constructor(options = {}) {
    if (!options.auth && !(options.url && options.token)) throw new Error('LyrRealtime needs { url, token } or { auth }.');
    this.#options = options;
    this.#connect();
  }

  async #credentials() {
    if (this.#options.auth) {
      const out = await this.#options.auth();
      if (!out?.url || !out?.token) throw new Error('auth() must return { url, token }.');
      return out;
    }
    return { url: this.#options.url, token: this.#options.token };
  }

  #setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.#emit('status', status);
  }

  async #connect() {
    if (this.#closed) return;
    this.#setStatus('connecting');
    let creds;
    try {
      creds = await this.#credentials();
    } catch (err) {
      this.#emit('error', err);
      return this.#reconnectLater();
    }
    const Socket = this.#options.WebSocket || globalThis.WebSocket;
    const ws = new Socket(`${creds.url}?token=${encodeURIComponent(creds.token)}`);
    this.#ws = ws;
    ws.onopen = () => {
      this.#attempt = 0;
      this.#setStatus('open');
      for (const channel of this.#channels.keys()) this.#send({ type: 'subscribe', channel });
      for (const frame of this.#queue.splice(0)) this.#send(frame);
      clearInterval(this.#keepalive);
      this.#keepalive = setInterval(() => this.#send({ type: 'ping' }), KEEPALIVE_MS);
    };
    ws.onmessage = (event) => this.#receive(event.data);
    ws.onclose = () => {
      clearInterval(this.#keepalive);
      if (this.#ws === ws) this.#ws = null;
      if (this.#closed) return this.#setStatus('closed');
      this.#reconnectLater();
    };
    ws.onerror = () => {}; // onclose follows
  }

  #reconnectLater() {
    if (this.#closed) return;
    this.#setStatus('connecting');
    const delay = Math.min(30_000, 500 * 2 ** this.#attempt) * (0.5 + Math.random() / 2);
    this.#attempt += 1;
    clearTimeout(this.#retry);
    this.#retry = setTimeout(() => this.#connect(), delay);
  }

  #send(frame) {
    if (this.#ws && this.#ws.readyState === 1) this.#ws.send(JSON.stringify(frame));
    else if (!['ping', 'subscribe', 'unsubscribe'].includes(frame.type)) this.#queue.push(frame);
  }

  #request(frame) {
    const ref = `r${(this.#ref += 1)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(ref);
        reject(new Error('Lyrcloud Realtime didn’t answer in time.'));
      }, REQUEST_MS);
      this.#pending.set(ref, { resolve, reject, timer });
      this.#send({ ...frame, ref });
    });
  }

  #receive(text) {
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (frame.ref !== undefined && this.#pending.has(frame.ref)) {
      const { resolve, reject, timer } = this.#pending.get(frame.ref);
      clearTimeout(timer);
      this.#pending.delete(frame.ref);
      if (frame.type === 'error') reject(new Error(frame.message));
      else resolve(frame);
      return;
    }
    if (frame.type === 'message') {
      for (const callback of this.#channels.get(frame.channel) || []) callback(frame.data, frame);
    } else if (frame.type === 'join' || frame.type === 'leave') {
      this.#emit(frame.type, frame);
    } else if (frame.type === 'error') {
      this.#emit('error', new Error(frame.message));
    }
  }

  #emit(event, value) {
    for (const callback of this.#listeners.get(event) || []) {
      try {
        callback(value);
      } catch (err) {
        console.error(err);
      }
    }
  }

  // Listen for 'join', 'leave', 'status' or 'error'. Returns a function that stops listening.
  on(event, callback) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(callback);
    return () => this.#listeners.get(event)?.delete(callback);
  }

  // Joins a channel and calls back with each message's data. Returns a function that leaves again.
  subscribe(channel, callback) {
    const first = !this.#channels.has(channel);
    if (first) this.#channels.set(channel, new Set());
    this.#channels.get(channel).add(callback);
    if (first) this.#send({ type: 'subscribe', channel });
    return () => {
      const set = this.#channels.get(channel);
      if (!set) return;
      set.delete(callback);
      if (!set.size) {
        this.#channels.delete(channel);
        this.#send({ type: 'unsubscribe', channel });
      }
    };
  }

  // Sends to everyone in a channel (the token must allow publishing there). -> { delivered }
  async publish(channel, data) {
    const out = await this.#request({ type: 'publish', channel, data });
    return { delivered: out.delivered };
  }

  // Who is in a channel. -> { connections, anonymous, members: [{ user, info, connections }] }
  async presence(channel) {
    const { type, ref, channel: _c, ...rest } = await this.#request({ type: 'presence', channel });
    return rest;
  }

  close() {
    this.#closed = true;
    clearInterval(this.#keepalive);
    clearTimeout(this.#retry);
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new Error('Closed.'));
    }
    this.#pending.clear();
    if (this.#ws) this.#ws.close();
    else this.#setStatus('closed');
  }
}

export default LyrRealtime;
