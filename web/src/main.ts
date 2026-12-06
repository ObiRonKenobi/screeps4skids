import { cargo, GameObject, RoomView } from './render';

type Panel = 'colony' | 'login' | 'create' | 'guide' | 'code';

interface Status {
  energy: number;
  capacity: number;
  cpu: number | null;
  gcl: number | null;
}

interface LogLine {
  tick: number | null;
  text: string;
}

const app = document.querySelector('#app');
if (!app) throw new Error('missing app');

const state: {
  panel: Panel;
  room: string;
  watched: string;
  rooms: { owned: string[]; found: string[]; watched: string; meta?: Record<string, { owner: string; level: number; mineral: string }> };
  scout: string;
  tick: number | null;
  viewer: string;
  viewerId: string;
  colonyUser: string;
  terrain: string | null;
  objects: Record<string, GameObject>;
  users: Record<string, { username?: string }>;
  logs: LogLine[];
  status: Status;
  selectedId: string | null;
  selectedTile: { x: number; y: number } | null;
  lastSeen: Record<string, { object: GameObject; tick: number | null; room: string }>;
  createStep: 'code' | 'password';
  message: string;
  code: string;
  codeVersion: number;
  restarting: boolean;
} = {
  panel: 'colony',
  room: '----',
  watched: '',
  rooms: { owned: [], found: [], watched: '' },
  scout: '',
  tick: null,
  viewer: 'VISITOR',
  viewerId: '',
  colonyUser: '',
  terrain: null,
  objects: {},
  users: {},
  logs: [],
  status: { energy: 0, capacity: 0, cpu: null, gcl: null },
  selectedId: null,
  selectedTile: null,
  lastSeen: {},
  createStep: 'code',
  message: '',
  code: '',
  codeVersion: 0,
  restarting: false
};

app.innerHTML = `
  <header>
    <div>RBYT3R.COM // SCREEPS PRIVATE SERVER // TICK: <b id="tick">----</b></div>
    <div>USER: <b id="user">VISITOR</b></div>
  </header>
  <div id="layout">
    <section id="map-wrap">
      <div id="room-name">ROOM ----</div>
      <div id="viewport"><canvas id="room"></canvas></div>
      <div id="room-foot">ROOM ----</div>
    </section>
    <aside>
      <nav>
        <button type="button" data-panel="colony" aria-pressed="true">COLONY</button>
        <button type="button" data-panel="login">LOG IN</button>
        <button type="button" data-panel="create">CREATE ACCOUNT</button>
        <button type="button" data-panel="guide">HOW TO PLAY</button>
      </nav>
      <div id="rooms-host"></div>
      <div id="panel"></div>
    </aside>
  </div>
`;

const tickEl = document.querySelector('#tick') as HTMLElement;
const userEl = document.querySelector('#user') as HTMLElement;
const roomName = document.querySelector('#room-name') as HTMLElement;
const roomFoot = document.querySelector('#room-foot') as HTMLElement;
const panel = document.querySelector('#panel') as HTMLElement;
const roomsHost = document.querySelector('#rooms-host') as HTMLElement;
const canvas = document.querySelector('#room') as HTMLCanvasElement;
const view = new RoomView(canvas);

const nav = document.querySelector('nav') as HTMLElement;
nav.addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest('button');
  if (!(button instanceof HTMLButtonElement)) return;
  if (button.dataset.panel === 'logout') {
    send({ type: 'logout' });
    return;
  }
  state.panel = button.dataset.panel as Panel;
  state.message = '';
  paintChrome();
});

canvas.addEventListener('click', (event) => {
  if (canvas.parentElement?.classList.contains('dragging')) return;
  const tile = view.tileAt(event.clientX, event.clientY);
  if (!tile) {
    state.selectedId = null;
    state.selectedTile = null;
  } else {
    state.selectedTile = { x: tile.x, y: tile.y };
    const onTile = objectsOnTile(tile.x, tile.y);
    if (!onTile.length) state.selectedId = null;
    else {
      const index = onTile.findIndex((object) => object._id === state.selectedId);
      state.selectedId = onTile[(index + 1) % onTile.length]._id;
    }
  }
  paintChrome();
});

let panelSignature = '';
let navSignature = '';
let announcedDead = false;

function signedIn() {
  return state.viewer !== 'VISITOR';
}

function paintNav() {
  const items: [Panel | 'logout', string][] = signedIn()
    ? [['colony', 'COLONY'], ['code', 'CODE'], ['logout', 'LOG OUT'], ['guide', 'HOW TO PLAY']]
    : [['colony', 'COLONY'], ['login', 'LOG IN'], ['create', 'CREATE ACCOUNT'], ['guide', 'HOW TO PLAY']];
  const signature = items.map(([id]) => id).join();
  if (signature !== navSignature) {
    navSignature = signature;
    nav.replaceChildren();
    items.forEach(([id, label]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.panel = id;
      button.textContent = label;
      nav.append(button);
    });
    if (!items.some(([id]) => id === state.panel)) state.panel = 'colony';
  }
  nav.querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.panel === state.panel));
  });
}

function paintChrome() {
  paintNav();
  const dead = colonyDead();
  if (dead && !announcedDead) state.panel = 'colony';
  announcedDead = dead;
  tickEl.textContent = state.tick == null ? '----' : String(state.tick);
  userEl.textContent = state.viewer;
  roomName.textContent = 'ROOM ' + (state.watched || state.room);
  roomFoot.textContent = 'ROOM ' + (state.watched || state.room);
  const signature = state.panel === 'colony'
    ? ['colony', state.selectedId, selectionKey(), state.logs.map((line) => line.text).join('|'), energyKey(), state.status.cpu, state.status.gcl, state.colonyUser, controllerKey(), dead ? 'dead' : '', state.restarting ? 'restart' : '', state.message, viewingOther() ? 'viewing' : ''].join('~')
    : state.panel === 'code'
      ? ['code', state.codeVersion, state.message].join('~')
      : [state.panel, state.createStep, state.message, state.panel === 'guide' ? state.colonyUser : ''].join('~');
  if (signature !== panelSignature) {
    panelSignature = signature;
    panel.replaceChildren(renderPanel());
  }
  paintRooms();
  view.draw({ terrain: state.terrain, objects: state.objects, selectedId: state.selectedId, hostile: isHostile });
}

// A creep belongs to someone else when it is not ours. A visitor is watching the host's
// colony, so the host's creeps read as friendly and any third party reads as hostile.
function isHostile(object: GameObject) {
  if (!object || object.type !== 'creep') return false;
  if (!object.user) return false;
  const owner = object.user;
  if (state.viewerId) return owner !== state.viewerId;
  const host = Object.keys(state.users).find((id) => state.users[id].username === state.colonyUser);
  return Boolean(host) && owner !== host;
}

