const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 8080;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Ludo Royal Relay Live\n");
});

const wss = new WebSocket.Server({ server });

const rooms = new Map();
let onlineQueue = [];

function broadcastToRoom(roomCode, rawText, senderWs) {
  const members = rooms.get(roomCode);
  if (!members) return;
  for (const client of members) {
    if (client !== senderWs && client.readyState === WebSocket.OPEN) {
      client.send(rawText);
    }
  }
}

function tryMatchOnlinePlayers() {
  onlineQueue = onlineQueue.filter((p) => p.ws.readyState === WebSocket.OPEN);
  while (onlineQueue.length >= 2) {
    const takeCount = Math.min(4, onlineQueue.length);
    const matched = onlineQueue.splice(0, takeCount);
    const autoRoom = "ONLINE-" + Math.floor(100000 + Math.random() * 900000);
    const slotIds = matched.map((p) => p.id);

    const roomSet = new Set();
    matched.forEach((p, idx) => {
      p.ws.joinedRoom = autoRoom;
      roomSet.add(p.ws);
      p.ws.send(
        JSON.stringify({
          type: "online_matched",
          room: autoRoom,
          player_count: matched.length,
          slot_ids: slotIds,
          your_seat: idx,
        })
      );
    });
    rooms.set(autoRoom, roomSet);
  }
}

wss.on("connection", (ws) => {
  ws.joinedRoom = null;

  ws.on("message", (data) => {
    const text = data.toString();
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (_) {
      return;
    }

    const type = String(msg.type || "");

    if (type === "online_queue") {
      const pid = Number(msg.sender_id || 0);
      if (!pid) return;
      onlineQueue = onlineQueue.filter((p) => p.id !== pid && p.ws.readyState === WebSocket.OPEN);
      onlineQueue.push({ ws, id: pid });
      tryMatchOnlinePlayers();
      return;
    }

    const roomCode = String(msg.room || "").trim();
    if (!roomCode) return;

    if (!rooms.has(roomCode)) {
      rooms.set(roomCode, new Set());
    }
    const roomSet = rooms.get(roomCode);
    roomSet.add(ws);
    ws.joinedRoom = roomCode;

    broadcastToRoom(roomCode, text, ws);
  });

  ws.on("close", () => {
    onlineQueue = onlineQueue.filter((p) => p.ws !== ws);
    const roomCode = ws.joinedRoom;
    if (roomCode && rooms.has(roomCode)) {
      const roomSet = rooms.get(roomCode);
      roomSet.delete(ws);
      if (roomSet.size === 0) {
        rooms.delete(roomCode);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`Ludo Royal HTTP+WS Relay running on port ${PORT}`);
});
