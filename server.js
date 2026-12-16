const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const SERVICE_ID = process.env.RENDER_SERVICE_ID || "srv-dc5dvcec6qcc738nrbqg";

const server = http.createServer((req, res) => {
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: SERVICE_ID, status: "live" }));
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});

const wss = new WebSocketServer({ server });

// Key: `${playerCount}:${entryCoins}` -> Array of waiting client states
const waitingQueues = new Map();
// roomId -> { id, playerCount, entryCoins, colors, seats, clients: [] }
const rooms = new Map();
// clientId -> clientState
const clients = new Map();

const SEAT_COLORS_2P = ["blue", "green"];
const SEAT_COLORS_4P = ["blue", "red", "green", "yellow"];

function queueKey(playerCount, entryCoins) {
  return `${Number(playerCount)}:${Number(entryCoins)}`;
}

function removeFromQueue(client) {
  if (!client.queueKey) return;
  const list = waitingQueues.get(client.queueKey);
  if (!list) return;
  const filtered = list.filter((c) => c.id !== client.id);
  if (filtered.length > 0) {
    waitingQueues.set(client.queueKey, filtered);
  } else {
    waitingQueues.delete(client.queueKey);
  }
  client.queueKey = null;
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room, payload, excludeClientId = null) {
  for (const member of room.clients) {
    if (excludeClientId && member.id === excludeClientId) continue;
    sendJson(member.ws, payload);
  }
}

function tryMatchmake(client) {
  removeFromQueue(client);
  const key = queueKey(client.playerCount, client.entryCoins);
  const queue = waitingQueues.get(key) || [];

  const existingIdx = queue.findIndex((c) => c.id === client.id);
  if (existingIdx >= 0) {
    queue[existingIdx] = client;
  } else {
    queue.push(client);
  }
  client.queueKey = key;
  waitingQueues.set(key, queue);

  console.log(`[QUEUE ${key}] waiting=${queue.length}/${client.playerCount} client=${client.id}`);

  if (queue.length >= client.playerCount) {
    const matched = queue.splice(0, client.playerCount);
    if (queue.length > 0) {
      waitingQueues.set(key, queue);
    } else {
      waitingQueues.delete(key);
    }

    const roomId = "room_" + crypto.randomBytes(4).toString("hex");
    const colors =
      client.playerCount === 2
        ? SEAT_COLORS_2P.slice(0, 2)
        : SEAT_COLORS_4P.slice(0, client.playerCount);

    const seats = {};
    matched.forEach((m, idx) => {
      const col = colors[idx];
      m.roomId = roomId;
      m.seatColor = col;
      m.queueKey = null;
      seats[col] = {
        clientId: m.id,
        playerName: m.playerName,
        avatarId: m.avatarId || "",
        color: col
      };
    });

    const room = {
      id: roomId,
      playerCount: client.playerCount,
      entryCoins: client.entryCoins,
      colors,
      seats,
      clients: matched
    };
    rooms.set(roomId, room);

    matched.forEach((m) => {
      sendJson(m.ws, {
        type: "match_found",
        roomId,
        playerCount: room.playerCount,
        entryCoins: room.entryCoins,
        yourColor: m.seatColor,
        colors: room.colors,
        seats: room.seats
      });
    });
  } else {
    sendJson(client.ws, {
      type: "queue_status",
      playerCount: client.playerCount,
      entryCoins: client.entryCoins,
      waitingCount: queue.length,
      neededCount: client.playerCount
    });
  }
}

function leaveRoom(client) {
  if (!client.roomId) return;
  const room = rooms.get(client.roomId);
  const oldRoomId = client.roomId;
  const oldColor = client.seatColor;
  client.roomId = null;
  client.seatColor = null;

  if (!room) return;
  room.clients = room.clients.filter((c) => c.id !== client.id);
  broadcastRoom(room, {
    type: "player_left",
    roomId: oldRoomId,
    color: oldColor,
    playerName: client.playerName
  });

  if (room.clients.length === 0) {
    rooms.delete(oldRoomId);
  }
}

wss.on("connection", (ws) => {
  const clientId = "c_" + crypto.randomBytes(4).toString("hex");
  const client = {
    id: clientId,
    ws,
    playerName: "Player",
    playerCount: 2,
    entryCoins: 100,
    queueKey: null,
    roomId: null,
    seatColor: null
  };
  clients.set(clientId, client);

  sendJson(ws, { type: "connected", clientId, serviceId: SERVICE_ID });

  ws.on("message", (raw) => {
    let msg = null;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "find_match") {
      client.playerName = String(msg.playerName || "Player").slice(0, 24);
      client.avatarId = String(msg.avatarId || "").slice(0, 64);
      client.playerCount = Number(msg.playerCount) === 4 ? 4 : 2;
      client.entryCoins = Math.max(100, Number(msg.entryCoins) || 100);
      leaveRoom(client);
      tryMatchmake(client);
      return;
    }

    if (msg.type === "cancel_match") {
      removeFromQueue(client);
      leaveRoom(client);
      sendJson(ws, { type: "match_cancelled" });
      return;
    }

    const room = client.roomId ? rooms.get(client.roomId) : null;
    if (!room) return;

    if (msg.type === "chat_message") {
      broadcastRoom(room, {
        type: "chat_message",
        fromColor: client.seatColor,
        fromName: client.playerName,
        text: String(msg.text || "").slice(0, 120)
      });
      return;
    }

    if (msg.type === "quick_chat" || msg.type === "quick_emoji") {
      broadcastRoom(room, {
        type: msg.type,
        fromColor: client.seatColor,
        fromName: client.playerName,
        targetColor: String(msg.targetColor || ""),
        text: String(msg.text || "").slice(0, 120),
        emoji: String(msg.emoji || "").slice(0, 16)
      });
      return;
    }

    if (
      msg.type === "dice_rolled" ||
      msg.type === "token_moved" ||
      msg.type === "token_swapped" ||
      msg.type === "turn_passed" ||
      msg.type === "match_over"
    ) {
      broadcastRoom(room, {
        ...msg,
        fromColor: client.seatColor
      });
    }
  });

  ws.on("close", () => {
    removeFromQueue(client);
    leaveRoom(client);
    clients.delete(clientId);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Online Ludo server listening on port ${PORT} (${SERVICE_ID})`);
});
