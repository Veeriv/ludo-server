const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 8080;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Ludo Royal Relay Live\n");
});

const wss = new WebSocket.Server({ server });

// Friends rooms: Map<roomCode, Set<WebSocket>>
const rooms = new Map();
// Online matchmaking queue: Array<{ ws, id, targetCount }>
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

function tryMatchOnlinePlayers(targetSize) {
  onlineQueue = onlineQueue.filter((p) => p.ws.readyState === WebSocket.OPEN);
  const group = onlineQueue.filter((p) => p.targetCount === targetSize);
  while (group.length >= targetSize) {
    const matched = group.splice(0, targetSize);
    onlineQueue = onlineQueue.filter((p) => !matched.includes(p));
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

    // Separate Online Matchmaking flow (does not touch Friends rooms)
    if (type === "online_queue") {
      const pid = Number(msg.sender_id || 0);
      const targetSize = [2, 4].includes(Number(msg.player_count)) ? Number(msg.player_count) : 2;
      if (!pid) return;
      onlineQueue = onlineQueue.filter((p) => p.id !== pid && p.ws.readyState === WebSocket.OPEN);
      onlineQueue.push({ ws, id: pid, targetCount: targetSize });
      tryMatchOnlinePlayers(targetSize);
      return;
    }

    // Friends Room & In-Game Sync flow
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
