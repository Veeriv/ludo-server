const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 10000;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, service: "ludo-royals-relay" }));
});

const wss = new WebSocket.Server({ server });

// roomCode -> Set<WebSocket>
const rooms = new Map();

function normalizeRoom(roomVal) {
  return String(roomVal || "").trim().toUpperCase();
}

function attachToRoom(ws, roomCode) {
  const code = normalizeRoom(roomCode);
  if (!code) return "";

  if (ws.roomCode && ws.roomCode !== code && rooms.has(ws.roomCode)) {
    rooms.get(ws.roomCode).delete(ws);
    if (rooms.get(ws.roomCode).size === 0) {
      rooms.delete(ws.roomCode);
    }
  }

  ws.roomCode = code;
  if (!rooms.has(code)) {
    rooms.set(code, new Set());
  }
  rooms.get(code).add(ws);
  return code;
}

function removeFromRoom(ws) {
  const code = ws.roomCode;
  if (!code) return;
  if (rooms.has(code)) {
    rooms.get(code).delete(ws);
    if (rooms.get(code).size === 0) {
      rooms.delete(code);
    }
  }
  ws.roomCode = "";
}

function broadcastToRoom(senderWs, roomCode, dataObj) {
  const code = normalizeRoom(roomCode);
  if (!code || !rooms.has(code)) return;

  dataObj.room = code;
  const serialized = JSON.stringify(dataObj);

  for (const peer of rooms.get(code)) {
    if (peer !== senderWs && peer.readyState === WebSocket.OPEN) {
      peer.send(serialized);
    }
  }
}

wss.on("connection", (ws) => {
  ws.roomCode = "";
  ws.playerId = 0;
  ws.isAlive = true;

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (rawMessage) => {
    let data;
    try {
      data = JSON.parse(rawMessage.toString());
    } catch (_) {
      return;
    }

    if (!data || typeof data !== "object") return;

    if (data.sender_id !== undefined) {
      ws.playerId = Number(data.sender_id) || ws.playerId;
    }
    if (data.id !== undefined) {
      ws.playerId = Number(data.id) || ws.playerId;
    }

    const msgType = String(data.type || "");
    const roomCode = attachToRoom(ws, data.room || ws.roomCode);

    if (!roomCode) return;

    if (msgType === "ping" || msgType === "fr_ping") {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "pong", room: roomCode }));
      }
      return;
    }

    broadcastToRoom(ws, roomCode, data);
  });

  ws.on("close", () => {
    removeFromRoom(ws);
  });

  ws.on("error", () => {
    removeFromRoom(ws);
  });
});

// Keep Render WebSocket connections healthy
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      removeFromRoom(ws);
      return ws.terminate();
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {
      removeFromRoom(ws);
    }
  });
}, 25000);

wss.on("close", () => {
  clearInterval(heartbeatInterval);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Ludo Royals WebSocket Relay listening on port ${PORT}`);
});
