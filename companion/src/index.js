const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { ScreepsApi, SCOUT_MAIN } = require('./screeps');
const { World } = require('./world');
const { PlayerView } = require('./player');
const { generateMissingRooms } = require('./cli');

const port = Number(process.env.PORT || 21080);
const sharedCode = process.env.SHARED_CODE || '';
const ownerUsername = process.env.SCREEPS_OWNER_USERNAME || '';
const ownerPassword = process.env.SCREEPS_OWNER_PASSWORD || '';
const screepsUrl = process.env.SCREEPS_URL || 'http://screeps:21025';

if (!sharedCode || !ownerUsername || !ownerPassword) {
  console.error('SHARED_CODE, SCREEPS_OWNER_USERNAME, and SCREEPS_OWNER_PASSWORD are required');
  process.exit(1);
}

const world = new World({
  url: screepsUrl,
  ownerUsername,
  ownerPassword,
  room: process.env.ROOM || '',
  seedStarter: process.env.SEED_STARTER !== '0'
});

const clients = new Set();
const attempts = new Map();
const sessions = new Map();
const SESSION_DAYS = 7;
const WORLD_FULL = 'The world is full. Every room is claimed. Ask the host to free a room.';

// A session keeps a logged-in player across a page refresh without ever storing a password.
// The Screeps token rotates on each request, so we rewrite it as it changes.
function newSession(player) {
  const id = crypto.randomBytes(24).toString('hex');
  sessions.set(id, {
    username: player.username,
    userId: player.userId,
    token: player.api.token,
    updated: Date.now()
  });
  return id;
}

function sessionAlive(row) {
  return Boolean(row) && Date.now() - row.updated < SESSION_DAYS * 24 * 60 * 60 * 1000;
}

function dropSessionsFor(username) {
  for (const [id, row] of sessions) {
    if (row.username === username) sessions.delete(id);
  }
}

