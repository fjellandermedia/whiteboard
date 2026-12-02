// Reläserver för whiteboarden: en Cloudflare Worker med ett Durable Object per rum.
// Eleverna skickar sina streck hit över WebSocket, servern sparar dem och skickar
// vidare till läraren. Läraren får hela rummet när hen ansluter, så en omladdning
// tappar ingenting. Servern tittar aldrig på innehållet utöver att hålla ordning
// på vilka streck som hör till vilken elev.

const MAX_NAME = 40;
const MAX_STROKE_JSON = 900_000; // tecken per elev, hålls under lagringsgränsen
const ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000; // rum rensas efter en veckas tystnad
const SAVE_DELAY_MS = 10000;

// Sidorna kan ligga på en annan adress än reläet, så alla vanliga svar får CORS-huvuden.
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers, webSocket: response.webSocket });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const m = /^\/room\/([A-Z0-9]{2,12})(\/events|\/send)?$/.exec(url.pathname);
    if (!m) {
      return new Response(JSON.stringify({ name: 'whiteboard-relay', ok: true }), {
        headers: { 'content-type': 'application/json', ...CORS },
      });
    }
    const id = env.ROOMS.idFromName(m[1]);
    const response = await env.ROOMS.get(id).fetch(request);
    return response.webSocket ? response : withCors(response);
  },
};

export class Room {
  constructor(state) {
    this.state = state;
    this.students = null; // clientId -> { name, strokes }
    this.background = []; // lärarens uppgift
    this.dirty = new Set();
    this.backgroundDirty = false;
    this.saveTimer = null;
    this.streams = new Set(); // öppna https-strömmar (SSE)
    this.heartbeatTimer = null;
  }

  async load() {
    if (this.students) return;
    this.students = new Map();
    const stored = await this.state.storage.list({ prefix: 's:' });
    for (const [key, value] of stored) this.students.set(key.slice(2), value);
    this.background = (await this.state.storage.get('bg')) || [];
  }

