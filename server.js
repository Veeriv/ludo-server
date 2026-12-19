const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const FINISHED_ROOM_TTL_MS = 60000;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "ok", message: "Ludo WebSocket server running" }));
});

const wss = new WebSocketServer({ server });

const queues = new Map();
const rooms = new Map();
const friendRooms = new Map();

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

function broadcastAllToRoom(room, obj) {
  for (const player of room.players) {
    safeSend(player.ws, obj);
  }
}

function scheduleFinishedRoomCleanup(room) {
  if (!room || room.cleanupTimer) return;
  room.cleanupTimer = setTimeout(() => {
    const current = rooms.get(room.id);
    if (current === room && room.players.length === 0) {
      rooms.delete(room.id);
    }
    room.cleanupTimer = null;
  }, FINISHED_ROOM_TTL_MS);
}

function clearFinishedRoomCleanup(room) {
  if (room && room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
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

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return friendRooms.has(code) ? generateRoomCode() : code;
}

function broadcastFriendLobby(fRoom) {
  const playersSummary = fRoom.players.map((p) => ({
    playerName: p.playerName,
    avatarMode: p.avatarMode,
    countryCode: p.countryCode,
    coins: p.coins,
    diamonds: p.diamonds,
  }));
  const roomLink = `https://ludo-server-2.onrender.com/join?code=${fRoom.code}`;
  for (const p of fRoom.players) {
    safeSend(p.ws, {
      type: "friend_room_updated",
      roomCode: fRoom.code,
      roomLink,
      isHost: p.id === fRoom.hostId,
      players: playersSummary,
    });
  }
}

function leaveFriendRoom(client, fromDisconnect = false) {
  if (!client.friendRoomCode) return;
  const code = client.friendRoomCode;
  const fRoom = friendRooms.get(code);
  client.friendRoomCode = null;

  if (!fRoom) return;

  const idx = fRoom.players.findIndex((p) => p.id === client.id);
  if (idx !== -1) {
    fRoom.players.splice(idx, 1);
  }

  if (fRoom.started) {
    return;
  }

  if (fRoom.players.length === 0 || client.id === fRoom.hostId) {
    for (const p of fRoom.players) {
      p.friendRoomCode = null;
      safeSend(p.ws, { type: "friend_room_closed" });
    }
    friendRooms.delete(code);
  } else {
    broadcastFriendLobby(fRoom);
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

function removeFromRoom(client, excludeSelf = false) {
  if (!client.roomId) return;
  const room = rooms.get(client.roomId);
  if (!room) {
    client.roomId = null;
    client.color = null;
    return;
  }

  const idx = room.players.findIndex((p) => p.id === client.id);
  const leftColor = idx !== -1 ? room.players[idx].color : client.color;
  if (idx !== -1) {
    room.players.splice(idx, 1);
  }

  if (leftColor) {
    if (!room.exitedColors.includes(leftColor)) {
      room.exitedColors.push(leftColor);
    }
    room.finishedColors = room.finishedColors.filter((c) => c !== leftColor);

    const activeIdx = room.colors.indexOf(leftColor);
    if (activeIdx !== -1) {
      room.colors.splice(activeIdx, 1);
      if (room.colors.length > 0) {
        room.turnIdx = room.turnIdx % room.colors.length;
        for (let i = 0; i < room.colors.length; i++) {
          if (!room.finishedColors.includes(room.colors[room.turnIdx])) break;
          room.turnIdx = (room.turnIdx + 1) % room.colors.length;
        }
      } else {
        room.turnIdx = 0;
      }
    }

    const leftPayload = {
      type: "player_left",
      color: leftColor,
      nextColor: room.colors[room.turnIdx] || "",
      turnIdx: room.turnIdx,
      finishedColors: [...room.finishedColors],
      exitedColors: [...room.exitedColors],
    };

    if (excludeSelf) {
      broadcastToRoom(room, leftPayload, client.id);
    } else {
      broadcastAllToRoom(room, leftPayload);
    }

    const unfinished = room.colors.filter((c) => !room.finishedColors.includes(c));
    if (!room.matchOver && (room.colors.length === 1 || unfinished.length <= 1)) {
      room.matchOver = true;
      room.finalRankings = [...room.finishedColors, ...unfinished];
      const syncPayload = {
        type: "match_rankings_sync",
        finishedColors: [...room.finishedColors],
        exitedColors: [...room.exitedColors],
        rankings: [...room.finalRankings],
        matchOver: true,
      };
      if (excludeSelf) {
        broadcastToRoom(room, syncPayload, client.id);
      } else {
        broadcastAllToRoom(room, syncPayload);
      }
    }
  }

  if (room.players.length === 0) {
    if (room.matchOver) {
      scheduleFinishedRoomCleanup(room);
    } else {
      rooms.delete(room.id);
    }
  }

  client.roomId = null;
  client.color = null;
}

function createActiveRoom(playersList, entryCoins) {
  const playerCount = playersList.length;
  const colors = playerCount === 4
    ? ["blue", "red", "green", "yellow"]
    : ["blue", "green"];

  const roomId = `room_${nextRoomId++}`;
  const seats = {};
  const roomPlayers = [];
  const tokenSteps = {};
  const startedForClientIds = new Set();

  for (let i = 0; i < playersList.length; i++) {
    const p = playersList[i];
    const col = colors[i];
    p.queueKey = null;
    p.friendRoomCode = null;
    p.roomId = roomId;
    p.color = col;
    tokenSteps[col] = [-1, -1, -1, -1];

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
    finishedColors: [],
    exitedColors: [],
    finalRankings: [],
    matchOver: false,
    cleanupTimer: null,
    tokenSteps,
    seats,
    players: roomPlayers,
    startedForClientIds,
  };
  rooms.set(roomId, room);

  for (const p of roomPlayers) {
    if (!room.startedForClientIds.has(p.id)) {
      room.startedForClientIds.add(p.id);
      safeSend(p.ws, {
        type: "match_found",
        roomId,
        yourColor: p.color,
        colors: [...colors],
        seats,
      });
    }
  }
}

function tryStartMatch(queueKey, playerCount, entryCoins) {
  const q = queues.get(queueKey);
  if (!q || q.length < playerCount) return;

  const matched = q.splice(0, playerCount);
  if (q.length === 0) {
    queues.delete(queueKey);
  }

  createActiveRoom(matched, entryCoins);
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
    friendRoomCode: null,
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

    if (type === "reconnect_match") {
      const rId = String(msg.roomId || "");
      const col = String(msg.color || "");
      const room = rooms.get(rId);
      if (room && (room.colors.includes(col) || room.matchOver)) {
        clearFinishedRoomCleanup(room);
        client.roomId = rId;
        client.color = col;
        client.playerName = String(msg.playerName || client.playerName || "Player");
        room.players = room.players.filter((p) => p.color !== col);
        room.players.push(client);
        room.startedForClientIds.add(client.id);

        for (const existingCol of room.colors) {
          if (!Array.isArray(room.tokenSteps[existingCol]) || room.tokenSteps[existingCol].length !== 4) {
            room.tokenSteps[existingCol] = [-1, -1, -1, -1];
          }
        }

        const currentTurnColor = room.colors.length > 0
          ? room.colors[room.turnIdx % room.colors.length]
          : col;

        safeSend(ws, {
          type: "match_reconnected",
          roomId: rId,
          colors: [...room.colors],
          tokenSteps: room.tokenSteps,
          currentTurnColor,
          turnIdx: room.turnIdx,
          finishedColors: [...room.finishedColors],
          exitedColors: [...room.exitedColors],
          rankings: [...room.finalRankings],
          matchOver: room.matchOver,
        });
      }
      return;
    }

    if (type === "create_friend_room") {
      removeFromQueues(client);
      removeFromRoom(client, false);
      leaveFriendRoom(client, false);

      client.playerName = String(msg.playerName || "Player").trim() || "Player";
      client.avatarMode = String(msg.avatarMode || "preset_0").trim() || "preset_0";
      client.countryCode = String(msg.countryCode || "IN").trim().toUpperCase() || "IN";
      client.coins = Math.max(0, Number(msg.coins) || 0);
      client.diamonds = Math.max(0, Number(msg.diamonds) || 0);

      const code = generateRoomCode();
      const roomLink = `https://ludo-server-2.onrender.com/join?code=${code}`;
      const fRoom = {
        code,
        hostId: client.id,
        started: false,
        players: [client],
      };
      client.friendRoomCode = code;
      friendRooms.set(code, fRoom);

      safeSend(ws, {
        type: "friend_room_created",
        roomCode: code,
        roomLink,
        players: [{
          playerName: client.playerName,
          avatarMode: client.avatarMode,
          countryCode: client.countryCode,
          coins: client.coins,
          diamonds: client.diamonds,
        }],
      });
      return;
    }

    if (type === "join_friend_room") {
      removeFromQueues(client);
      removeFromRoom(client, false);
      leaveFriendRoom(client, false);

      const code = String(msg.roomCode || "").trim().toUpperCase();
      const fRoom = friendRooms.get(code);
      if (!fRoom) {
        safeSend(ws, { type: "friend_room_error", message: "Room not found." });
        return;
      }
      if (fRoom.started) {
        safeSend(ws, { type: "friend_room_error", message: "Match already started." });
        return;
      }
      if (fRoom.players.length >= 4) {
        safeSend(ws, { type: "friend_room_error", message: "Room is full (4/4)." });
        return;
      }

      client.playerName = String(msg.playerName || "Player").trim() || "Player";
      client.avatarMode = String(msg.avatarMode || "preset_0").trim() || "preset_0";
      client.countryCode = String(msg.countryCode || "IN").trim().toUpperCase() || "IN";
      client.coins = Math.max(0, Number(msg.coins) || 0);
      client.diamonds = Math.max(0, Number(msg.diamonds) || 0);
      client.friendRoomCode = code;

      fRoom.players.push(client);
      broadcastFriendLobby(fRoom);
      return;
    }

    if (type === "start_friend_match") {
      const code = String(msg.roomCode || client.friendRoomCode || "").trim().toUpperCase();
      const fRoom = friendRooms.get(code);
      if (!fRoom || fRoom.hostId !== client.id || fRoom.started) return;
      if (fRoom.players.length < 2) {
        safeSend(ws, { type: "friend_room_error", message: "Need at least 2 players to start." });
        return;
      }
      fRoom.started = true;
      friendRooms.delete(code);
      createActiveRoom(fRoom.players.slice(0, 4), 500);
      return;
    }

    if (type === "leave_friend_room") {
      leaveFriendRoom(client, false);
      return;
    }

    if (type === "find_match") {
      removeFromQueues(client);
      removeFromRoom(client, false);
      leaveFriendRoom(client, false);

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
      if (client.friendRoomCode) {
        leaveFriendRoom(client, false);
      }
      if (client.roomId) {
        removeFromRoom(client, false);
      }
      return;
    }

    if (!client.roomId) return;
    const room = rooms.get(client.roomId);
    if (!room || room.colors.length === 0) return;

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

    if (type === "player_left") {
      removeFromRoom(client, true);
      return;
    }

    if (room.matchOver) {
      return;
    }

    const currentTurnColor = room.colors[room.turnIdx % room.colors.length];

    if (type === "player_finished") {
      const col = client.color;
      if (col && !room.finishedColors.includes(col)) {
        room.finishedColors.push(col);
      }
      const requiredFinishers = Math.max(1, room.colors.length - 1);
      const unfinished = room.colors.filter((c) => !room.finishedColors.includes(c));
      const matchOver = room.finishedColors.length >= requiredFinishers || unfinished.length <= 1;
      room.matchOver = matchOver;
      const rankings = matchOver
        ? [...room.finishedColors, ...unfinished]
        : [...room.finishedColors];
      if (matchOver) {
        room.finalRankings = [...rankings];
      }

      let nextIdx = room.turnIdx;
      for (let i = 0; i < room.colors.length; i++) {
        nextIdx = (nextIdx + 1) % room.colors.length;
        if (!room.finishedColors.includes(room.colors[nextIdx])) break;
      }
      room.turnIdx = nextIdx;
      const nextColor = room.colors[room.turnIdx] || "";

      broadcastAllToRoom(room, {
        type: "room_finish_state",
        finishedColors: [...room.finishedColors],
        exitedColors: [...room.exitedColors],
        turnIdx: room.turnIdx,
        currentTurnColor: nextColor,
        matchOver,
        rankings,
      });

      if (matchOver) {
        broadcastAllToRoom(room, {
          type: "match_rankings_sync",
          finishedColors: [...room.finishedColors],
          exitedColors: [...room.exitedColors],
          rankings: [...room.finalRankings],
          matchOver: true,
        });
        if (room.players.length === 0) {
          scheduleFinishedRoomCleanup(room);
        }
      }
      return;
    }

    if (type === "turn_timer" || type === "idle_chances") {
      const payload = {
        ...msg,
        type,
        color: client.color,
      };
      if (type === "turn_timer") {
        payload.secondsLeft = Math.max(0, Number(msg.secondsLeft) || 0);
        payload.phase = String(msg.phase || "Roll dice");
      } else {
        payload.used = Math.max(0, Math.min(3, Math.trunc(Number(msg.used) || 0)));
      }
      broadcastToRoom(room, payload, client.id);
      return;
    }

    if (type === "dice_rolled" || type === "token_moved") {
      if (client.color !== currentTurnColor) return;
      if (Array.isArray(msg.tokenSteps) && msg.tokenSteps.length === 4) {
        room.tokenSteps[client.color] = msg.tokenSteps;
      }
      broadcastToRoom(room, { ...msg, color: client.color }, client.id);
      return;
    }

    if (type === "turn_passed") {
      if (client.color !== currentTurnColor && !room.finishedColors.includes(currentTurnColor)) return;
      let nextIdx = room.turnIdx;
      for (let i = 0; i < room.colors.length; i++) {
        nextIdx = (nextIdx + 1) % room.colors.length;
        if (!room.finishedColors.includes(room.colors[nextIdx])) break;
      }
      room.turnIdx = nextIdx;
      const nextColor = room.colors[room.turnIdx];
      broadcastAllToRoom(room, {
        type: "turn_passed",
        nextColor,
        turnIdx: room.turnIdx,
        finishedColors: [...room.finishedColors],
        exitedColors: [...room.exitedColors],
      });
      return;
    }

    if (type === "token_swapped") {
      broadcastToRoom(room, msg, client.id);
      return;
    }
  });

  ws.on("close", () => {
    removeFromQueues(client);
    leaveFriendRoom(client, true);
    removeFromRoom(client, false);
  });

  ws.on("error", () => {
    removeFromQueues(client);
    leaveFriendRoom(client, true);
    removeFromRoom(client, false);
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
