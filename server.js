const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const rooms = new Map();

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Ludo server is running');
});
const wss = new WebSocketServer({ server });

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(room, obj) {
  for (const c of room.clients.values()) send(c, obj);
}
function sendLobby(room) {
  broadcast(room, { t: 'lobby', players: [...room.clients.keys()] });
}
function newCode() {
  let code;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

wss.on('connection', (ws) => {
  ws.room = null;
  ws.pid = 0;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', (raw) => {
    let d;
    try { d = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!d || typeof d !== 'object') return;

    if (d.t === 'create' && !ws.room) {
      const code = newCode();
      const room = { code, clients: new Map(), next: 2, started: false };
      room.clients.set(1, ws);
      rooms.set(code, room);
      ws.room = room;
      ws.pid = 1;
      send(ws, { t: 'created', code, id: 1 });
      sendLobby(room);
    } else if (d.t === 'join' && !ws.room) {
      const room = rooms.get(String(d.code || '').trim());
      if (!room) return send(ws, { t: 'error', msg: 'Room not found' });
      if (room.started) return send(ws, { t: 'error', msg: 'Game already started' });
      if (room.clients.size >= 4) return send(ws, { t: 'error', msg: 'Room is full' });
      const id = room.next++;
      room.clients.set(id, ws);
      ws.room = room;
      ws.pid = id;
      send(ws, { t: 'joined', code: room.code, id });
      sendLobby(room);
    } else if (d.t === 'm' && ws.room) {
      const k = d.k;
      if (!['begin', 'roll', 'move', 'timeout', 'pick', 'chat'].includes(k)) return;
      if ((k === 'begin' || k === 'timeout') && ws.pid !== 1) return;
      if (k === 'begin') ws.room.started = true;
      const out = { t: 'm', k, from: ws.pid };
      for (const key of ['v', 'i', 'players', 'seats', 'skins', 'names', 'skin', 'id', 'c', 's', 'n', 'seat']) {
        if (d[key] !== undefined) out[key] = d[key];
      }
      broadcast(ws.room, out);
    }
  });

  ws.on('close', () => {
    const room = ws.room;
    if (!room) return;
    room.clients.delete(ws.pid);
    if (ws.pid === 1) {
      broadcast(room, { t: 'gone', id: 1 });
      rooms.delete(room.code);
      for (const c of room.clients.values()) {
        c.room = null;
        c.close();
      }
      room.clients.clear();
    } else {
      broadcast(room, { t: 'gone', id: ws.pid });
      if (!room.started) sendLobby(room);
      if (room.clients.size === 0) rooms.delete(room.code);
    }
  });

  ws.on('error', () => {});
});

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.alive) return ws.terminate();
    ws.alive = false;
    ws.ping();
  });
}, 25000);

server.listen(PORT, () => console.log('Ludo server on port ' + PORT));
