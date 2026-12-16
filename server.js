const http = require("http");
const crypto = require("crypto");
const { URL } = require("url");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const SERVICE_ID = process.env.RENDER_SERVICE_ID || "srv-dc5dvcec6qcc738nrbqg";
const WS_OPEN = 1;
const FRIENDS_ENTRY_COINS = 500;
const FRIENDS_MAX_PLAYERS = 4;
const FRIENDS_MIN_START_PLAYERS = 2;

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (parsedUrl.pathname === "/health" || parsedUrl.pathname === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: SERVICE_ID, status: "live" }));
    return;
  }
  if (parsedUrl.pathname === "/join") {
    const codeParam = String(parsedUrl.searchParams.get("code") || "").trim().toUpperCase();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ludo Friends Room</title></head>` +
        `<body style="font-family:sans-serif;background:#0b1930;color:#fff;text-align:center;padding:36px;">` +
        `<h2>Ludo Friends Room Invite</h2>` +
        `<p>Room Code: <strong style="color:#ffd84d;font-size:24px;">${codeParam || "N/A"}</strong></p>` +
        `<p>Open <strong>Ludo Royals</strong> → <strong>FRIENDS</strong> → <strong>JOIN ROOM</strong> and enter code <strong>${codeParam}</strong>.</p>` +
        `</body></html>`
    );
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
const OPPOSITE_PAIRS_2P = [
  ["red", "yellow"],
  ["green", "blue"]
];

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

// --- Friends Mode State ---
const friendsRooms = new Map();

function generateFriendsCode() {
  return crypto.randomBytes(3).toString("hex").toUpperCase();
}

function normalizeRoomCodeInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const codeMatch = s.match(/[?&]code=([A-Za-z0-9_-]+)/i);
  if (codeMatch && codeMatch[1]) {
    return codeMatch[1].trim().toUpperCase();
  }
  const slashParts = s.split("/");
  const lastPart = slashParts[slashParts.length - 1].split("?")[0].trim();
  return lastPart.toUpperCase();
}

function computeFriendsColors(fRoom) {
  const count = fRoom.clients.length;
  if (count <= 2) {
    if (!fRoom.twoPlayerOppositePair) {
      const pairIdx = crypto.randomInt(0, OPPOSITE_PAIRS_2P.length);
      fRoom.twoPlayerOppositePair = OPPOSITE_PAIRS_2P[pairIdx].slice();
    }
    return fRoom.twoPlayerOppositePair.slice(0, Math.max(1, count));
  }
  return SEAT_COLORS_4P.slice(0, Math.min(FRIENDS_MAX_PLAYERS, count));
}

function buildFriendsSeatSnapshot(fRoom, colorsOverride = null) {
  const seats = {};
  const colors = colorsOverride || computeFriendsColors(fRoom);
  fRoom.clients.forEach((m, idx) => {
    const col = fRoom.started && m.friendsSeatColor ? m.friendsSeatColor : colors[idx];
    if (!col) return;
    seats[col] = {
      clientId: m.id,
      playerName: m.playerName,
      avatarId: m.friendsAvatarId || "preset_0",
      coins: Number(m.friendsCoins || 0),
      diamonds: Number(m.friendsDiamonds || 0),
      swapTokens: Number(m.friendsSwapTokens || 2),
      isHost: m.id === fRoom.hostId,
      color: col
    };
  });
  return seats;
}

function broadcastFriendsLobbyUpdate(fRoom, eventType = "friends_room_status") {
  const colors = computeFriendsColors(fRoom);
  fRoom.colors = colors;
  const seats = buildFriendsSeatSnapshot(fRoom, colors);
  fRoom.clients.forEach((m, idx) => {
    m.friendsSeatColor = colors[idx] || "red";
    sendJson(m.ws, {
      type: eventType,
      roomCode: fRoom.code,
      hostId: fRoom.hostId,
      isHost: m.id === fRoom.hostId,
      entryCoins: FRIENDS_ENTRY_COINS,
      maxPlayers: FRIENDS_MAX_PLAYERS,
      minStartPlayers: FRIENDS_MIN_START_PLAYERS,
      joinedCount: fRoom.clients.length,
      yourColor: m.friendsSeatColor,
      colors,
      seats
    });
  });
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

  if (fRoom.hostId === client.id) {
    fRoom.hostId = fRoom.clients[0].id;
  }

  if (fRoom.started) {
    // Keep existing players' assigned colors fixed during an active match!
    fRoom.colors = fRoom.clients.map((m) => m.friendsSeatColor).filter(Boolean);
    const seats = buildFriendsSeatSnapshot(fRoom, fRoom.colors);
    broadcastRoom(fRoom, {
      type: "friends_player_left",
      roomCode: oldCode,
      color: oldColor,
      playerName: client.playerName,
      hostId: fRoom.hostId,
      joinedCount: fRoom.clients.length,
      colors: fRoom.colors,
      seats
    });
  } else {
    broadcastFriendsLobbyUpdate(fRoom, "friends_room_status");
  }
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
      client.playerName = String(msg.playerName || "Player").slice(0, 24);
      client.friendsAvatarId = String(msg.avatarId || "preset_0").slice(0, 64);
      client.friendsCoins = Math.max(0, Number(msg.coins) || 0);
      client.friendsDiamonds = Math.max(0, Number(msg.diamonds) || 0);
      client.friendsSwapTokens = Math.max(0, Number(msg.swapTokens) || 2);

      let code = generateFriendsCode();
      while (friendsRooms.has(code)) {
        code = generateFriendsCode();
      }

      const pairIdx = crypto.randomInt(0, OPPOSITE_PAIRS_2P.length);
      const twoPlayerOppositePair = OPPOSITE_PAIRS_2P[pairIdx].slice();

      client.friendsRoomId = code;
      client.friendsSeatColor = twoPlayerOppositePair[0];

      const fRoom = {
        code,
        hostId: client.id,
        started: false,
        entryCoins: FRIENDS_ENTRY_COINS,
        maxPlayers: FRIENDS_MAX_PLAYERS,
        minStartPlayers: FRIENDS_MIN_START_PLAYERS,
        twoPlayerOppositePair,
        colors: [twoPlayerOppositePair[0]],
        clients: [client]
      };
      friendsRooms.set(code, fRoom);
      broadcastFriendsLobbyUpdate(fRoom, "friends_room_created");
      return;
    }

    if (msg.type === "join_friends_room") {
      const code = normalizeRoomCodeInput(msg.roomCode);
      const fRoom = friendsRooms.get(code);

      if (!fRoom) {
        sendJson(ws, { type: "friends_join_error", message: "Friends room code not found." });
        return;
      }
      if (fRoom.started) {
        sendJson(ws, { type: "friends_join_error", message: "Match has already started." });
        return;
      }
      if (fRoom.clients.length >= FRIENDS_MAX_PLAYERS) {
        sendJson(ws, { type: "friends_join_error", message: "Friends room is full (max 4 players)." });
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
      broadcastFriendsLobbyUpdate(fRoom, "friends_room_status");
      return;
    }

    if (msg.type === "start_friends_match") {
      const fRoom = client.friendsRoomId ? friendsRooms.get(client.friendsRoomId) : null;
      if (!fRoom) return;
      if (fRoom.hostId !== client.id) {
        sendJson(ws, { type: "friends_join_error", message: "Only the room host can start the match." });
        return;
      }
      if (fRoom.clients.length < FRIENDS_MIN_START_PLAYERS) {
        sendJson(ws, { type: "friends_join_error", message: "Need at least 2 players to start." });
        return;
      }

      fRoom.started = true;
      const colors = computeFriendsColors(fRoom);
      fRoom.colors = colors;
      fRoom.clients.forEach((m, idx) => {
        m.friendsSeatColor = colors[idx];
      });
      const seats = buildFriendsSeatSnapshot(fRoom, colors);
      fRoom.clients.forEach((m) => {
        sendJson(m.ws, {
          type: "friends_match_start",
          roomCode: fRoom.code,
          playerCount: fRoom.clients.length,
          entryCoins: FRIENDS_ENTRY_COINS,
          yourColor: m.friendsSeatColor,
          colors,
          seats
        });
      });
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