// The room menus live outside #panel. The colony panel is rebuilt whenever energy or cpu
// changes, and rebuilding a <select> closes it before the choice can fire.
let roomsSlot: HTMLElement | null = null;
let roomsSignature = '';

function paintRooms() {
  const wanted = signedIn() && state.panel === 'colony';
  if (!wanted) {
    if (roomsSlot) {
      roomsSlot.remove();
      roomsSlot = null;
      roomsSignature = '';
    }
    return;
  }
  if (roomsSlot && !roomsSlot.isConnected) roomsHost.append(roomsSlot);
  const meta = state.rooms.meta || {};
  const metaKey = Object.keys(meta).sort().map((name) => {
    const info = meta[name];
    return [name, info.mineral || '', info.owner || '', info.level || 0].join(':');
  }).join(',');
  const signature = [state.room, state.watched, state.rooms.owned.join(), state.rooms.found.join(), metaKey, state.message].join('~');
  if (!roomsSlot) {
    roomsSlot = document.createElement('div');
    roomsSlot.id = 'rooms-slot';
    roomsHost.append(roomsSlot);
    roomsSignature = '';
  }
  if (signature === roomsSignature) return;
  roomsSignature = signature;
  roomsSlot.replaceChildren(section('ROOMS', roomList()));
}

function renderPanel(): HTMLElement {
  if (state.panel === 'login') return loginForm();
  if (state.panel === 'create') return createForm();
  if (state.panel === 'guide') return guide();
  if (state.panel === 'code') return codeForm();
  return colonyPanel();
}

function colonyPanel() {
  const root = document.createElement('div');
  if (colonyDead()) root.append(gameOver());
  if (viewingOther()) root.append(viewingBanner());
  root.append(section('SYSTEM LOGS', logList()));
  root.append(section('COLONY STATUS', colonyStatus()));
  root.append(section('UNIT DETAILS', unitList()));
  return root;
}

function viewingBanner() {
  const wrap = document.createElement('section');
  wrap.className = 'panel viewing';
  const text = document.createElement('p');
  text.textContent = 'VIEWING ' + state.watched + '. Your colony is ' + state.room + '.';
  const back = document.createElement('button');
  back.type = 'button';
  back.textContent = 'BACK TO COLONY';
  back.addEventListener('click', () => {
    if (state.room) send({ type: 'watch', room: state.room });
  });
  wrap.append(text, back);
  return wrap;
}

function roomList() {
  const wrap = document.createElement('div');
  wrap.className = 'room-list';
  const current = state.watched || state.room;
  const line = document.createElement('p');
  line.className = 'note';
  line.textContent = state.message
    ? state.message
    : 'Watching ' + current + '. Your colony is ' + state.room + '.';
  wrap.append(line);

  const meta = state.rooms.meta || {};
  const describe = (name: string) => {
    const info = meta[name];
    const bits: string[] = [];
    if (info) {
      if (info.mineral) bits.push(mineralName(info.mineral));
      else bits.push('no mineral');
      if (!info.owner) bits.push('unclaimed');
      else bits.push(info.owner);
      if (info.level) bits.push('level ' + info.level);
    }
    return bits.length ? name + ' - ' + bits.join(', ') : name;
  };

  const picker = (label: string, names: string[], empty: string) => {
    const field = document.createElement('label');
    field.className = 'room-pick';
    field.append(document.createTextNode(label));
    const select = document.createElement('select');
    if (!names.length) {
      const option = document.createElement('option');
      option.textContent = empty;
      option.value = '';
      select.append(option);
      select.disabled = true;
    } else {
      // A list that does not contain the room on screen must not pre-select its first room.
      // The browser would show that room as chosen, and clicking it would not fire change.
      if (!names.includes(current)) {
        const hold = document.createElement('option');
        hold.value = '';
        hold.textContent = 'Choose a room';
        select.append(hold);
      }
      names.forEach((name) => {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name === state.room ? describe(name) + ' (HOME)' : describe(name);
        select.append(option);
      });
      select.value = names.includes(current) ? current : '';
    }
    select.addEventListener('change', () => {
      const picked = select.value;
      const watching = state.watched || state.room;
      if (picked && picked !== watching) send({ type: 'watch', room: picked });
    });
    field.append(select);
    return field;
  };

  const claimed = state.rooms.owned.slice().sort();
  const visited = state.rooms.found.slice().sort();
  wrap.append(picker('CLAIMED', claimed, 'No rooms claimed yet'));
  wrap.append(picker('VISITED', visited, 'No rooms discovered yet'));
  return wrap;
}

function colonyDead() {
  if (!signedIn() || !state.terrain) return false;
  // Only judge death on the player's own home room. A scouted room has no spawn of theirs,
  // and showing START OVER while watching someone else's room is wrong.
  if (state.watched && state.watched !== state.room) return false;
  const objects = Object.values(state.objects);
  if (objects.some((object) => object.type === 'creep')) return false;
  if (objects.some((object) => object.type === 'spawn' && object.spawning)) return false;
  return energyPool().energy < 200;
}

function gameOver() {
  const wrap = document.createElement('section');
  wrap.className = 'panel game-over';
  wrap.append(heading('GAME OVER'));
  const message = document.createElement('p');
  message.textContent = 'Game Over! Your colony is dead.';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = state.restarting ? 'STARTING OVER...' : 'START OVER';
  button.disabled = state.restarting;
  button.addEventListener('click', () => {
    if (state.restarting) return;
    state.restarting = true;
    state.message = 'Starting over...';
    send({ type: 'restart' });
    paintChrome();
  });
  wrap.append(message, button);
  if (state.message) wrap.append(note(state.message));
  return wrap;
}

function section(title: string, body: HTMLElement) {
  const wrap = document.createElement('section');
  wrap.className = 'panel';
  const heading = document.createElement('h2');
  heading.textContent = title;
  wrap.append(heading, body);
  return wrap;
}

function logList() {
  const list = document.createElement('ul');
  list.className = 'log';
  const lines = state.logs.slice(-12);
  if (!lines.length) {
    const item = document.createElement('li');
    item.textContent = state.terrain ? 'Watching the colony.' : 'Waiting for the server.';
    list.append(item);
    return list;
  }
  lines.forEach((line) => {
    const item = document.createElement('li');
    const time = document.createElement('time');
    time.textContent = line.tick == null ? '[----]' : '[' + line.tick + ']';
    item.append(time, document.createTextNode(line.text));
    list.append(item);
  });
  return list;
}

function colonyStatus() {
  const wrap = document.createElement('div');
  wrap.append(statusList(), energyMeter(), controllerMeter());
  return wrap;
}

function viewingOther() {
  return Boolean(state.watched) && state.watched !== state.room;
}

