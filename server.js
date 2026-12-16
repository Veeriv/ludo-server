const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const SERVICE_ID = process.env.RENDER_SERVICE_ID || "srv-dc5dvcec6qcc738nrbqg";
const WS_OPEN = 1;
const FRIENDS_ENTRY_COINS = 500;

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

// --- Online Mode State (Untouched) ---
const waitingQueues = new Map();
const rooms = new Map();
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
  if (!ws || ws.readyState !== WS_OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (_) {}
}

function broadcastRoom(room, payload, excludeClientId = null) {
  if (!room || !Array.isArray(room.clients)) return;
  for (const member of room.clients) {
    if (!member || (excludeClientId && member.id === excludeClientId)) continue;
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
  if (oldColor && room.seats && room.seats[oldColor]) {
    delete room.seats[oldColor];
  }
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

// --- Friends Mode State (Isolated) ---
const friendsRooms = new Map();

function generateFriendsCode() {
  return crypto.randomBytes(3).toString("hex").toUpperCase();
}

function generateFriendsPassword() {
  const num = crypto.randomInt(100000, 999999);
  return String(num);
}

function buildFriendsSeatSnapshot(fRoom) {
  const seats = {};
  fRoom.clients.forEach((m, idx) => {
    const col = fRoom.colors[idx];
    seats[col] = {
      clientId: m.id,
      playerName: m.playerName,
      avatarId: m.friendsAvatarId || "preset_0",
      coins: Number(m.friendsCoins || 0),
      diamonds: Number(m.friendsDiamonds || 0),
      swapTokens: Number(m.friendsSwapTokens || 2),
      color: col
    };
  });
  return seats;
}

function leaveFriendsRoom(client) {
  if (!client.friendsRoomId) return;
  const fRoom = friendsRooms.get(client.friendsRoomId);
  const oldCode = client.friendsRoomId;
  const oldColor = client.friendsSeatColor;
  client.friendsRoomId = null;
  client.friendsSeatColor = null;

  if (!fRoom) return;
  fRoom.clients = fRoom.clients.filter((c) => c.id !== client.id);

  if (fRoom.clients.length === 0) {
    friendsRooms.delete(oldCode);
    return;
  }

  fRoom.colors =
    fRoom.playerCount === 2
      ? SEAT_COLORS_2P.slice(0, 2)
      : SEAT_COLORS_4P.slice(0, fRoom.playerCount);

  const seats = buildFriendsSeatSnapshot(fRoom);
  fRoom.clients.forEach((m, idx) => {
    m.friendsSeatColor = fRoom.colors[idx];
  });

  broadcastRoom(fRoom, {
    type: "friends_player_left",
    roomCode: oldCode,
    color: oldColor,
    playerName: client.playerName,
    seats
  });
}

wss.on("connection", (ws) => {
  const clientId = "c_" + crypto.randomBytes(4).toString("hex");
  const client = {
    id: clientId,
    ws,
    playerName: "Player",
    avatarId: "",
    playerCount: 2,
    entryCoins: 100,
    queueKey: null,
    roomId: null,
    seatColor: null,
    friendsRoomId: null,
    friendsSeatColor: null,
    friendsAvatarId: "preset_0",
    friendsCoins: 0,
    friendsDiamonds: 0,
    friendsSwapTokens: 2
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

    // --- Friends Mode Messages ---
    if (msg.type === "create_friends_room") {
      leaveFriendsRoom(client);
      const pCount = Number(msg.playerCount) === 4 ? 4 : 2;
      client.playerName = String(msg.playerName || "Player").slice(0, 24);
      client.friendsAvatarId = String(msg.avatarId || "preset_0").slice(0, 64);
      client.friendsCoins = Math.max(0, Number(msg.coins) || 0);
      client.friendsDiamonds = Math.max(0, Number(msg.diamonds) || 0);
      client.friendsSwapTokens = Math.max(0, Number(msg.swapTokens) || 2);

      let code = generateFriendsCode();
      while (friendsRooms.has(code)) {
        code = generateFriendsCode();
      }
      const password = generateFriendsPassword();
      const colors =
        pCount === 2 ? SEAT_COLORS_2P.slice(0, 2) : SEAT_COLORS_4P.slice(0, pCount);

      client.friendsRoomId = code;
      client.friendsSeatColor = colors[0];

      const fRoom = {
        code,
        password,
        playerCount: pCount,
        entryCoins: FRIENDS_ENTRY_COINS,
        colors,
        clients: [client]
      };
      friendsRooms.set(code, fRoom);

      sendJson(ws, {
        type: "friends_room_created",
        roomCode: code,
        password,
        playerCount: pCount,
        entryCoins: FRIENDS_ENTRY_COINS,
        yourColor: colors[0],
        joinedCount: 1,
        neededCount: pCount,
        seats: buildFriendsSeatSnapshot(fRoom)
      });
      return;
    }

    if (msg.type === "join_friends_room") {
      const code = String(msg.roomCode || "").trim().toUpperCase();
      const password = String(msg.password || "").trim();
      const fRoom = friendsRooms.get(code);

      if (!fRoom) {
        sendJson(ws, { type: "friends_join_error", message: "Friends room not found." });
        return;
      }
      if (fRoom.password !== password) {
        sendJson(ws, { type: "friends_join_error", message: "Invalid room password." });
        return;
      }
      if (fRoom.clients.length >= fRoom.playerCount) {
        sendJson(ws, { type: "friends_join_error", message: "Friends room is already full." });
        return;
      }

      leaveFriendsRoom(client);
      client.playerName = String(msg.playerName || "Player").slice(0, 24);
      client.friendsAvatarId = String(msg.avatarId || "preset_0").slice(0, 64);
      client.friendsCoins = Math.max(0, Number(msg.coins) || 0);
      client.friendsDiamonds = Math.max(0, Number(msg.diamonds) || 0);
      client.friendsSwapTokens = Math.max(0, Number(msg.swapTokens) || 2);
      client.friendsRoomId = code;

      fRoom.clients.push(client);
      fRoom.colors =
        fRoom.playerCount === 2
          ? SEAT_COLORS_2P.slice(0, 2)
          : SEAT_COLORS_4P.slice(0, fRoom.playerCount);

      const seats = buildFriendsSeatSnapshot(fRoom);
      fRoom.clients.forEach((m, idx) => {
        m.friendsSeatColor = fRoom.colors[idx];
      });

      if (fRoom.clients.length >= fRoom.playerCount) {
        fRoom.clients.forEach((m) => {
          sendJson(m.ws, {
            type: "friends_match_start",
            roomCode: fRoom.code,
            playerCount: fRoom.playerCount,
            entryCoins: FRIENDS_ENTRY_COINS,
            yourColor: m.friendsSeatColor,
            colors: fRoom.colors,
            seats
          });
        });
      } else {
        fRoom.clients.forEach((m) => {
          sendJson(m.ws, {
            type: "friends_room_status",
            roomCode: fRoom.code,
            password: fRoom.password,
            playerCount: fRoom.playerCount,
            entryCoins: FRIENDS_ENTRY_COINS,
            yourColor: m.friendsSeatColor,
            joinedCount: fRoom.clients.length,
            neededCount: fRoom.playerCount,
            seats
          });
        });
      }
      return;
    }

    if (msg.type === "leave_friends_room") {
      leaveFriendsRoom(client);
      sendJson(ws, { type: "friends_left_ok" });
      return;
    }

    const fRoom = client.friendsRoomId ? friendsRooms.get(client.friendsRoomId) : null;
    if (
      fRoom &&
      (msg.type === "friends_chat_message" ||
        msg.type === "friends_quick_chat" ||
        msg.type === "friends_quick_emoji" ||
        msg.type === "friends_dice_rolled" ||
        msg.type === "friends_token_moved" ||
        msg.type === "friends_token_swapped" ||
        msg.type === "friends_turn_passed" ||
        msg.type === "friends_match_over")
    ) {
      broadcastRoom(fRoom, {
        ...msg,
        fromColor: client.friendsSeatColor,
        fromName: client.playerName
      });
      return;
    }

    // --- Online Mode Messages (Untouched) ---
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
    leaveFriendsRoom(client);
    clients.delete(clientId);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Online Ludo server listening on port ${PORT} (${SERVICE_ID})`);
});
