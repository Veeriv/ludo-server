const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "ok", message: "Ludo WebSocket server running" }));
});

const wss = new WebSocketServer({ server });

const queues = new Map();
const rooms = new Map();

let nextClientId = 1;
let nextRoomId = 1;

function safeSend(ws, obj) {
  if (ws && ws.readyState === 1) {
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

function serializeQueuePlayers(q) {
  return q.map((p) => ({
    playerName: p.playerName,
    avatarMode: p.avatarMode,
    countryCode: p.countryCode,
    coins: p.coins,
    diamonds: p.diamonds,
  }));
}

function emitQueueStatus(q, neededCount) {
  const waitingPlayers = serializeQueuePlayers(q);
  for (const p of q) {
    safeSend(p.ws, {
      type: "queue_status",
      waitingCount: q.length,
      neededCount,
      waitingPlayers,
    });
  }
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

  const [pcStr] = client.queueKey.split("_");
  const neededCount = parseInt(pcStr, 10) || 2;
  emitQueueStatus(q, neededCount);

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

    const activeIdx = room.colors.indexOf(leftColor);
    if (activeIdx !== -1) {
      room.colors.splice(activeIdx, 1);
      if (room.colors.length > 0) {
        room.turnIdx = room.turnIdx % room.colors.length;
      } else {
        room.turnIdx = 0;
      }
    }

    broadcastToRoom(room, {
      type: "player_left",
      color: leftColor,
      nextColor: room.colors[room.turnIdx] || "",
      turnIdx: room.turnIdx,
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
      avatarMode: p.avatarMode || "preset_0",
      countryCode: p.countryCode || "IN",
      coins: Number.isFinite(p.coins) ? p.coins : 0,
      diamonds: Number.isFinite(p.diamonds) ? p.diamonds : 0,
    };
    roomPlayers.push(p);
  }

  const room = {
    id: roomId,
    playerCount,
    entryCoins,
    colors: [...colors],
    turnIdx: 0,
    seats,
    players: roomPlayers,
  };
  rooms.set(roomId, room);

  for (const p of roomPlayers) {
    safeSend(p.ws, {
      type: "match_found",
      yourColor: p.color,
      colors: [...colors],
      seats,
    });
  }
}

wss.on("connection", (ws) => {
  const client = {
    id: nextClientId++,
    ws,
    playerName: "Player",
    avatarMode: "preset_0",
    countryCode: "IN",
    coins: 0,
    diamonds: 0,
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

    if (type === "find_match") {
      removeFromQueues(client);
      removeFromRoom(client);

      const playerCount = Number(msg.playerCount) === 4 ? 4 : 2;
      const entryCoins = Math.max(100, Number(msg.entryCoins) || 100);
      client.playerName = String(msg.playerName || "Player").trim() || "Player";
      client.avatarMode = String(msg.avatarMode || "preset_0").trim() || "preset_0";
      client.countryCode = String(msg.countryCode || "IN").trim().toUpperCase() || "IN";
      client.coins = Math.max(0, Number(msg.coins) || 0);
      client.diamonds = Math.max(0, Number(msg.diamonds) || 0);

      const queueKey = getQueueKey(playerCount, entryCoins);
      client.queueKey = queueKey;

      if (!queues.has(queueKey)) {
        queues.set(queueKey, []);
      }
      const q = queues.get(queueKey);
      q.push(client);

      tryStartMatch(queueKey, playerCount, entryCoins);
      if (queues.has(queueKey)) {
        emitQueueStatus(queues.get(queueKey), playerCount);
      }
      return;
    }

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

    if (!client.roomId) return;
    const room = rooms.get(client.roomId);
    if (!room || room.colors.length === 0) return;

    const currentTurnColor = room.colors[room.turnIdx % room.colors.length];

    if (type === "dice_rolled" || type === "token_moved") {
      if (client.color !== currentTurnColor) return;
      broadcastToRoom(room, { ...msg, color: client.color }, client.id);
      return;
    }

    if (type === "turn_passed") {
      if (client.color !== currentTurnColor) return;
      room.turnIdx = (room.turnIdx + 1) % room.colors.length;
      const nextColor = room.colors[room.turnIdx];
      broadcastToRoom(
        room,
        {
          type: "turn_passed",
          nextColor,
          turnIdx: room.turnIdx,
        },
        client.id
      );
      return;
    }

    if (type === "token_swapped") {
      broadcastToRoom(room, msg, client.id);
      return;
    }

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

    if (type === "quick_chat" || type === "quick_emoji") {
      broadcastToRoom(
        room,
        {
          type,
          text: String(msg.text || ""),
          emoji: String(msg.emoji || ""),
          targetColor: client.color,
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