function energyPool() {
  let energy = 0;
  let capacity = 0;
  if (viewingOther()) return { energy: 0, capacity: 0 };
  Object.values(state.objects).forEach((object) => {
    if (object.type !== 'spawn' && object.type !== 'extension') return;
    const stored = object.store && object.store.energy;
    energy += typeof stored === 'number' ? stored : (object.energy || 0);
    const cap = object.storeCapacityResource && object.storeCapacityResource.energy;
    capacity += typeof cap === 'number' ? cap : (object.energyCapacity || 0);
  });
  return { energy, capacity };
}

function energyKey() {
  const pool = energyPool();
  return pool.energy + ':' + pool.capacity;
}

function energyMeter() {
  const pool = energyPool();
  const wrap = document.createElement('div');
  wrap.className = 'meter';
  const label = document.createElement('div');
  label.className = 'meter-label';
  label.textContent = 'ENERGY POOL';
  const track = document.createElement('div');
  track.className = 'meter-track';
  const fill = document.createElement('div');
  fill.className = pool.capacity > 0 && pool.energy < 200 ? 'meter-fill meter-low' : 'meter-fill';
  track.append(fill);
  const readout = document.createElement('div');
  readout.className = 'meter-readout';
  if (pool.capacity <= 0) {
    readout.textContent = '----';
  } else {
    const pct = Math.max(0, Math.min(100, (pool.energy / pool.capacity) * 100));
    readout.textContent = formatNumber(pool.energy) + ' / ' + formatNumber(pool.capacity);
    fill.style.width = pct.toFixed(2) + '%';
  }
  wrap.append(label, track, readout);
  return wrap;
}

function statusList() {
  const list = document.createElement('dl');
  addRow(list, 'COLONY', state.colonyUser || '----');
  addRow(list, 'CPU', state.status.cpu == null ? '----' : state.status.cpu.toFixed(1) + 'ms');
  addRow(list, 'GCL', state.status.gcl == null ? '----' : String(state.status.gcl));
  return list;
}

const CONTROLLER_LEVELS: Record<number, number> = {
  1: 200,
  2: 45000,
  3: 135000,
  4: 405000,
  5: 1215000,
  6: 3645000,
  7: 10935000
};

function controllerObject() {
  if (viewingOther()) return undefined;
  return Object.values(state.objects).find((object) => object.type === 'controller');
}

function controllerTarget(controller: GameObject) {
  if (controller.progressTotal != null && controller.progressTotal > 0) return controller.progressTotal;
  if (controller.level == null) return 0;
  return CONTROLLER_LEVELS[controller.level] || 0;
}

function controllerKey() {
  const controller = controllerObject();
  if (!controller) return '';
  return [controller.level, controller.progress, controller.progressTotal].join(':');
}

function controllerMeter() {
  const wrap = document.createElement('div');
  wrap.className = 'meter';
  const label = document.createElement('div');
  label.className = 'meter-label';
  const track = document.createElement('div');
  track.className = 'meter-track';
  const fill = document.createElement('div');
  fill.className = 'meter-fill';
  track.append(fill);
  const readout = document.createElement('div');
  readout.className = 'meter-readout';
  const controller = controllerObject();
  const progress = controller?.progress ?? 0;
  const total = controller ? controllerTarget(controller) : 0;
  if (!controller || controller.level == null) {
    label.textContent = 'CONTROLLER';
    readout.textContent = '----';
  } else if (controller.level >= 8 || total <= 0) {
    label.textContent = 'CONTROLLER LEVEL ' + controller.level;
    readout.textContent = 'MAX';
    fill.style.width = '100%';
  } else {
    const pct = Math.max(0, Math.min(100, (progress / total) * 100));
    label.textContent = 'CONTROLLER LEVEL ' + controller.level;
    readout.textContent = formatNumber(progress) + ' / ' + formatNumber(total);
    fill.style.width = pct.toFixed(2) + '%';
  }
  wrap.append(label, track, readout);
  return wrap;
}

function positionText(x?: number, y?: number) {
  if (x == null || y == null) return '';
  return x + ',' + y;
}

