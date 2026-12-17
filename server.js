const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;

// HTTP server so Render health checks pass with 200 OK
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "ok", message: "Ludo WebSocket server running" }));
});

const wss = new WebSocketServer({ server });

// Queues grouped by `${playerCount}_${entryCoins}`
const queues = new Map();
// Active rooms by roomId
const rooms = new Map();

let nextClientId = 1;
let nextRoomId = 1;

function safeSend(ws, obj) {
  if (ws && ws.readyState === 1) { // WebSocket.OPEN
    ws.send(JSON.stringify(obj));
  }
}

function broadcastToRoom(room, obj, excludeClientId = null) {
  for (const player of room.players) {
    if (excludeClientId !== null && player.id === excludeClientId) continue;
    safeSend(player.ws, obj);
  }
}

function getQueueKey(playerCount, entryCoins) {
  return `${playerCount}_${entryCoins}`;
}

function removeFromQueues(client) {
  if (!client.queueKey) return false;
  const q = queues.get(client.queueKey);
  if (!q) {
    client.queueKey = null;
    return false;
  }

  const idx = q.findIndex((p) => p.id === client.id);
  if (idx !== -1) {
    q.splice(idx, 1);
  }

  // Notify remaining players in queue of updated waiting count
  const [pcStr] = client.queueKey.split("_");
  const neededCount = parseInt(pcStr, 10) || 2;
  for (const p of q) {
    safeSend(p.ws, {
      type: "queue_status",
      waitingCount: q.length,
      neededCount,
    });
  }

  if (q.length === 0) {
    queues.delete(client.queueKey);
  }
  client.queueKey = null;
  return idx !== -1;
}

function removeFromRoom(client) {
  if (!client.roomId) return;
  const room = rooms.get(client.roomId);
  if (!room) {
    client.roomId = null;
    client.color = null;
    return;
  }

  const idx = room.players.findIndex((p) => p.id === client.id);
  if (idx !== -1) {
    const leftColor = room.players[idx].color;
    room.players.splice(idx, 1);

    // Notify remaining players so online_layout.gd calls _handle_opponent_exit
    broadcastToRoom(room, {
      type: "player_left",
      color: leftColor,
    });
  }

  if (room.players.length === 0) {
    rooms.delete(client.roomId);
  }

  client.roomId = null;
  client.color = null;
}

function tryStartMatch(queueKey, playerCount, entryCoins) {
  const q = queues.get(queueKey);
  if (!q || q.length < playerCount) return;

  const matched = q.splice(0, playerCount);
  if (q.length === 0) {
    queues.delete(queueKey);
  }

  const colors = playerCount === 4
    ? ["blue", "red", "green", "yellow"]
    : ["blue", "green"];

  const roomId = `room_${nextRoomId++}`;
  const seats = {};
  const roomPlayers = [];

  for (let i = 0; i < matched.length; i++) {
    const p = matched[i];
    const col = colors[i];
    p.queueKey = null;
    p.roomId = roomId;
    p.color = col;

    seats[col] = {
      playerName: p.playerName || col.charAt(0).toUpperCase() + col.slice(1),
    };
    roomPlayers.push(p);
  }

  const room = {
    id: roomId,
    playerCount,
    entryCoins,
    colors,
    seats,
    players: roomPlayers,
  };
  rooms.set(roomId, room);

  for (const p of roomPlayers) {
    safeSend(p.ws, {
      type: "match_found",
      yourColor: p.color,
      colors,
      seats,
    });
  }
}

wss.on("connection", (ws) => {
  const client = {
    id: nextClientId++,
    ws,
    playerName: "Player",
    queueKey: null,
    roomId: null,
    color: null,
  };

  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    const type = String(msg.type || "");

    // 1. Matchmaking
    if (type === "find_match") {
      removeFromQueues(client);
      removeFromRoom(client);

      const playerCount = Number(msg.playerCount) === 4 ? 4 : 2;
      const entryCoins = Math.max(100, Number(msg.entryCoins) || 100);
      client.playerName = String(msg.playerName || "Player").trim() || "Player";

      const queueKey = getQueueKey(playerCount, entryCoins);
      client.queueKey = queueKey;

      if (!queues.has(queueKey)) {
        queues.set(queueKey, []);
      }
      const q = queues.get(queueKey);
      q.push(client);

      for (const p of q) {
        safeSend(p.ws, {
          type: "queue_status",
          waitingCount: q.length,
          neededCount: playerCount,
        });
      }

      tryStartMatch(queueKey, playerCount, entryCoins);
      return;
    }

    // 2. Cancel Search / Leave Match
    if (type === "cancel_match") {
      const wasInQueue = removeFromQueues(client);
      if (wasInQueue) {
        safeSend(ws, { type: "match_cancelled" });
      }
      if (client.roomId) {
        removeFromRoom(client);
      }
      return;
    }

    // Require an active room for gameplay & chat events
    if (!client.roomId) return;
    const room = rooms.get(client.roomId);
    if (!room) return;

    // 3. Gameplay Relay (dice_rolled, token_moved, turn_passed, token_swapped)
    if (type === "dice_rolled" || type === "token_moved" || type === "turn_passed" || type === "token_swapped") {
      broadcastToRoom(room, msg, client.id);
      return;
    }

    // 4. Live Chat (all players)
    if (type === "chat_message") {
      const text = String(msg.text || "").trim();
      if (!text) return;
      broadcastToRoom(
        room,
        {
          type: "chat_message",
          fromName: client.playerName,
          fromColor: client.color,
          text,
        },
        client.id
      );
      return;
    }

    // 5. Quick Chat & Quick Emoji (shown on opponent home for 3s)
    if (type === "quick_chat" || type === "quick_emoji") {
      broadcastToRoom(
        room,
        {
          type,
          text: String(msg.text || ""),
          emoji: String(msg.emoji || ""),
          targetColor: client.color, // Sender's color so the receiver sees it on the sender's home
        },
        client.id
      );
      return;
    }
  });

  ws.on("close", () => {
    removeFromQueues(client);
    removeFromRoom(client);
  });

  ws.on("error", () => {
    removeFromQueues(client);
    removeFromRoom(client);
  });
});

// Keep-alive ping every 30s so idle connections don't drop on Render
const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on("close", () => {
  clearInterval(interval);
});

server.listen(PORT, () => {
  console.log(`Ludo WebSocket server listening on port ${PORT}`);
});
