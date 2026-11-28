const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;

const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end("ludo server ok");
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });

const rooms = new Map();

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(room, obj) {
  for (const p of room.peers.values()) send(p, obj);
}

function sendLobby(room) {
  broadcast(room, { t: "lobby", players: [...room.peers.keys()] });
}

function newCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(c)) return c;
  }
  return null;
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  room.peers.delete(ws.pid);
  if (ws.pid === 1) {
    for (const p of room.peers.values()) {
      send(p, { t: "gone", id: 1 });
      p.room = null;
      p.close();
    }
    room.peers.clear();
    rooms.delete(room.code);
    return;
  }
  broadcast(room, { t: "gone", id: ws.pid });
  if (!room.started) sendLobby(room);
  if (room.peers.size === 0) rooms.delete(room.code);
}

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.room = null;
  ws.pid = 0;
  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", (raw) => {
    let d;
    try { d = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!d || typeof d !== "object") return;

    if (d.t === "create" && !ws.room) {
      const code = newCode();
      if (!code) { send(ws, { t: "error", msg: "Server busy, try again" }); return; }
      const room = { code, peers: new Map(), started: false, nextId: 1 };
      rooms.set(code, room);
      ws.room = room;
      ws.pid = 1;
      room.peers.set(1, ws);
      send(ws, { t: "created", id: 1, code });
      sendLobby(room);
    } else if (d.t === "join" && !ws.room) {
      const code = String(d.code || "").trim();
      const room = rooms.get(code);
      if (!room) { send(ws, { t: "error", msg: "Room not found" }); return; }
      if (room.started) { send(ws, { t: "error", msg: "Game already started" }); return; }
      if (room.peers.size >= 4) { send(ws, { t: "error", msg: "Room is full" }); return; }
      room.nextId += 1;
      ws.room = room;
      ws.pid = room.nextId;
      room.peers.set(ws.pid, ws);
      send(ws, { t: "joined", id: ws.pid, code });
      sendLobby(room);
    } else if (d.t === "m" && ws.room) {
      const room = ws.room;
      if (d.k === "begin") {
        if (ws.pid !== 1 || room.started) return;
        room.started = true;
      }
      broadcast(room, d);
    }
  });

  ws.on("close", () => leave(ws));
  ws.on("error", () => {});
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log("Ludo server on " + PORT));