function codesMatch(input) {
  const left = crypto.createHash('sha256').update(String(input), 'utf8').digest();
  const right = crypto.createHash('sha256').update(sharedCode, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

function rateLimited(ip) {
  const now = Date.now();
  const row = attempts.get(ip) || { fails: 0, reset: now + 15 * 60 * 1000 };
  if (now > row.reset) {
    row.fails = 0;
    row.reset = now + 15 * 60 * 1000;
  }
  attempts.set(ip, row);
  return row.fails >= 8;
}

function markFail(ip) {
  const row = attempts.get(ip) || { fails: 0, reset: Date.now() + 15 * 60 * 1000 };
  row.fails += 1;
  attempts.set(ip, row);
}

function send(socket, message) {
  if (socket.readyState === 1) socket.send(JSON.stringify(message));
}

function validUsername(username) {
  return typeof username === 'string' && /^[A-Za-z0-9_-]{3,20}$/.test(username);
}

async function handleRegister(socket, message, ip) {
  if (rateLimited(ip)) {
    send(socket, { type: 'register', ok: false, error: 'Too many attempts. Wait and try again.' });
    return;
  }
  if (message.step === 'code') {
    const username = typeof message.username === 'string' ? message.username.trim() : '';
    if (!validUsername(username) || !codesMatch(message.code || '')) {
      markFail(ip);
      socket.pending = null;
      send(socket, { type: 'register', step: 'code', ok: false, error: 'Signup was rejected.' });
      return;
    }
    const api = new ScreepsApi(screepsUrl);
    try {
      const taken = await api.request('GET', '/api/register/check-username?username=' + encodeURIComponent(username), null, false);
      if (taken.error) {
        send(socket, { type: 'register', step: 'code', ok: false, error: 'That username is taken.' });
        return;
      }
    } catch (error) {
      send(socket, { type: 'register', step: 'code', ok: false, error: 'That username is taken.' });
      return;
    }
    socket.pending = { username, at: Date.now() };
    send(socket, { type: 'register', step: 'code', ok: true });
    return;
  }
  if (message.step === 'password') {
    const pending = socket.pending;
    const password = typeof message.password === 'string' ? message.password : '';
    if (!pending || Date.now() - pending.at > 10 * 60 * 1000) {
      socket.pending = null;
      send(socket, { type: 'register', step: 'password', ok: false, error: 'Start again with the signup word.' });
      return;
    }
    if (password.length < 8) {
      send(socket, { type: 'register', step: 'password', ok: false, error: 'Use at least 8 characters.' });
      return;
    }
    const api = new ScreepsApi(screepsUrl);
    try {
      await api.register(pending.username, password);
      socket.pending = null;
      send(socket, { type: 'register', step: 'password', ok: true, username: pending.username });
    } catch (error) {
      markFail(ip);
      send(socket, { type: 'register', step: 'password', ok: false, error: 'Could not create that account.' });
    }
  }
}

function stopPlayer(socket) {
  if (!socket.player) return;
  socket.player.stop();
  socket.player = null;
}

function showOwnerColony(socket) {
  socket.session = null;
  send(socket, { type: 'logout', ok: true });
  send(socket, world.snapshot());
}

async function handleLogin(socket, message, ip) {
  if (rateLimited(ip)) {
    send(socket, { type: 'auth', ok: false, error: 'Too many attempts. Wait and try again.' });
    return;
  }
  const username = typeof message.username === 'string' ? message.username.trim() : '';
  const password = typeof message.password === 'string' ? message.password : '';
  if (!validUsername(username) || !password) {
    markFail(ip);
    send(socket, { type: 'auth', ok: false, error: 'Login failed.' });
    return;
  }
  const api = new ScreepsApi(screepsUrl);
  try {
    await api.signin(username, password);
    const me = await api.me();
    stopPlayer(socket);
    dropSessionsFor(me.username || username);
    const player = new PlayerView({
      api,
      userId: me._id,
      username: me.username || username,
      gcl: me.gcl,
      ownerRoom: world.room || process.env.ROOM || 'W5N5',
      cliHost: new URL(screepsUrl).hostname,
      seedStarter: process.env.SEED_STARTER !== '0'
    });
    socket.player = player;
    socket.session = { username: player.username, userId: player.userId };
    const sessionId = newSession(player);
    socket.session.id = sessionId;
    player.onEvent((update) => send(socket, update));
    send(socket, { type: 'auth', ok: true, username: socket.session.username, userId: socket.session.userId, session: sessionId });
    send(socket, { type: 'scout', source: SCOUT_MAIN });
    await player.prepare();
    player.watch();
    keepSessionFresh(sessionId, player);
  } catch (error) {
    console.error('login:', error.message);
    if (/world full/.test(error.message)) {
      stopPlayer(socket);
      socket.session = null;
      send(socket, { type: 'auth', ok: false, error: WORLD_FULL });
      return;
    }
    const opened = Boolean(socket.player);
    stopPlayer(socket);
    socket.session = null;
    if (!opened) {
      markFail(ip);
      send(socket, { type: 'auth', ok: false, error: 'Login failed.' });
      return;
    }
    send(socket, { type: 'logout', ok: true });
    send(socket, world.snapshot());
    send(socket, { type: 'log', tick: world.tick, text: 'Could not open that colony.' });
  }
}

async function handleRestart(socket) {
  const player = socket.player;
  if (!player) {
    send(socket, { type: 'restart', ok: false, error: 'Log in to start over.' });
    return;
  }
  try {
    const room = await player.restart();
    if (player.username === world.ownerUsername) await world.retarget(room);
    send(socket, { type: 'restart', ok: true });
  } catch (error) {
    console.error('restart:', error.message);
    const message = /world full/.test(error.message)
      ? WORLD_FULL
      : error.message === 'The colony is still alive.' ? error.message : 'Could not start over.';
    send(socket, { type: 'restart', ok: false, error: message });
  }
}

async function handleCode(socket, message) {
  if (!socket.player) {
    send(socket, { type: 'code', ok: false, error: 'Log in to edit your script.' });
    return;
  }
  try {
    await socket.player.saveMain(message.source);
    send(socket, { type: 'code', ok: true });
  } catch (error) {
    send(socket, { type: 'code', ok: false, error: 'Could not save.' });
  }
}

async function handleResume(socket, message) {
  const id = typeof message.session === 'string' ? message.session : '';
  const row = sessions.get(id);
  if (!sessionAlive(row)) {
    sessions.delete(id);
    send(socket, { type: 'resume', ok: false });
    return;
  }
  const api = new ScreepsApi(screepsUrl);
  api.token = row.token;
  try {
    const me = await api.me();
    stopPlayer(socket);
    const player = new PlayerView({
      api,
      userId: me._id,
      username: me.username || row.username,
      gcl: me.gcl,
      ownerRoom: world.room || process.env.ROOM || 'W5N5',
      cliHost: new URL(screepsUrl).hostname,
      seedStarter: process.env.SEED_STARTER !== '0'
    });
    socket.player = player;
    socket.session = { username: player.username, userId: player.userId, id };
    player.onEvent((update) => send(socket, update));
    send(socket, { type: 'auth', ok: true, username: socket.session.username, userId: socket.session.userId, session: id });
    send(socket, { type: 'scout', source: SCOUT_MAIN });
    await player.prepare();
    player.watch();
    keepSessionFresh(id, player);
  } catch (error) {
    console.error('resume:', error.message);
    sessions.delete(id);
    stopPlayer(socket);
    socket.session = null;
    send(socket, { type: 'resume', ok: false });
  }
}

// Track the rotating token so a later refresh resumes with a valid one.
function keepSessionFresh(id, player) {
  const timer = setInterval(() => {
    const row = sessions.get(id);
    if (!row || !player.api.token || socketGone(player)) return;
    if (row.token !== player.api.token) {
      row.token = player.api.token;
      row.updated = Date.now();
    }
  }, 15000);
  if (timer.unref) timer.unref();
}

function socketGone(player) {
  return player.stopped;
}

async function handleWatch(socket, message) {
  if (!socket.player) {
    send(socket, { type: 'watch', ok: false, error: 'Log in to look at other rooms.' });
    return;
  }
  try {
    const room = await socket.player.watchRoom(message.room);
    send(socket, { type: 'watch', ok: true, room });
  } catch (error) {
    send(socket, { type: 'watch', ok: false, error: error.message });
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(404);
  res.end();
});

const sockets = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, 'http://companion');
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  sockets.handleUpgrade(request, socket, head, (ws) => {
    sockets.emit('connection', ws, request);
  });
});