  // Två sätt att ansluta: WebSocket (billigast) eller, när WebSocket är
  // blockerat av nätverk eller säkerhetsregler, en https-ström (Server-Sent
  // Events) för att ta emot och POST-anrop för att skicka.
  async fetch(request) {
    const url = new URL(request.url);
    const sub = (/\/room\/[A-Z0-9]+(\/events|\/send)?$/.exec(url.pathname) || [])[1] || '';
    await this.load();
    if (sub === '/events') return this.openStream(request, url);
    if (sub === '/send') return this.receivePost(request, url);
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const auth = await this.authorize(url);
    if (!auth.ok) {
      server.accept();
      server.send(JSON.stringify({ t: 'error', code: auth.code, reason: auth.reason }));
      server.close(auth.code, auth.reason);
      return new Response(null, { status: 101, webSocket: client });
    }
    const tags = auth.role === 'student' ? ['student', auth.clientId] : [auth.role];
    this.state.acceptWebSocket(server, tags);
    server.serializeAttachment({ role: auth.role, clientId: auth.clientId });
    await this.onConnected(auth, {
      kind: 'ws',
      send: (msg) => server.send(JSON.stringify(msg)),
      close: (code, reason) => server.close(code, reason),
      is: (ws) => ws === server,
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  // Kontrollerar roll och nyckel. Returnerar { ok, role, clientId, name } eller { ok: false, code, reason }.
  async authorize(url) {
    const role = url.searchParams.get('role');
    const teacherKey = await this.state.storage.get('teacherKey');
    const key = String(url.searchParams.get('key') || '').slice(0, 64);
    if (role === 'teacher') {
      if (!key) return { ok: false, code: 4400, reason: 'key missing' };
      if (teacherKey && teacherKey !== key) return { ok: false, code: 4403, reason: 'wrong key' };
      if (!teacherKey) await this.state.storage.put('teacherKey', key);
      await this.touch();
      return { ok: true, role: 'teacher', clientId: '' };
    }
    if (role === 'task') {
      if (!key || !teacherKey || teacherKey !== key) return { ok: false, code: 4403, reason: 'wrong key' };
      return { ok: true, role: 'task', clientId: '' };
    }
    if (role === 'student') {
      const clientId = String(url.searchParams.get('client') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
      const name = String(url.searchParams.get('name') || '').slice(0, MAX_NAME);
      if (!clientId) return { ok: false, code: 4400, reason: 'client missing' };
      if (!teacherKey) return { ok: false, code: 4404, reason: 'no room' };
      return { ok: true, role: 'student', clientId, name };
    }
    return { ok: false, code: 4400, reason: 'unknown role' };
  }

  // Körs när en anslutning (av valfritt slag) har accepterats.
  async onConnected(auth, conn) {
    if (auth.role === 'teacher') {
      conn.send({ t: 'background', strokes: this.background });
      for (const [clientId, s] of this.students) {
        conn.send({ t: 'hello', clientId, name: s.name, strokes: s.strokes, connected: this.isConnected(clientId) });
      }
      conn.send({ t: 'ready' });
      return;
    }
    if (auth.role === 'task') {
      conn.send({ t: 'background', strokes: this.background });
      conn.send({ t: 'ready' });
      return;
    }
    // Elev: en ny flik eller omladdning ersätter en tidigare anslutning från samma elev.
    this.closeStudentConnections(auth.clientId, 4000, 'replaced', conn);
    await this.touch();
    let student = this.students.get(auth.clientId);
    if (!student) {
      student = { name: auth.name, strokes: [] };
      this.students.set(auth.clientId, student);
    } else if (auth.name) {
      student.name = auth.name;
    }
    this.markDirty(auth.clientId);
    this.toTeachers({ t: 'join', clientId: auth.clientId, name: student.name });
    conn.send({ t: 'background', strokes: this.background });
    conn.send({ t: 'ready' });
  }

  // ---------- https-läge: ström ut, POST in ----------

  async openStream(request, url) {
    const auth = await this.authorize(url);
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const entry = { role: auth.ok ? auth.role : 'none', clientId: auth.ok ? auth.clientId : '', writer, closed: false, lastSeen: Date.now() };
    const conn = {
      kind: 'sse',
      send: (msg) => this.streamWrite(entry, 'data: ' + JSON.stringify(msg) + '\n\n'),
      close: (code, reason) => this.closeStream(entry, code, reason),
      entry,
    };
    if (!auth.ok) {
      conn.send({ t: 'error', code: auth.code, reason: auth.reason });
      conn.close();
    } else {
      if (!this.streams) this.streams = new Set();
      this.streams.add(entry);
      this.ensureHeartbeat();
      await this.onConnected(auth, conn);
      if (request.signal) {
        request.signal.addEventListener('abort', () => this.dropStream(entry));
      }
    }
    return new Response(readable, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      },
    });
  }

  streamWrite(entry, text) {
    if (entry.closed) return;
    entry.writer.write(new TextEncoder().encode(text)).catch(() => this.dropStream(entry));
  }

  closeStream(entry, code, reason) {
    if (entry.closed) return;
    if (code) this.streamWrite(entry, 'data: ' + JSON.stringify({ t: 'error', code, reason: reason || '' }) + '\n\n');
    entry.closed = true;
    if (this.streams) this.streams.delete(entry);
    entry.writer.close().catch(() => {});
    this.afterStreamGone(entry);
  }

  dropStream(entry) {
    if (entry.closed) return;
    entry.closed = true;
    if (this.streams) this.streams.delete(entry);
    entry.writer.abort().catch(() => {});
    this.afterStreamGone(entry);
  }

  afterStreamGone(entry) {
    if (entry.role === 'student' && !this.isConnected(entry.clientId)) {
      this.toTeachers({ t: 'leave', clientId: entry.clientId });
    }
    if (this.streams && this.streams.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  // Håller strömmarna vid liv och släpper klienter som inte hörts av.
  // Klienterna skickar ett livstecken var 20:e sekund.
  ensureHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const entry of [...(this.streams || [])]) {
        if (now - (entry.lastSeen || 0) > 50000) this.dropStream(entry);
        else this.streamWrite(entry, ': ping\n\n');
      }
    }, 10000);
  }