function unitList() {
  const list = document.createElement('dl');
  const live = state.selectedId ? state.objects[state.selectedId] : undefined;
  // When the selected object has left this room, fall back to the last snapshot of it so the
  // panel does not blank out while a scout crosses a border.
  const remembered = !live && state.selectedId ? state.lastSeen[state.selectedId] : undefined;
  const object = live || (remembered ? remembered.object : undefined);
  if (object && remembered) {
    const away = document.createElement('p');
    away.className = 'note';
    away.textContent = 'Not in this room now. Last seen in ' + remembered.room + ' at tick ' + (remembered.tick ?? '----') + '.';
    list.append(away);
  }
  const position = object
    ? positionText(object.x, object.y)
    : positionText(state.selectedTile?.x, state.selectedTile?.y);
  if (!object && !position) {
    addRow(list, 'SELECTED', 'none');
    return list;
  }
  if (!object) {
    addRow(list, 'POSITION', position);
    return list;
  }
  const owner = object.user && state.users[object.user] ? (state.users[object.user].username || '') : '';
  if (object.type === 'creep' && isHostile(object)) {
    // An enemy tells you who it belongs to and nothing else. No name, cargo, health, or parts.
    addRow(list, 'TYPE', 'hostile creep');
    if (owner) addRow(list, 'OWNER', owner);
    if (position) addRow(list, 'POSITION', position);
    return list;
  }
  switch (object.type) {
    case 'creep':
      creepDetail(list, object, position, owner);
      return list;
    case 'constructionSite':
      addRow(list, 'NAME', 'construction site');
      addRow(list, 'TYPE', structureLabel(object.structureType));
      if (position) addRow(list, 'POSITION', position);
      addProgress(list, object.progress, object.progressTotal);
      return list;
    case 'mineral':
      addRow(list, 'NAME', mineralName(object.mineralType));
      addRow(list, 'TYPE', 'mineral deposit');
      if (position) addRow(list, 'POSITION', position);
      if (object.mineralAmount != null) addRow(list, 'AMOUNT', formatNumber(object.mineralAmount));
      if (object.density != null) addRow(list, 'DENSITY', String(object.density));
      if (object.ticksToRegeneration != null) addRow(list, 'REGENERATES IN', formatNumber(object.ticksToRegeneration) + ' ticks');
      return list;
    case 'source':
      addRow(list, 'TYPE', 'energy source');
      if (position) addRow(list, 'POSITION', position);
      addRow(list, 'ENERGY', formatNumber(object.energy ?? 0) + ' / ' + formatNumber(object.energyCapacity ?? 3000));
      return list;
    case 'energy':
      addRow(list, 'TYPE', 'dropped energy');
      if (position) addRow(list, 'POSITION', position);
      addRow(list, 'AMOUNT', formatNumber(object.amount ?? 0));
      return list;
    case 'ruin':
      addRow(list, 'TYPE', 'ruin of a ' + structureLabel(object.structure?.type));
      if (position) addRow(list, 'POSITION', position);
      if (object.structure && object.structure.hits != null) {
        addRow(list, 'HITS', formatNumber(object.structure.hits) + ' / ' + formatNumber(object.structure.hitsMax ?? object.structure.hits));
      }
      if (object.store) addRow(list, 'ENERGY', formatNumber(object.store.energy || 0));
      return list;
    case 'controller':
      addRow(list, 'TYPE', 'room controller');
      if (position) addRow(list, 'POSITION', position);
      addRow(list, 'LEVEL', String(object.level ?? 0));
      addProgress(list, object.progress, controllerTarget(object));
      if (object.user && owner) addRow(list, 'OWNER', owner);
      return list;
    case 'spawn':
      addRow(list, 'NAME', object.name || 'spawn');
      if (position) addRow(list, 'POSITION', position);
      addRow(list, 'ENERGY', storeText(object, 'energy'));
      if (object.spawning && object.spawning.name) {
        addRow(list, 'SPAWNING', object.spawning.name);
        if (object.spawning.remainingTime != null) addRow(list, 'TICKS LEFT', formatNumber(object.spawning.remainingTime));
      } else {
        addRow(list, 'SPAWNING', 'idle');
      }
      return list;
    case 'extension':
    case 'container':
      addRow(list, 'TYPE', structureLabel(object.type));
      if (position) addRow(list, 'POSITION', position);
      addRow(list, 'ENERGY', storeText(object, 'energy'));
      addHitRow(list, object);
      return list;
    case 'storage':
      addRow(list, 'TYPE', 'storage');
      if (position) addRow(list, 'POSITION', position);
      addRow(list, 'ENERGY', formatNumber(object.store?.energy ?? 0));
      addRow(list, 'FREE SPACE', formatNumber(freeCapacity(object)));
      return list;
    case 'link':
      addRow(list, 'TYPE', 'link');
      if (position) addRow(list, 'POSITION', position);
      addRow(list, 'ENERGY', formatNumber(object.store?.energy ?? 0) + ' / ' + formatNumber(object.storeCapacityResource?.energy ?? 800));
      if (object.cooldown) addRow(list, 'COOLDOWN', formatNumber(object.cooldown) + ' ticks');
      return list;
    case 'tower':
      addRow(list, 'TYPE', 'tower');
      if (position) addRow(list, 'POSITION', position);
      addRow(list, 'ENERGY', formatNumber(object.store?.energy ?? 0) + ' / ' + formatNumber(object.storeCapacityResource?.energy ?? 1000));
      addRow(list, 'CAN', towerCapability(object.store?.energy ?? 0));
      return list;
    case 'road':
      addRow(list, 'NAME', 'road');
      addRow(list, 'TYPE', 'road');
      if (position) addRow(list, 'POSITION', position);
      addHitRow(list, object);
      return list;
    case 'rampart':
      addRow(list, 'TYPE', 'rampart');
      if (position) addRow(list, 'POSITION', position);
      addHitRow(list, object);
      addRow(list, 'ENEMIES', 'blocked');
      return list;
    case 'constructedWall':
      addRow(list, 'TYPE', 'wall');
      if (position) addRow(list, 'POSITION', position);
      addRow(list, 'HITS', formatNumber(object.hits ?? 0) + ' / ' + formatNumber(object.hitsMax ?? object.hits ?? 0));
      return list;
    default:
      addRow(list, 'NAME', object.name || object.type || 'object');
      addRow(list, 'TYPE', structureLabel(object.type));
      if (position) addRow(list, 'POSITION', position);
      if (owner) addRow(list, 'OWNER', owner);
      addHitRow(list, object);
      if (object.store) addRow(list, 'CARGO', storeText(object, 'energy'));
      return list;
  }
}

function creepDetail(list: HTMLDListElement, object: GameObject, position: string | undefined, owner: string) {
  addRow(list, 'NAME', object.name || 'creep');
  addRow(list, 'TYPE', 'creep');
  addRow(list, 'ROLE', creepRole(object));
  if (position) addRow(list, 'POSITION', position);
  if (owner) addRow(list, 'OWNER', owner);
  const parts = bodySummary(object);
  if (parts) addRow(list, 'BODY', parts);
  const damaged = bodyDamaged(object);
  if (damaged) addRow(list, 'DAMAGED', damaged);
  addRow(list, 'HEALTH', formatNumber(object.hits ?? 0) + ' / ' + formatNumber(object.hitsMax ?? 0));
  if (object.store) {
    const total = Object.values(object.store).reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0);
    const free = freeCapacity(object);
    addRow(list, 'CARGO', formatNumber(total) + ' / ' + formatNumber(total + free) + (free > 0 ? ' (' + formatNumber(free) + ' free)' : ' full'));
    const names = Object.keys(object.store).filter((key) => key !== 'energy' && object.store?.[key]);
    if (names.length) addRow(list, 'HOLDING', names.map((key) => key + ' x' + formatNumber(object.store?.[key] || 0)).join(', '));
  }
  if (object.fatigue) addRow(list, 'FATIGUE', formatNumber(object.fatigue));
  if (object.ticksToLive != null) addRow(list, 'LIFETIME', formatNumber(object.ticksToLive) + ' ticks');
}

// The role is the name prefix the colony script uses, so "miner721" reads as miner.
function creepRole(object: GameObject) {
  const name = object.name || '';
  const match = /^([a-zA-Z_-]+?)\d+$/.exec(name);
  if (match) return match[1];
  return 'unknown';
}

function bodySummary(object: GameObject) {
  if (!object.body || !object.body.length) return '';
  const counts: Record<string, number> = {};
  object.body.forEach((part) => {
    const type = part.type || 'unknown';
    counts[type] = (counts[type] || 0) + 1;
  });
  return Object.keys(counts).map((type) => counts[type] + ' ' + type.toUpperCase()).join(', ');
}

function bodyDamaged(object: GameObject) {
  if (!object.body) return '';
  const hurt = object.body.filter((part) => part.hits != null && part.hits < 100);
  if (!hurt.length) return '';
  const counts: Record<string, number> = {};
  hurt.forEach((part) => {
    const type = part.type || 'unknown';
    counts[type] = (counts[type] || 0) + 1;
  });
  return Object.keys(counts).map((type) => counts[type] + ' ' + type.toUpperCase()).join(', ');
}

function storeText(object: GameObject, resource: string) {
  const stored = object.store?.[resource];
  const amount = typeof stored === 'number' ? stored : (object.energy ?? 0);
  const cap = object.storeCapacityResource?.[resource] ?? object.storeCapacity ?? object.energyCapacity;
  if (cap == null) return formatNumber(amount);
  return formatNumber(amount) + ' / ' + formatNumber(cap);
}

