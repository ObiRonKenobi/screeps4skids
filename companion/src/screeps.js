const zlib = require('zlib');

const STARTER_MAIN = `module.exports.loop = function () {
    var spawn = Game.spawns.Spawn1;
    var creeps = Object.keys(Game.creeps);
    if (spawn && creeps.length < 2 && !spawn.spawning) {
        spawn.spawnCreep([WORK, CARRY, MOVE], 'harvester' + Game.time);
    }
    for (var i = 0; i < creeps.length; i++) {
        var creep = Game.creeps[creeps[i]];
        if (creep.store.getFreeCapacity() > 0) {
            var source = creep.pos.findClosestByRange(FIND_SOURCES);
            if (source && creep.harvest(source) === ERR_NOT_IN_RANGE) {
                creep.moveTo(source);
            }
        } else if (spawn) {
            if (creep.transfer(spawn, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) {
                creep.moveTo(spawn);
            }
        }
    }
};
`;

const SCOUT_MAIN = `module.exports.loop = function () {
    Memory.rooms = Memory.rooms || {};
    var spawn = Game.spawns.Spawn1;
    var home = spawn && spawn.room;
    if (!spawn || !home) return;

    if (!Memory.scout || !Game.creeps[Memory.scout]) {
        Memory.scout = 'scout' + Game.time;
        spawn.spawnCreep([MOVE], Memory.scout, { memory: { role: 'scout' } });
    }

    var names = Object.keys(Game.creeps);
    for (var i = 0; i < names.length; i++) {
        var creep = Game.creeps[names[i]];
        // Record every room a creep stands in, owned or empty. An empty room with a useful
        // mineral is exactly the one worth claiming, so it has to appear in the survey.
        var controller = creep.room.controller;
        var minerals = creep.room.find(FIND_MINERALS);
        var mineral = minerals.length ? minerals[0].mineralType : null;
        var ownerName = controller && controller.owner ? controller.owner.username : '';
        Memory.rooms[creep.room.name] = {
            seen: Game.time,
            owner: ownerName,
            level: controller ? controller.level : 0,
            mineral: mineral
        };
        var exits = creep.room.find(FIND_EXIT);
        if (!exits.length) continue;
        var next = null;
        for (var e = 0; e < exits.length; e++) {
            var roomName = creep.room.name;
            var target = exits[e];
            var neighbor = creep.room.name;
            if (target.x === 0) neighbor = stepRoom(roomName, -1, 0);
            else if (target.x === 49) neighbor = stepRoom(roomName, 1, 0);
            else if (target.y === 0) neighbor = stepRoom(roomName, 0, 1);
            else neighbor = stepRoom(roomName, 0, -1);
            if (!Memory.seen || !Memory.seen[neighbor]) {
                next = target;
                Memory.seen = Memory.seen || {};
                Memory.seen[neighbor] = true;
                break;
            }
        }
        if (!next) next = exits[Math.floor(Math.random() * exits.length)];
        creep.moveTo(next);
    }
};

function stepRoom(name, dx, dy) {
    var match = /^([WE])(\\d+)([NS])(\\d+)$/.exec(name);
    if (!match) return name;
    var x = match[1] === 'W' ? Number(match[2]) : -Number(match[2]);
    var y = match[3] === 'N' ? Number(match[4]) : -Number(match[4]);
    x += dx;
    y += dy;
    return (x >= 0 ? 'W' + x : 'E' + (-x)) + (y >= 0 ? 'N' + y : 'S' + (-y));
}
`;

