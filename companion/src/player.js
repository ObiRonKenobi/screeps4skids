const { STARTER_MAIN, gclLevel, roomCandidates, roomXY, spawnTiles } = require('./screeps');
const { openGameSocket, handleFrame, pick } = require('./world');
const { clearRespawnCooldown } = require('./cli');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let claimTail = Promise.resolve();

function exclusive(work) {
  const run = claimTail.then(work, work);
  claimTail = run.then(() => {}, () => {});
  return run;
}

function moduleText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.code === 'string') return value.code;
  return '';
}

class PlayerView {
  constructor(options) {
    this.api = options.api;
    this.userId = String(options.userId || '');
    this.username = options.username;
    this.colonyUser = options.username;
    this.ownerRoom = options.ownerRoom || '';
    this.cliHost = options.cliHost || 'screeps';
    this.seedStarter = options.seedStarter !== false;
    this.gcl = gclLevel(options.gcl);
    this.room = null;
    this.watched = null;
    this.ranksCache = null;
    this.terrain = null;
    this.objects = {};
    this.users = {};
    this.tick = null;
    this.cpu = null;
    this.logs = [];
    this.code = '';
    this.ready = false;
    this.authed = false;
    this.objectsReady = false;
    this.listeners = new Set();
    this.feed = null;
    this.stopped = false;
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(message) {
    for (const listener of this.listeners) listener(message);
  }

  pushLog(text) {
    const line = { tick: this.tick, text };
    this.logs.push(line);
    if (this.logs.length > 40) this.logs.shift();
    this.emit({ type: 'log', ...line });
  }

  status() {
    let energy = 0;
    let capacity = 0;
    Object.values(this.objects).forEach((object) => {
      if (!object || object.type === 'source' || object.type === 'mineral') return;
      const stored = object.store && object.store.energy;
      if (typeof stored === 'number') energy += stored;
      else if (typeof object.energy === 'number' && object.type !== 'source') energy += object.energy;
      const cap = object.storeCapacityResource && object.storeCapacityResource.energy;
      if (typeof cap === 'number') capacity += cap;
      else if (typeof object.energyCapacity === 'number' && object.type !== 'source') capacity += object.energyCapacity;
    });
    return { energy, capacity, cpu: this.cpu, gcl: this.gcl };
  }

  applyUsers(users) {
    if (!users) return;
    Object.entries(users).forEach(([id, user]) => {
      if (user) this.users[id] = { _id: user._id || id, username: user.username };
    });
  }

  applyObjects(patch, announce) {
    if (!patch) return;
    Object.entries(patch).forEach(([id, value]) => {
      if (value == null) {
        const previous = this.objects[id];
        if (announce && previous && previous.type === 'creep') {
          this.pushLog((previous.name || 'creep') + ' is gone');
        }
        delete this.objects[id];
        return;
      }
      const previous = this.objects[id];
      const next = pick(Object.assign({}, previous, value));
      this.objects[id] = next;
      if (!announce) return;
      if (!previous && next.type === 'creep') this.pushLog((next.name || 'creep') + ' is here');
      if (next.type === 'spawn' && next.spawning && next.spawning.name && (!previous || !previous.spawning || previous.spawning.name !== next.spawning.name)) {
        this.pushLog('Spawning ' + next.spawning.name);
      }
    });
  }

  snapshot() {
    return {
      type: 'snapshot',
      room: this.room,
      watched: this.watched || this.room,
      terrain: this.terrain,
      tick: this.tick,
      objects: this.objects,
      users: this.users,
      logs: this.logs,
      status: this.status(),
      colonyUser: this.colonyUser,
      code: this.code,
      ready: this.ready
    };
  }

  async prepare() {
    await this.ensureColony();
    this.watched = this.room;
    this.code = await readMain(this.api);
    this.terrain = await this.api.terrain(this.room);
    const time = await this.api.time();
    this.tick = Number(time.time);
    this.ready = true;
    this.logs.push({ tick: this.tick, text: 'This is ' + this.username + "'s colony." });
    this.emit(this.snapshot());
    await this.publishRooms();
  }

  watch() {
    if (this.stopped) return;
    this.authed = false;
    this.feed = openGameSocket(this.api.baseUrl, (socket, frame) => handleFrame(this, socket, frame));
    this.feed.done.catch((error) => {
      if (!this.stopped) console.error('player socket:', error.message);
    });
  }

  stop() {
    this.stopped = true;
    if (this.feed) this.feed.close();
  }

  // Owned rooms plus rooms this player's own script has recorded in Memory.rooms.
  async roomList() {
    const owned = [];
    if (this.room) owned.push(this.room);
    let found = [];
    try {
      const memory = await this.api.memory();
      const rooms = (memory && memory.rooms) || {};
      Object.keys(rooms).forEach((name) => {
        const row = rooms[name] || {};
        if (!/^[WE]\d+[NS]\d+$/.test(name)) return;
        if (name === this.room) return;
        if (row.owner && String(row.owner) === String(this.userId)) return;
        found.push(name);
      });
    } catch (error) {
      found = [];
    }
    found.sort();
    return { owned, found, watched: this.watched || this.room };
  }

  async allowedRooms() {
    const list = await this.roomList();
    return new Set(list.owned.concat(list.found));
  }

  async watchRoom(room) {
    if (!/^[WE]\d+[NS]\d+$/.test(String(room || ''))) throw new Error('bad room');
    const allowed = await this.allowedRooms();
    if (!allowed.has(room)) throw new Error('not a room you can see');
    if (room === (this.watched || this.room)) return room;
    const terrain = await this.api.terrain(room);
    this.watched = room;
    this.terrain = terrain;
    this.objects = {};
    this.objectsReady = false;
    this.authed = false;
    this.logs = [];
    this.emit(this.snapshot());
    const list = await this.roomList();
    this.emit({ type: 'rooms', ...list });
    // Closing the feed does not bring it back on its own: the socket's done promise resolves and
    // nothing listens for it here. Reopen explicitly so the new room actually streams objects.
    if (this.feed) this.feed.close();
    this.watch();
    return room;
  }

  watchHome() {
    this.watched = this.room;
  }

  // Rooms the player can switch between, re-read from Memory and sent to one socket.
  async publishRooms() {
    try {
      const list = await this.roomList();
      this.emit({ type: 'rooms', ...list });
    } catch (error) {
      console.error('room list:', error.message);
    }
  }

  isDead() {
    return colonyDead(this.objects, this.ready);
  }

  async restart() {
    if (!this.isDead()) throw new Error('The colony is still alive.');
    await this.api.request('POST', '/api/user/respawn', {}, true);
    await clearRespawnCooldown(this.cliHost, this.userId);
    if (this.feed) this.feed.close();
    this.feed = null;
    this.stopped = false;
    this.authed = false;
    this.objectsReady = false;
    this.objects = {};
    this.logs = [];
    this.ready = false;
    await this.writeStarter();
    this.room = await exclusive(() => this.claimFreshRoom());
    this.code = STARTER_MAIN;
    this.terrain = await this.api.terrain(this.room);
    const time = await this.api.time();
    this.tick = Number(time.time);
    this.ready = true;
    this.logs.push({ tick: this.tick, text: 'This is ' + this.username + "'s colony." });
    this.emit(this.snapshot());
    this.watch();
    return this.room;
  }

  async writeStarter() {
    const code = await this.api.getCode();
    const modules = {};
    Object.entries(code.modules || {}).forEach(([name, value]) => {
      modules[name] = moduleText(value);
    });
    modules.main = STARTER_MAIN;
    await this.api.saveCode(modules);
    this.code = STARTER_MAIN;
  }

  async saveMain(source) {
    if (typeof source !== 'string') throw new Error('Could not save.');
    if (source.length > 500000) throw new Error('That script is too large.');
    const code = await this.api.getCode();
    const modules = {};
    Object.entries(code.modules || {}).forEach(([name, value]) => {
      modules[name] = moduleText(value);
    });
    modules.main = source;
    await this.api.saveCode(modules);
    this.code = source;
  }

  async ensureColony() {
    const status = await this.api.worldStatus();
    if (status.status === 'normal') {
      const start = await this.api.request('GET', '/api/user/world-start-room', null, true);
      const room = start.room && start.room[0];
      if (!room) throw new Error('account has no room');
      this.room = room;
      await this.maybeSeedCode();
      return;
    }
    this.room = await exclusive(() => this.claimFreshRoom());
    await this.maybeSeedCode();
  }

  async claimFreshRoom() {
    let size = 8;
    try {
      const world = await this.api.worldSize();
      size = world.width || world.height || size;
    } catch (error) {
      console.error('world-size:', error.message);
    }
    const ranks = await this.colonyRanks(size);
    const candidates = await this.emptyRooms(size);
    if (!candidates.length) throw new Error('world full');
    candidates.sort((a, b) => this.roomScore(b, ranks) - this.roomScore(a, ranks));
    for (const name of candidates) {
      let terrain = null;
      try {
        terrain = await this.api.terrain(name);
      } catch (error) {
        continue;
      }
      const tiles = spawnTiles(terrain);
      for (const tile of tiles) {
        try {
          await this.api.placeSpawn(name, tile.x, tile.y, 'Spawn1');
          return name;
        } catch (error) {
          console.error('place-spawn', name, tile.x, tile.y, error.message);
          if (/already playing/i.test(error.message)) return name;
          if (/room busy/i.test(error.message)) break;
          if (/too soon/i.test(error.message)) {
            await clearRespawnCooldown(this.cliHost, this.userId);
            await sleep(500);
            try {
              await this.api.placeSpawn(name, tile.x, tile.y, 'Spawn1');
              return name;
            } catch (retryError) {
              console.error('place-spawn', name, tile.x, tile.y, retryError.message);
              if (/already playing/i.test(retryError.message)) return name;
              if (/room busy/i.test(retryError.message)) break;
            }
          }
        }
      }
    }
    throw new Error('world full');
  }

  // Every room that has terrain and no owner, never the owner's home room.
  async emptyRooms(size) {
    const names = roomCandidates(size);
    const open = [];
    for (const name of names) {
      if (name === this.ownerRoom) continue;
      try {
        await this.api.terrain(name);
      } catch (error) {
        continue;
      }
      if (await this.roomOwned(name)) continue;
      open.push(name);
    }
    return open;
  }

  // Rooms other players hold, with a rough strength. Cached briefly so one signup
  // does not re-probe the whole map for the next.
  async colonyRanks(size) {
    const now = Date.now();
    if (this.ranksCache && now - this.ranksCache.at < 5 * 60 * 1000) return this.ranksCache.rows;
    const rows = [];
    for (const name of roomCandidates(size)) {
      if (name === this.ownerRoom) {
        rows.push({ room: name, level: 6 });
        continue;
      }
      let owner = null;
      try {
        const overview = await this.api.request('GET', '/api/game/room-overview?room=' + encodeURIComponent(name), null, true);
        owner = overview && overview.owner;
      } catch (error) {
        continue;
      }
      if (!owner) continue;
      const level = await this.probeLevel(name);
      rows.push({ room: name, level });
    }
    this.ranksCache = { at: now, rows };
    return rows;
  }

  // Reads a room's controller level from one short socket subscription.
  async probeLevel(room) {
    const api = this.api;
    return new Promise((resolve) => {
      let settled = false;
      let feed = null;
      const finish = (level) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (feed) feed.close();
        resolve(level);
      };
      const timer = setTimeout(() => finish(0), 8000);
      let authed = false;
      try {
        feed = openGameSocket(api.baseUrl, (socket, frame) => {
          if (typeof frame !== 'string') return;
          if (frame.startsWith('auth ok')) {
            socket.send('subscribe room:' + room);
            return;
          }
          if (!authed && (frame.startsWith('time ') || frame.startsWith('protocol '))) {
            authed = true;
            socket.send('auth ' + api.token);
            return;
          }
          let payload = null;
          try {
            payload = JSON.parse(frame);
          } catch (error) {
            return;
          }
          if (!Array.isArray(payload) || payload[0] !== 'room:' + room) return;
          const objects = (payload[1] || {}).objects || {};
          for (const id in objects) {
            const object = objects[id];
            if (object && object.type === 'controller') finish(Number(object.level) || 0);
          }
        });
      } catch (error) {
        finish(0);
      }
    });
  }