function freeCapacity(object: GameObject) {
  const cap = object.storeCapacity ?? object.storeCapacityResource?.energy ?? 0;
  const used = object.store ? Object.values(object.store).reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0) : 0;
  return Math.max(0, cap - used);
}

function addHitRow(list: HTMLDListElement, object: GameObject) {
  if (object.hits == null) return;
  const max = object.hitsMax ?? object.hits;
  const pct = max > 0 ? Math.round((object.hits / max) * 100) : 0;
  addRow(list, 'HITS', formatNumber(object.hits) + ' / ' + formatNumber(max) + ' (' + pct + '%)');
}

function addProgress(list: HTMLDListElement, progress?: number, total?: number) {
  const have = progress ?? 0;
  const goal = total ?? 0;
  if (goal > 0) {
    const pct = Math.round((have / goal) * 100);
    addRow(list, 'PROGRESS', formatNumber(have) + ' / ' + formatNumber(goal) + ' (' + pct + '%)');
  } else {
    addRow(list, 'PROGRESS', formatNumber(have));
  }
}

function towerCapability(energy: number) {
  if (energy <= 0) return 'nothing, it is empty';
  const shots = Math.floor(energy / 10);
  return 'attack, heal, or repair, ' + formatNumber(shots) + ' actions';
}

function objectsOnTile(x: number, y: number) {
  const rank = (type?: string) => type === 'constructionSite' ? 0 : type === 'creep' ? 1 : 2;
  return Object.values(state.objects)
    .filter((object) => object.x === x && object.y === y)
    .sort((a, b) => rank(a.type) - rank(b.type) || (a._id < b._id ? -1 : 1));
}

function selectionKey() {
  const object = state.selectedId ? state.objects[state.selectedId] : undefined;
  const remembered = !object && state.selectedId ? state.lastSeen[state.selectedId] : undefined;
  const shown = object || (remembered ? remembered.object : undefined);
  if (shown) {
    const position = positionText(shown.x, shown.y);
    // Include the values the panel shows, or a selected creep's cargo and a spawn's timer
    // stay stale until you click something else.
    return [
      position,
      shown.structureType || '',
      shown.progress ?? 0,
      shown.progressTotal ?? 0,
      shown.store ? Object.keys(shown.store).sort().map((key) => key + ':' + shown.store?.[key]).join('|') : '',
      shown.storeCapacity ?? '',
      shown.hits ?? '',
      shown.ticksToLive ?? '',
      shown.fatigue ?? '',
      shown.spawning ? shown.spawning.name + ':' + (shown.spawning.remainingTime ?? '') : '',
      shown.level ?? '',
      object ? 'here' : 'away'
    ].join(':');
  }
  return positionText(state.selectedTile?.x, state.selectedTile?.y);
}

function mineralName(type?: string) {
  const names: Record<string, string> = {
    H: 'hydrogen',
    O: 'oxygen',
    U: 'utrium',
    L: 'lemergium',
    K: 'keanium',
    Z: 'zynthium',
    X: 'catalyst'
  };
  if (!type) return 'unknown mineral';
  return names[type] || type;
}

function structureLabel(type?: string) {
  if (!type) return '----';
  const names: Record<string, string> = {
    constructedWall: 'wall',
    extension: 'extension',
    road: 'road',
    spawn: 'spawn',
    rampart: 'rampart',
    container: 'container',
    tower: 'tower',
    storage: 'storage',
    link: 'link',
    extractor: 'extractor',
    lab: 'lab',
    terminal: 'terminal',
    observer: 'observer',
    nuker: 'nuker',
    factory: 'factory',
    powerSpawn: 'power spawn'
  };
  return names[type] || type.replace(/([A-Z])/g, ' $1').trim().toLowerCase();
}

function addRow(list: HTMLDListElement, name: string, value: string) {
  const term = document.createElement('dt');
  term.textContent = name;
  const detail = document.createElement('dd');
  detail.textContent = value;
  list.append(term, detail);
}

function loginForm() {
  const form = document.createElement('form');
  form.append(heading('LOG IN'), field('Username', 'login-user'), field('Password', 'login-pass', 'password'));
  const button = document.createElement('button');
  button.type = 'submit';
  button.textContent = 'ENTER';
  form.append(button, note(state.message));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const username = valueOf(form, 'login-user');
    const password = valueOf(form, 'login-pass');
    send({ type: 'login', username, password });
    state.message = 'Checking...';
    paintChrome();
  });
  return form;
}

function createForm() {
  const form = document.createElement('form');
  form.append(heading('CREATE ACCOUNT'));
  if (state.createStep === 'code') {
    form.append(field('Username', 'new-user'), field('Signup word', 'new-code', 'password'));
    const help = document.createElement('p');
    help.className = 'note';
    help.textContent = 'The signup word is the one given to you in person. Then you choose your own password.';
    const button = document.createElement('button');
    button.type = 'submit';
    button.textContent = 'CHECK WORD';
    form.append(help, button);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      send({ type: 'register', step: 'code', username: valueOf(form, 'new-user'), code: valueOf(form, 'new-code') });
      state.message = 'Checking...';
      paintChrome();
    });
  } else {
    form.append(field('Your password', 'new-pass', 'password'));
    const button = document.createElement('button');
    button.type = 'submit';
    button.textContent = 'CREATE';
    form.append(button);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      send({ type: 'register', step: 'password', password: valueOf(form, 'new-pass') });
      state.message = 'Creating...';
      paintChrome();
    });
  }
  form.append(note(state.message));
  return form;
}

function codeForm() {
  const form = document.createElement('form');
  form.append(heading('CODE'));
  const help = document.createElement('p');
  help.className = 'note';
  help.textContent = 'This is the main script for your colony. The server runs it every tick. Save sends it to your room.';
  const templates = document.createElement('div');
  templates.className = 'room-list';
  const load = (label: string, text: string) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'room-chip';
    button.textContent = label;
    button.addEventListener('click', () => {
      if (!text) return;
      state.code = text;
      state.codeVersion += 1;
      paintChrome();
    });
    templates.append(button);
  };
  load('SCOUT TEMPLATE', state.scout);
  const area = document.createElement('textarea');
  area.name = 'source';
  area.spellcheck = false;
  area.value = state.code;
  const button = document.createElement('button');
  button.type = 'submit';
  button.textContent = 'SAVE';
  form.append(help, templates, area, button, note(state.message));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    state.code = area.value;
    send({ type: 'code', source: area.value });
    state.message = 'Saving...';
    paintChrome();
  });
  return form;
}