  async receivePost(request, url) {
    if (request.method !== 'POST') return new Response('POST expected', { status: 405 });
    const auth = await this.authorize(url);
    if (!auth.ok) {
      return new Response(JSON.stringify({ t: 'error', code: auth.code, reason: auth.reason }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    let body;
    try {
      body = JSON.parse(await request.text());
    } catch (e) {
      return new Response('bad json', { status: 400 });
    }
    // Varje anrop räknas som livstecken för klientens ström.
    for (const e of this.streams || []) {
      if (e.role === auth.role && e.clientId === auth.clientId) e.lastSeen = Date.now();
    }
    const messages = Array.isArray(body) ? body : Array.isArray(body && body.messages) ? body.messages : [body];
    for (const msg of messages) {
      if (msg && msg.t === 'bye') {
        // Sidan stängs: stäng strömmen direkt så läraren ser det.
        for (const e of [...(this.streams || [])]) {
          if (e.role === auth.role && e.clientId === auth.clientId) this.closeStream(e, 0, '');
        }
        continue;
      }
      this.dispatch(auth.role, auth.clientId, msg);
    }
    return new Response(null, { status: 204 });
  }

  // ---------- WebSocket-händelser ----------

  async webSocketMessage(ws, data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
    } catch (e) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    await this.load();
    const att = ws.deserializeAttachment() || {};
    if (msg.t === 'ping') {
      ws.send(JSON.stringify({ t: 'pong' }));
      return;
    }
    this.dispatch(att.role, att.clientId, msg);
  }

  dispatch(role, clientId, msg) {
    if (!msg || typeof msg !== 'object' || msg.t === 'ping') return;
    if (role === 'student') return this.fromStudent(clientId, msg);
    if (role === 'teacher') return this.fromTeacher(msg);
    if (role === 'task') return this.fromTask(msg);
  }

  async webSocketClose(ws) {
    await this.load();
    const att = ws.deserializeAttachment() || {};
    // Den anslutning som stängs kan fortfarande finnas med i listan, så räkna bort den.
    if (att.role === 'student' && !this.isConnected(att.clientId, ws)) {
      this.toTeachers({ t: 'leave', clientId: att.clientId });
    }
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws);
  }

  async alarm() {
    // Rummet har varit tyst länge: rensa allt så koden kan återanvändas.
    await this.state.storage.deleteAll();
    this.students = new Map();
  }

  // ---------- Meddelanden ----------

  fromStudent(clientId, msg) {
    const student = this.students.get(clientId);
    if (!student) return;
    switch (msg.t) {
      case 'hello':
        if (typeof msg.name === 'string') student.name = msg.name.slice(0, MAX_NAME);
        student.strokes = Array.isArray(msg.strokes) ? msg.strokes.filter(validStroke) : [];
        this.toTeachers({ t: 'hello', clientId, name: student.name, strokes: student.strokes, connected: true });
        break;
      case 'ss':
        if (!validStroke(msg.s)) return;
        replaceOrPush(student.strokes, msg.s);
        this.toTeachers({ t: 'ss', clientId, s: msg.s });
        break;
      case 'sp': {
        const stroke = student.strokes.find((s) => s.id === msg.id);
        if (!stroke || !Array.isArray(msg.p)) return;
        for (const p of msg.p) if (validPoint(p)) stroke.points.push(p);
        this.toTeachers({ t: 'sp', clientId, id: msg.id, p: msg.p });
        break;
      }
      case 'se':
        break;
      case 'undo': {
        const i = student.strokes.findIndex((s) => s.id === msg.id);
        if (i >= 0) student.strokes.splice(i, 1);
        else student.strokes.pop();
        this.toTeachers({ t: 'undo', clientId, id: msg.id });
        break;
      }
      case 'clear':
        student.strokes = [];
        this.toTeachers({ t: 'clear', clientId });
        break;
      default:
        return;
    }
    this.markDirty(clientId);
  }

  fromTeacher(msg) {
    switch (msg.t) {
      case 'clear':
        for (const [clientId, s] of this.students) {
          s.strokes = [];
          this.markDirty(clientId);
        }
        this.toStudents({ t: 'clear' });
        this.toTeachers({ t: 'cleared' });
        break;
      case 'clear-one': {
        const clientId = String(msg.clientId || '');
        const student = this.students.get(clientId);
        if (!student) return;
        student.strokes = [];
        this.markDirty(clientId);
        this.toStudent(clientId, { t: 'clear' });
        this.toTeachers({ t: 'clear', clientId });
        break;
      }
      case 'remove-all': {
        // Alla elever kopplas bort och deras tavlor raderas. Uppgiften ligger kvar.
        const keys = [];
        for (const clientId of this.students.keys()) {
          this.closeStudentConnections(clientId, 4001, 'removed');
          keys.push('s:' + clientId);
        }
        this.students.clear();
        this.dirty.clear();
        if (keys.length) this.state.storage.delete(keys);
        this.toTeachers({ t: 'removed-all' });
        break;
      }
      case 'remove': {
        const clientId = String(msg.clientId || '');
        if (!this.students.has(clientId)) return;
        this.closeStudentConnections(clientId, 4001, 'removed');
        this.students.delete(clientId);
        this.state.storage.delete('s:' + clientId);
        this.toTeachers({ t: 'removed', clientId });
        break;
      }
      default:
        return;
    }
  }

  fromTask(msg) {
    if (msg.t !== 'background') return;
    this.background = Array.isArray(msg.strokes) ? msg.strokes.filter(validStroke) : [];
    trimStrokes({ strokes: this.background });
    this.backgroundDirty = true;
    this.markDirty(null);
    const out = { t: 'background', strokes: this.background };
    this.toStudents(out);
    this.toTeachers(out);
    this.toTasks(out);
  }

  // ---------- Hjälpfunktioner ----------

  isConnected(clientId, except) {
    if (this.state.getWebSockets(clientId).some((ws) => ws !== except)) return true;
    for (const e of this.streams || []) if (e.role === 'student' && e.clientId === clientId && e !== except) return true;
    return false;
  }

  // Stänger alla anslutningar för en elev, utom `keep`.
  closeStudentConnections(clientId, code, reason, keep) {
    for (const ws of this.state.getWebSockets(clientId)) {
      if (keep && keep.is && keep.is(ws)) continue;
      try { ws.close(code, reason); } catch (e) { /* ignorera */ }
    }
    for (const e of [...(this.streams || [])]) {
      if (e.role === 'student' && e.clientId === clientId && !(keep && keep.entry === e)) this.closeStream(e, code, reason);
    }
  }

  // Skickar till alla WebSockets med en viss tagg och alla strömmar som matchar.
  broadcast(tag, match, msg) {
    const text = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets(tag)) {
      try { ws.send(text); } catch (e) { /* stängd */ }
    }
    for (const e of this.streams || []) {
      if (match(e)) this.streamWrite(e, 'data: ' + text + '\n\n');
    }
  }