sockets.on('connection', (socket, request) => {
  const ip = (request.headers['x-forwarded-for'] || request.socket.remoteAddress || 'unknown').toString().split(',')[0].trim();
  clients.add(socket);
  socket.session = null;
  socket.pending = null;
  send(socket, world.snapshot());
  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      return;
    }
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'login') handleLogin(socket, message, ip);
    if (message.type === 'register') handleRegister(socket, message, ip);
    if (message.type === 'logout') {
      if (socket.session && socket.session.id) sessions.delete(socket.session.id);
      stopPlayer(socket);
      showOwnerColony(socket);
    }
    if (message.type === 'code') handleCode(socket, message);
    if (message.type === 'restart') handleRestart(socket);
    if (message.type === 'watch') handleWatch(socket, message);
    if (message.type === 'resume') handleResume(socket, message);
  });
  socket.on('close', () => {
    stopPlayer(socket);
    clients.delete(socket);
    socket.session = null;
    socket.pending = null;
  });
});

world.onEvent((message) => {
  for (const socket of clients) {
    if (socket.player) continue;
    send(socket, message);
  }
});

async function ensureWorld() {
  if (process.env.GENERATE_WORLD === '0') return;
  const api = new ScreepsApi(screepsUrl);
  let size = 7;
  try {
    const world = await api.worldSize();
    size = Number(world.width) || Number(world.height) || size;
  } catch (error) {
    console.error('world-size:', error.message);
  }
  if (size > 7) size = 7;
  const skip = [process.env.ROOM || 'W5N5'];
  const exists = async (name) => {
    try {
      await api.terrain(name);
      return true;
    } catch (error) {
      return false;
    }
  };
  console.log('world: checking ' + size * size + ' rooms');
  const result = await generateMissingRooms(new URL(screepsUrl).hostname, size, {
    skip,
    exists,
    waitFor: exists,
    log: (line) => console.log('world: ' + line)
  });
  console.log('world: created ' + result.created + ', failed ' + result.failed + ', checked ' + result.total);
}

server.listen(port, '0.0.0.0', () => {
  console.log('companion listening on ' + port);
  world.start();
  ensureWorld().catch((error) => console.error('world generation:', error.message));
});