function guide() {
  const root = document.createElement('div');
  root.className = 'guide';
  root.append(heading('HOW TO PLAY'));
  const host = state.colonyUser || 'the host';
  const paragraphs = [
    'Until you log in, this page shows ' + host + "'s colony, live. You can watch those creeps. You cannot command them.",
    'Screeps is played by writing JavaScript. The server runs your main loop every tick, even while you are away. You do not click units to move them.',
    'Create an account with the signup word you were given, then log in. The map switches to your colony. Open CODE to write and save your script.',
    'Logging in as ' + host + ' stays on this colony and opens CODE for this script.',
    'A colony starts with a spawn, energy sources, and a room controller. A creep is a body of parts: WORK mines, CARRY holds energy, MOVE walks.',
    'Your first script finds a source, mines it, and carries the energy back to the spawn. Feeding the controller raises the room level and unlocks more buildings.',
    'Log in and the ROOMS section lists your own rooms plus any room one of your creeps has stood in. Write that room into Memory.rooms and it becomes watchable. A scout walks room exits and records what it finds.',
    'Every account sees only its own rooms. A visitor always sees the host colony, and nobody can open a room they have not claimed or scouted.',
    'Viewing another room is watch-only. Your energy pool and controller meter read blank while you are looking elsewhere, so their numbers are never mistaken for yours.'
  ];
  paragraphs.forEach((text) => {
    const p = document.createElement('p');
    p.textContent = text;
    root.append(p);
  });
  const pre = document.createElement('pre');
  pre.textContent = `module.exports.loop = function () {
  for (const name in Game.creeps) {
    const creep = Game.creeps[name];
    if (creep.store.getFreeCapacity() > 0) {
      const source = creep.pos.findClosestByRange(FIND_SOURCES);
      if (source && creep.harvest(source) === ERR_NOT_IN_RANGE) creep.moveTo(source);
    } else if (Game.spawns.Spawn1) {
      if (creep.transfer(Game.spawns.Spawn1, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) {
        creep.moveTo(Game.spawns.Spawn1);
      }
    }
  }
};`;
  root.append(pre);
  root.append(guideList('PARTS', [
    ['WORK  100', 'Harvests, builds, repairs, upgrades, dismantles. Each WORK spends 1 energy per action and deals 1 damage in melee per part.'],
    ['CARRY  50', 'Holds up to 50 of any resource. Two CARRY parts means 100 energy. Needed for withdraw, transfer, and pickup.'],
    ['MOVE  50', 'One MOVE part moves one other part at full speed on open ground. Two MOVE parts move two parts, and so on.'],
    ['ATTACK  80', 'Melee combat. Deals 30 damage per part against adjacent creeps and structures.'],
    ['RANGED_ATTACK  150', 'Shoots creeps and structures within 3 tiles. 10 damage per part at range, more if it uses the same-tile blast.'],
    ['HEAL  250', 'Repairs a nearby creep. 12 hit points per part per action, doubled when healing itself.'],
    ['CLAIM  600', 'Takes ownership of a controller, reserves a neutral one, or attacks an enemy controller. Also adds 1 hit point per part.'],
    ['TOUGH  10', 'Cheap damage sponge. Takes hits first so the expensive parts behind it survive. No action of its own.'],
    ['body cost', 'A body is limited by the energy the spawn pool can hold. More parts means more energy to birth it.'],
    ['body size limit', 'At your controller level the pool is too small for the largest bodies. Bigger bodies come with more extensions.']
  ]));
  root.append(guideList('CREEP LIMITS', [
    ['energy per body', 'A creep cannot cost more than the spawn and extension pool can store at once.'],
    ['spawn time', 'Spawn time grows with the number of parts. A large creep blocks the spawn while it is built.'],
    ['lifetime', 'Every creep has a limited life shown as LIFETIME in UNIT DETAILS. Plan a replacement before it dies.'],
    ['one spawn per tick', 'Each spawn can only start one creep at a time.'],
    ['roles', 'The name prefix is the role your script assigns: miner, hauler, builder, upgrader, claim, scout.']
  ]));
  root.append(guideList('ACTIONS', [
    ['moveTo(target, opts)', 'Walk toward a position, creep, or structure. Any creep. Options include range, reusePath, and ignoreCreeps.'],
    ['harvest(target)', 'WORK. Mine an energy source, or a mineral if an extractor stands on it. Standing on a container drops the yield into it.'],
    ['build(site)', 'WORK. Spend carried energy on a construction site.'],
    ['repair(structure)', 'WORK. Spend energy to restore hits.'],
    ['upgradeController(controller)', 'WORK. Spend energy to raise the room level.'],
    ['dismantle(structure)', 'WORK. Tear an enemy structure down and recover half its energy.'],
    ['transfer(target, resource)', 'CARRY. Put carried resources into a structure or creep.'],
    ['withdraw(target, resource)', 'CARRY. Take resources out of a structure.'],
    ['pickup(resource)', 'CARRY. Pick up a dropped pile.'],
    ['drop(resource)', 'CARRY. Drop what this creep is holding onto the floor.'],
    ['attack(target)', 'ATTACK. Strike an adjacent creep or structure.'],
    ['rangedAttack(target)', 'RANGED_ATTACK. Shoot up to 3 tiles away.'],
    ['rangedMassAttack()', 'RANGED_ATTACK. Hit every enemy in range at once.'],
    ['heal(target)', 'HEAL. Heal an adjacent creep.'],
    ['rangedHeal(target)', 'HEAL. Heal a creep up to 3 tiles away.'],
    ['claimController(controller)', 'CLAIM. Take an unowned controller. Spends the creep.'],
    ['reserveController(controller)', 'CLAIM. Reserve a neutral controller without owning the room.'],
    ['attackController(controller)', 'CLAIM. Reduce a hostile controller so it can be taken.'],
    ['suicide()', 'Remove this creep immediately. Any creep.'],
    ['signController(controller)', 'Write text on a controller. One part, one tick, no energy.']
  ]));
  root.append(guideList('BUILDINGS', [
    ['spawn', 'Level 1. Births creeps. Holds 300 energy. Regenerates slowly while the pool is under 300.'],
    ['extension', 'Level 2, up to 40 by level 6. Adds 50 energy to the pool. 100 each at level 7, 200 at level 8. Cost 3,000.'],
    ['road', 'Any level. Halves walking fatigue. Decays, so the builder repairs it. Cost 300 on open ground, 1,500 on swamp.'],
    ['container', 'Any level, 5 max. Holds 2,000. Creeps walk on it. Decays. Miners drop straight into it. Cost 5,000.'],
    ['wall', 'Level 2. Blocks everything, your creeps included. Cheap to place, expensive to fill with hits.'],
    ['rampart', 'Level 2. Blocks enemies. Your creeps walk through. Put one on the spawn and storage.'],
    ['tower', 'Level 3, up to 6 by level 8. Holds 1,000. Shoots, heals, or repairs anywhere in the room at 10 energy per action.'],
    ['storage', 'Level 4. Holds 1,000,000 of anything. Does not decay. The colony battery. Cost 30,000.'],
    ['link', 'Level 5, 2 to start. Holds 800. Sends energy to another link in the room, losing 3 percent. Cost 5,000.'],
    ['extractor', 'Level 6. Built on the mineral so a creep can harvest it. Cost 5,000.'],
    ['lab', 'Level 6, 3 at first. Mixes minerals into boosts. Needs two supply labs and one reaction lab. Cost 50,000.'],
    ['terminal', 'Level 6. Sends resources to other rooms and trades on the market. Cost 100,000.'],
    ['factory', 'Level 7. Turns resources into commodities. Cost 100,000.'],
    ['observer', 'Level 8. Looks into any room within 10 rooms. The best way to watch without a creep there. Cost 8,000.'],
    ['power spawn', 'Level 8. Processes power into GCL. Cost 100,000.'],
    ['nuker', 'Level 8. Launches a nuke at another room. Cost 100,000.']
  ]));
  root.append(guideList('STRUCTURE LIMITS BY LEVEL', [
    ['level 1', '1 spawn, 5 containers, roads.'],
    ['level 2', '5 extensions, walls, ramparts.'],
    ['level 3', '10 extensions, 1 tower.'],
    ['level 4', '20 extensions, storage.'],
    ['level 5', '30 extensions, 2 towers, 2 links.'],
    ['level 6', '40 extensions, 3 links, extractor, 3 labs, terminal.'],
    ['level 7', '50 extensions at 100 energy, 2 spawns, 3 towers, 4 links.'],
    ['level 8', '60 extensions at 200 energy, 3 spawns, 6 towers, 6 links, observer, nuker, power spawn.']
  ]));
  root.append(guideList('MATERIALS', [
    ['energy', 'The only thing that matters early. Mines from sources, fills the pool, upgrades the controller, builds and repairs.'],
    ['oxide (O2)', 'Made from oxygen. Used in some boosts and commodities.'],
    ['hydrogen (H)', 'Combines with oxygen into hydroxide, the base of every boost.'],
    ['hydroxide (OH)', 'Made in a lab from H and O. The first step of every boost chain.'],
    ['utrium (U)', 'Base mineral that combines with OH into boosts.'],
    ['lemergium (L)', 'Base mineral that combines with OH into boosts.'],
    ['keanium (K)', 'Base mineral that combines with OH into boosts.'],
    ['zynthium (Z)', 'Base mineral that combines with OH into boosts.'],
    ['catalyst (X)', 'Needed for the strongest tier of boosts, and only after the others.'],
    ['ghodium (G)', 'Used in nukes and in controller safe modes.'],
    ['power', 'Processed by a power spawn for GCL. Comes from power banks.'],
    ['pixels', 'Generated automatically, tradeable for credits at level 6.'],
    ['which to claim', 'Hydrogen first, because oxygen only reacts with hydrogen. A second oxygen room is worth nothing.']
  ]));
  root.append(guideList('ROOM MECHANICS', [
    ['controller', 'The room level. Feeding it raises the level and unlocks more buildings. It decays if ignored.'],
    ['sources', 'Each room has one or two. They refill every 300 ticks and hold 3,000 energy.'],
    ['mineral', 'One deposit per room, mined with an extractor. Every room has a different element.'],
    ['exits', 'Open tiles on the edge of the room. Creeps walk through them to reach the next room.'],
    ['vision', 'You only see rooms your creeps or structures stand in, plus rooms you own.'],
    ['safe mode', 'A controller can be made invulnerable for a while. Usable once per level, costs ghodium.'],
    ['invader core', 'A hostile stronghold that appears in unexploited rooms and spawns attackers.'],
    ['reservation', 'A CLAIM creep can reserve a neutral room so others cannot claim it, at a fraction of the cost.']
  ]));
  root.append(guideList('CLAIMING A ROOM', [
    ['1. build the creep', 'A CLAIM part costs 600 energy and a MOVE costs 50. One creep, 650 total.'],
    ['2. walk it there', 'The target room must exist and its controller must be unowned.'],
    ['3. claim it', 'Stand next to the controller and call claimController(controller).'],
    ['the limit', 'You may own one room per Global Control Level. Your GCL is shown under COLONY STATUS.'],
    ['reserve instead', 'reserveController marks a neutral room without owning it. Cheaper, and it keeps others out.'],
    ['claiming costs', 'Claiming uses up that creep. It cannot claim a second room.'],
    ['worth claiming?', 'Pick a mineral you lack. Oxygen only reacts with hydrogen, so a second oxygen room is wasted.']
  ]));
  root.append(guideList('READING THE MAP', [
    ['green creep', 'Yours. Click it for its role, body, cargo, and lifetime.'],
    ['red creep', 'Someone else. Click it to see only who owns it.'],
    ['yellow road', 'Half walking fatigue.'],
    ['blue drop', 'Dropped energy. Pick it up before it decays.'],
    ['grey pile', 'A ruin of a destroyed building. It may hold energy.'],
    ['purple core', 'An invader stronghold. It spawns hostile creeps.'],
    ['brackets', 'The corners around a tile mark what you have selected.']
  ]));
  return root;
}

