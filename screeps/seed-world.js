const fs = require('fs');
const net = require('net');
const crypto = require('crypto');

const marker = '/data/world-seeded';
const room = process.env.ROOM || 'W5N5';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function systemUserCommand() {
  const salt = crypto.randomBytes(32).toString('hex');
  const doc = {
    username: 'Screeps',
    usernameLower: 'screeps',
    email: 'screeps@players.screeps.local',
    cpu: 0,
    cpuAvailable: 0,
    registeredDate: new Date().toISOString(),
    blocked: true,
    money: 0,
    gcl: 0,
    salt,
    password: crypto.createHash('sha256').update('system' + salt).digest('hex'),
    rooms: []
  };
  return (
    "storage.db.users.findOne({usernameLower:'screeps'}).then(u=>u?null:storage.db.users.insert(" +
    JSON.stringify(doc) +
    '))'
  );
}

function seedOnce() {
  return new Promise((resolve, reject) => {
    const socket = net.connect(21026, '127.0.0.1');
    let buf = '';
    let step = 0;
    const commands = [
      // Death and respawn convert a player's structures to ruins owned by this account.
      // Without it respawnUser fails with "no system user" and a dead colony is never reset.
      systemUserCommand(),
      "map.generateRoom('" + room + "', {sources: 2, controller: true})",
      'map.updateTerrainData()'
    ];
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
        fs.writeFileSync(marker, room + '\n');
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

async function main() {
  if (fs.existsSync(marker)) return;
  for (;;) {
    try {
      await seedOnce();
      console.log('seeded room ' + room);
      return;
    } catch (error) {
      console.error('waiting to seed ' + room + ':', error.message);
      await sleep(3000);
    }
  }
}

main();