  roomScore(name, ranks) {
    const here = roomXY(name);
    let score = Math.random() * 2;
    let nearestWeak = 99;
    for (const row of ranks) {
      const there = roomXY(row.room);
      const dist = Math.max(Math.abs(here.x - there.x), Math.abs(here.y - there.y));
      if (row.level >= 5) {
        if (dist < 4) score -= (4 - dist) * 12;
      } else if (dist < nearestWeak) {
        nearestWeak = dist;
      }
    }
    if (nearestWeak < 99) score += Math.max(0, 8 - nearestWeak) * 2;
    return score;
  }

  async waitForTerrain(room) {
    let last = new Error('no terrain');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        return await this.api.terrain(room);
      } catch (error) {
        last = error;
        await sleep(400);
      }
    }
    throw last;
  }

  async roomOwned(room) {
    try {
      const overview = await this.api.request('GET', '/api/game/room-overview?room=' + encodeURIComponent(room), null, true);
      return Boolean(overview && overview.owner);
    } catch (error) {
      return false;
    }
  }

  async maybeSeedCode() {
    if (!this.seedStarter) return;
    const text = await readMain(this.api);
    if (text.trim()) return;
    await this.api.saveCode({ main: STARTER_MAIN });
  }
}

function colonyDead(objects, ready) {
  if (!ready) return false;
  const list = Object.values(objects || {});
  if (list.some((object) => object && object.type === 'creep')) return false;
  if (list.some((object) => object && object.type === 'spawn' && object.spawning)) return false;
  let energy = 0;
  list.forEach((object) => {
    if (!object || (object.type !== 'spawn' && object.type !== 'extension')) return;
    const stored = object.store && object.store.energy;
    if (typeof stored === 'number') energy += stored;
  });
  return energy < 200;
}

async function readMain(api) {
  const code = await api.getCode();
  return moduleText(code.modules && code.modules.main);
}

module.exports = { PlayerView };