  toTeachers(msg) {
    this.broadcast('teacher', (e) => e.role === 'teacher', msg);
  }

  toStudent(clientId, msg) {
    this.broadcast(clientId, (e) => e.role === 'student' && e.clientId === clientId, msg);
  }

  toTasks(msg) {
    this.broadcast('task', (e) => e.role === 'task', msg);
  }

  toStudents(msg) {
    this.broadcast('student', (e) => e.role === 'student', msg);
  }

  async touch() {
    await this.state.storage.setAlarm(Date.now() + ROOM_TTL_MS);
  }

  markDirty(clientId) {
    if (clientId) this.dirty.add(clientId);
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, SAVE_DELAY_MS);
  }

  save() {
    const entries = {};
    for (const clientId of this.dirty) {
      const s = this.students.get(clientId);
      if (!s) continue;
      trimStrokes(s);
      entries['s:' + clientId] = s;
    }
    this.dirty.clear();
    if (this.backgroundDirty) {
      entries.bg = this.background;
      this.backgroundDirty = false;
    }
    if (Object.keys(entries).length) this.state.storage.put(entries);
  }
}

function validPoint(p) {
  return Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

function validStroke(s) {
  if (!s || typeof s !== 'object' || typeof s.id !== 'string') return false;
  if (s.tool === 'text') return typeof s.text === 'string';
  return Array.isArray(s.points);
}

function replaceOrPush(strokes, stroke) {
  const i = strokes.findIndex((s) => s.id === stroke.id);
  if (i >= 0) strokes[i] = stroke;
  else strokes.push(stroke);
}

// Håller en elevs sparade streck under lagringsgränsen genom att släppa de äldsta.
function trimStrokes(student) {
  while (student.strokes.length > 1 && JSON.stringify(student.strokes).length > MAX_STROKE_JSON) {
    student.strokes.splice(0, Math.max(1, Math.floor(student.strokes.length / 10)));
  }
}
