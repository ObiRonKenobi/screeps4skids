const net = require('net');

function runCli(host, commands) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(21026, host);
    let buf = '';
    let step = 0;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('cli timeout'));
    }, 180000);
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (!buf.includes('< ')) return;
      if (step >= commands.length) {
        clearTimeout(timer);
        socket.end();
        resolve();
        return;
      }
      const command = commands[step];
      step += 1;
      buf = '';
      socket.write(command + '\r\n');
    });
  });
}

function generateRoom(host, room) {
  if (!/^W\d+N\d+$/.test(room)) throw new Error('bad room');
  return runCli(host, [
    "map.generateRoom('" + room + "', {sources: 2, controller: true})",
    'map.updateTerrainData()'
  ]);
}

function generateWorld(host, size, options) {
  const span = Math.max(1, Math.min(25, Math.ceil(Number(size) || 7)));
  const skip = new Set((options && options.skip) || []);
  const names = [];
  for (let y = 0; y < span; y += 1) {
    for (let x = 0; x < span; x += 1) {
      const name = 'W' + x + 'N' + y;
      if (!skip.has(name)) names.push(name);
    }
  }
  return names;
}

async function generateMissingRooms(host, size, options) {
  const skip = new Set((options && options.skip) || []);
  const exists = (options && options.exists) || (async () => false);
  const waitFor = (options && options.waitFor) || null;
  const log = (options && options.log) || (() => {});
  const names = generateWorld(host, size, { skip });
  let created = 0;
  let failed = 0;
  for (const name of names) {
    if (await exists(name)) continue;
    try {
      await generateRoom(host, name);
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (!waitFor || (await waitFor(name))) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (waitFor && !(await waitFor(name))) throw new Error('room did not appear');
      created += 1;
      log('generated room ' + name);
    } catch (error) {
      failed += 1;
      log('could not generate ' + name + ': ' + error.message);
    }
  }
  return { created, failed, total: names.length };
}

function clearRespawnCooldown(host, userId) {
  if (!/^[a-f0-9]{8,}$/i.test(userId)) throw new Error('bad user');
  const command = "storage.db['users'].update({_id:'" + userId + "'},{$set:{lastRespawnDate:0}})";
  return new Promise((resolve, reject) => {
    const socket = net.connect(21026, host);
    let buf = '';
    let sent = false;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(), 2500);
    socket.on('error', (error) => finish(error));
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (sent || !buf.includes('< ')) return;
      sent = true;
      socket.write(command + '\r\n');
    });
  });
}

module.exports = { generateRoom, generateWorld, generateMissingRooms, clearRespawnCooldown };