function guideList(title: string, rows: [string, string][]) {
  const block = document.createElement('div');
  block.append(heading(title));
  const list = document.createElement('dl');
  list.className = 'guide-list';
  rows.forEach(([name, detail]) => {
    const term = document.createElement('dt');
    term.textContent = name;
    const description = document.createElement('dd');
    description.textContent = detail;
    list.append(term, description);
  });
  block.append(list);
  return block;
}

function heading(text: string) {
  const h = document.createElement('h2');
  h.textContent = text;
  return h;
}

function field(labelText: string, name: string, type = 'text') {
  const label = document.createElement('label');
  label.textContent = labelText;
  const input = document.createElement('input');
  input.name = name;
  input.type = type;
  input.autocomplete = type === 'password' ? 'current-password' : 'username';
  label.append(input);
  return label;
}

function note(text: string) {
  const p = document.createElement('p');
  p.className = text.toLowerCase().includes('fail') || text.toLowerCase().includes('reject') || text.toLowerCase().includes('taken') || text.toLowerCase().includes('could not') ? 'error' : 'note';
  p.textContent = text;
  return p;
}

function valueOf(form: HTMLFormElement, name: string) {
  const input = form.elements.namedItem(name);
  return input instanceof HTMLInputElement ? input.value : '';
}

function formatNumber(value: number) {
  return Math.round(value).toLocaleString('en-US');
}