class ScreepsApi {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = null;
  }

  async request(method, pathname, body, auth) {
    const headers = { 'content-type': 'application/json' };
    if (auth && this.token) {
      headers['x-token'] = this.token;
      headers['x-username'] = this.token;
    }
    const response = await fetch(this.baseUrl + pathname, {
      method,
      headers,
      body: body == null ? undefined : JSON.stringify(body)
    });
    const next = response.headers.get('x-token');
    if (next) this.token = next;
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (error) {
        data = { error: text };
      }
    }
    if (!response.ok || (data && data.error)) {
      const message = (data && data.error) || response.statusText || 'request failed';
      const err = new Error(String(message));
      err.status = response.status;
      err.data = data;
      throw err;
    }
    return data || {};
  }

  async signin(username, password) {
    const data = await this.request('POST', '/api/auth/signin', {
      email: username,
      password
    }, false);
    if (!data.token) throw new Error('sign-in did not return a token');
    this.token = data.token;
    return data.token;
  }

  async register(username, password) {
    return this.request('POST', '/api/register/submit', {
      username,
      password,
      email: username.toLowerCase() + '@players.screeps.local'
    }, false);
  }

  me() {
    return this.request('GET', '/api/auth/me', null, true);
  }

  worldStatus() {
    return this.request('GET', '/api/user/world-status', null, true);
  }

  worldSize() {
    return this.request('GET', '/api/game/world-size', null, false);
  }

  async terrain(room) {
    const data = await this.request('GET', '/api/game/room-terrain?encoded=1&room=' + encodeURIComponent(room), null, false);
    const row = data.terrain && data.terrain[0];
    if (!row || typeof row.terrain !== 'string') throw new Error('no terrain');
    return row.terrain;
  }

  placeSpawn(room, x, y, name) {
    return this.request('POST', '/api/game/place-spawn', { room, x, y, name }, true);
  }

  getCode() {
    return this.request('GET', '/api/user/code?branch=default', null, true);
  }

  saveCode(modules) {
    return this.request('POST', '/api/user/code', { branch: 'default', modules }, true);
  }

  time() {
    return this.request('GET', '/api/game/time', null, false);
  }

  async memory() {
    const data = await this.request('GET', '/api/user/memory', null, true);
    const raw = data && data.data;
    if (typeof raw !== 'string') return raw || {};
    if (raw.startsWith('gz:')) {
      const buffer = Buffer.from(raw.slice(3), 'base64');
      return JSON.parse(zlib.gunzipSync(buffer).toString('utf8'));
    }
    return JSON.parse(raw);
  }
}

function gclLevel(points) {
  let level = 1;
  const score = Number(points) || 0;
  while (level < 100 && Math.pow(level, 2.4) * 1000000 <= score) level += 1;
  return level;
}

function roomCandidates(size) {
  const span = Math.max(1, Math.min(15, Math.ceil(Number(size) || 1)));
  const names = [];
  for (let y = 0; y < span; y += 1) {
    for (let x = 0; x < span; x += 1) {
      names.push('W' + x + 'N' + y);
    }
  }
  return names;
}

function roomXY(name) {
  const match = /^([WE])(\d+)([NS])(\d+)$/.exec(String(name || ''));
  if (!match) return { x: 0, y: 0 };
  return {
    x: match[1] === 'W' ? Number(match[2]) : -Number(match[2]),
    y: match[3] === 'S' ? Number(match[4]) : -Number(match[4])
  };
}

function spawnTiles(terrain) {
  const plain = (x, y) => x >= 2 && y >= 2 && x <= 47 && y <= 47 && terrain[y * 50 + x] === '0';
  const tiles = [];
  for (let y = 2; y <= 47; y += 1) {
    for (let x = 2; x <= 47; x += 1) {
      if (plain(x, y) && plain(x - 1, y) && plain(x + 1, y) && plain(x, y - 1) && plain(x, y + 1)) {
        tiles.push({ x, y, dist: Math.abs(x - 25) + Math.abs(y - 25) });
      }
    }
  }
  tiles.sort((a, b) => a.dist - b.dist);
  return tiles.slice(0, 20);
}

module.exports = {
  STARTER_MAIN,
  SCOUT_MAIN,
  ScreepsApi,
  gclLevel,
  roomCandidates,
  roomXY,
  spawnTiles
};
