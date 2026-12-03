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
// Online queue: Array<{ ws, id, targetCount }>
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

function syncQueueCounts(targetSize) {
  onlineQueue = onlineQueue.filter((p) => p.ws.readyState === WebSocket.OPEN);
  const waiting = onlineQueue.filter((p) => p.targetCount === targetSize);
  const foundCount = Math.min(targetSize, waiting.length);
  for (const entry of waiting) {
    if (entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(
        JSON.stringify({
          type: "online_queue_status",
          player_count: targetSize,
          found: foundCount,
        })
      );
    }
  }
}

function tryMatchOnlinePlayers(targetSize) {
  onlineQueue = onlineQueue.filter((p) => p.ws.readyState === WebSocket.OPEN);
  const waiting = onlineQueue.filter((p) => p.targetCount === targetSize);

  if (waiting.length < targetSize) {
    syncQueueCounts(targetSize);
    return;
  }

  const matched = waiting.slice(0, targetSize);
  const matchedSet = new Set(matched.map((m) => m.ws));
  onlineQueue = onlineQueue.filter((p) => !matchedSet.has(p.ws));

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
        player_count: targetSize,
        slot_ids: slotIds,
        your_seat: idx,
      })
    );
  });
  rooms.set(autoRoom, roomSet);

  // Update any remaining waiting players in this format
  syncQueueCounts(targetSize);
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
      const targetSize = [2, 3, 4].includes(Number(msg.player_count)) ? Number(msg.player_count) : 2;
      if (!pid) return;
      onlineQueue = onlineQueue.filter((p) => p.id !== pid && p.ws.readyState === WebSocket.OPEN);
      onlineQueue.push({ ws, id: pid, targetCount: targetSize });
      tryMatchOnlinePlayers(targetSize);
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
    const removedFormats = new Set();
    onlineQueue = onlineQueue.filter((p) => {
      if (p.ws === ws) {
        removedFormats.add(p.targetCount);
        return false;
      }
      return true;
    });
    for (const fmt of removedFormats) {
      syncQueueCounts(fmt);
    }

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