let socket: WebSocket | null = null;
const SESSION_KEY = 'screeps.session';

function storedSession() {
  try {
    const value = localStorage.getItem(SESSION_KEY);
    return value && value.length >= 16 ? value : '';
  } catch (error) {
    return '';
  }
}

function saveSession(id: string) {
  try {
    if (id) localStorage.setItem(SESSION_KEY, id);
    else localStorage.removeItem(SESSION_KEY);
  } catch (error) {
    // Private browsing can refuse storage. The page still works, it just forgets on refresh.
  }
}

function connect() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(protocol + '//' + location.host + '/ws');
  socket.addEventListener('open', () => {
    const saved = storedSession();
    if (saved) send({ type: 'resume', session: saved });
  });
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    apply(message);
    paintChrome();
  });
  socket.addEventListener('close', () => {
    state.logs.push({ tick: state.tick, text: 'Connection closed. Retrying.' });
    setTimeout(connect, 2000);
  });
}

function send(message: unknown) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function apply(message: {
  type?: string;
  room?: string;
  watched?: string;
  rooms?: { owned: string[]; found: string[]; watched: string; meta?: Record<string, { owner: string; level: number; mineral: string }> };
  owned?: string[];
  found?: string[];
  meta?: Record<string, { owner: string; level: number; mineral: string }>;
  scout?: string;
  source?: string;
  terrain?: string | null;
  tick?: number | null;
  objects?: Record<string, GameObject | null>;
  users?: Record<string, { username?: string }>;
  logs?: LogLine[];
  status?: Status;
  colonyUser?: string;
  text?: string;
  ok?: boolean;
  error?: string;
  username?: string;
  userId?: string;
  session?: string;
  step?: string;
  energy?: number;
  capacity?: number;
  cpu?: number | null;
  gcl?: number | null;
  code?: string;
}) {
  if (message.type === 'snapshot') {
    state.room = message.room || state.room;
    state.terrain = message.terrain || null;
    state.tick = message.tick ?? state.tick;
    state.objects = message.objects as Record<string, GameObject> || {};
    state.users = message.users || {};
    state.logs = message.logs || [];
    if (message.status) state.status = message.status;
    if (message.colonyUser) state.colonyUser = message.colonyUser;
    state.watched = signedIn() ? (message.watched || message.room || state.watched) : (message.room || '');
    if (!signedIn()) state.rooms = { owned: [], found: [], watched: '' };
    if (typeof message.code === 'string') {
      if (message.code !== state.code) {
        state.code = message.code;
        state.codeVersion += 1;
      }
    } else if (!signedIn() && state.code) {
      state.code = '';
      state.codeVersion += 1;
    }
    // Keep the selected object across a room switch so watching a scout's room does not lose
    // the selection. The panel falls back to the last snapshot when it leaves the room.
    state.selectedTile = null;
    state.lastSeen = {};
    view.fit();
  }
  if (message.type === 'patch') {
    if (message.tick != null) state.tick = message.tick;
    if (message.users) Object.assign(state.users, message.users);
    Object.entries(message.objects || {}).forEach(([id, value]) => {
      if (value == null) {
        // Remember what was there. A scout crossing rooms leaves this room's subscription
        // every other tick, and the panel should keep showing it instead of blanking out.
        const previous = state.objects[id];
        if (previous) state.lastSeen[id] = { object: previous, tick: state.tick, room: state.watched || state.room };
        delete state.objects[id];
      } else {
        const next = Object.assign({}, state.objects[id], value, { _id: id });
        state.objects[id] = next;
        state.lastSeen[id] = { object: next, tick: state.tick, room: state.watched || state.room };
      }
    });
    if (message.status) state.status = message.status;
  }
  if (message.type === 'status' && message.status == null) {
    state.status = {
      energy: Number(message.energy ?? state.status.energy),
      capacity: Number(message.capacity ?? state.status.capacity),
      cpu: message.cpu ?? state.status.cpu,
      gcl: message.gcl ?? state.status.gcl
    };
    if (message.tick != null) state.tick = message.tick;
  }
  if (message.type === 'rooms' && signedIn()) {
    const owned = message.owned || (message.rooms && message.rooms.owned) || [];
    const found = message.found || (message.rooms && message.rooms.found) || [];
    const watched = message.watched || (message.rooms && message.rooms.watched) || '';
    const meta = message.meta || (message.rooms && message.rooms.meta) || {};
    state.rooms = { owned, found, watched, meta };
    if (watched) state.watched = watched;
  }
  if (message.type === 'scout') {
    state.scout = typeof message.source === 'string' ? message.source : state.scout;
  }
  if (message.type === 'watch') {
    if (message.ok) state.message = '';
    else state.message = message.error || 'Could not open that room.';
  }
  if (message.type === 'log' && message.text) {
    state.logs.push({ tick: message.tick ?? null, text: message.text });
    if (state.logs.length > 40) state.logs.shift();
  }
  if (message.type === 'auth') {
    if (message.ok && message.username) {
      state.viewer = message.username;
      state.viewerId = message.userId || '';
      if (message.session) saveSession(message.session);
      state.message = '';
      state.panel = 'colony';
    } else {
      state.message = message.error || 'Login failed.';
    }
  }
  if (message.type === 'resume') {
    if (!message.ok) {
      saveSession('');
      state.logs.push({ tick: state.tick, text: 'Saved login expired. Log in again.' });
    }
  }
  if (message.type === 'logout') {
    state.viewer = 'VISITOR';
    state.viewerId = '';
    saveSession('');
    state.watched = '';
    state.rooms = { owned: [], found: [], watched: '' };
    state.code = '';
    state.codeVersion += 1;
    state.panel = 'colony';
    state.message = '';
    state.selectedId = null;
    state.selectedTile = null;
    state.restarting = false;
    announcedDead = false;
  }
  if (message.type === 'code') {
    state.message = message.ok ? 'Saved.' : (message.error || 'Could not save.');
  }
  if (message.type === 'restart') {
    state.restarting = false;
    state.message = message.ok ? '' : (message.error || 'Could not start over.');
    if (message.ok) state.panel = 'colony';
  }
  if (message.type === 'register') {
    if (message.step === 'code' && message.ok) {
      state.createStep = 'password';
      state.message = 'Signup word accepted. Choose your password.';
    } else if (message.step === 'password' && message.ok) {
      state.createStep = 'code';
      state.panel = 'login';
      state.message = 'Account created. Log in with your username and password.';
    } else {
      state.message = message.error || 'Signup was rejected.';
    }
  }
}

connect();
paintChrome();
requestAnimationFrame(function frame() {
  view.draw({ terrain: state.terrain, objects: state.objects, selectedId: state.selectedId, hostile: isHostile });
  requestAnimationFrame(frame);
});
window.addEventListener('resize', () => view.fit());
