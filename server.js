const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 10000;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Ludo Royals Relay Server Running");
});

const wss = new WebSocket.Server({ server });

// key -> Array of { ws, sender_id, player_count, online_sub_mode, bet_coins }
const onlineQueues = new Map();

// roomCode -> { hostWs, maxPlayers, members: [{ id, is_host, ws }] }
const rooms = new Map();

function safeSend(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function removeFromAllQueues(ws) {
  for (const [key, queue] of onlineQueues.entries()) {
    const filtered = queue.filter((item) => item.ws !== ws);
    if (filtered.length === 0) {
      onlineQueues.delete(key);
    } else {
      onlineQueues.set(key, filtered);
      const first = filtered[0];
      for (const entry of filtered) {
        safeSend(entry.ws, {
          type: "online_queue_status",
          player_count: first.player_count,
          online_sub_mode: first.online_sub_mode,
          bet_coins: first.bet_coins,
          found: filtered.length
        });
      }
    }
  }
}

function removeFromRooms(ws) {
  for (const [code, room] of rooms.entries()) {
    const beforeLen = room.members.length;
    room.members = room.members.filter((m) => m.ws !== ws);
    if (room.members.length === 0) {
      rooms.delete(code);
    } else if (room.members.length !== beforeLen) {
      const publicMembers = room.members.map((m) => ({
        id: m.id,
        is_host: m.is_host
      }));
      for (const m of room.members) {
        safeSend(m.ws, {
          type: "room_state",
          room: code,
          sender_id: publicMembers[0].id,
          max_players: room.maxPlayers,
          members: publicMembers
        });
      }
    }
  }
}

wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }

    if (!msg || typeof msg !== "object") return;
    const type = String(msg.type || "");
    const senderId = Number(msg.sender_id || 0);

    // --- STRICT ONLINE MATCHMAKING (2, 3, 4 Players + Exact Mode + Exact Bet Coins) ---
    if (type === "online_queue") {
      if (!senderId) return;
      const playerCount = Math.min(4, Math.max(2, Number(msg.player_count || 2)));
      const subMode = String(msg.online_sub_mode || "classic").trim();
      const betCoins = Number(msg.bet_coins ?? 500);

      // Same players + same mode + same entry coins matrame kalavali
      const queueKey = `${playerCount}__${subMode}__${betCoins}`;

      if (!onlineQueues.has(queueKey)) {
        onlineQueues.set(queueKey, []);
      }
      const queue = onlineQueues.get(queueKey);

      const existingIdx = queue.findIndex((item) => item.sender_id === senderId);
      if (existingIdx >= 0) {
        queue[existingIdx].ws = ws;
      } else {
        queue.push({
          ws,
          sender_id: senderId,
          player_count: playerCount,
          online_sub_mode: subMode,
          bet_coins: betCoins
        });
      }

      // Ee exact queueKey lo unna waiting players ki matrame status pampu
      for (const entry of queue) {
        safeSend(entry.ws, {
          type: "online_queue_status",
          player_count: playerCount,
          online_sub_mode: subMode,
          bet_coins: betCoins,
          found: queue.length
        });
      }

      // Exact playerCount players (same mode + same betCoins) vachinappude match create avthundi
      if (queue.length >= playerCount) {
        const matched = queue.splice(0, playerCount);
        if (queue.length === 0) {
          onlineQueues.delete(queueKey);
        }

        const roomCode = `ONL_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
        const slotIds = matched.map((m) => m.sender_id);

        for (const m of matched) {
          safeSend(m.ws, {
            type: "online_matched",
            room: roomCode,
            player_count: playerCount,
            online_sub_mode: subMode,
            bet_coins: betCoins,
            slot_ids: slotIds
          });
        }
      }
      return;
    }

    // --- FRIENDS ROOM LOBBY RELAY ---
    const roomCode = String(msg.room || "").trim();
    if (!roomCode) return;

    if (type === "join_request") {
      const isHost = Boolean(msg.is_host);
      const maxPlayers = Math.min(4, Math.max(2, Number(msg.max_players || 2)));

      if (!rooms.has(roomCode)) {
        rooms.set(roomCode, {
          maxPlayers,
          members: []
        });
      }
      const room = rooms.get(roomCode);
      if (isHost) {
        room.maxPlayers = maxPlayers;
      }

      const existing = room.members.find((m) => m.id === senderId);
      if (existing) {
        existing.ws = ws;
        if (isHost) existing.is_host = true;
      } else if (room.members.length < room.maxPlayers) {
        room.members.push({ id: senderId, is_host: isHost, ws });
      }

      const publicMembers = room.members.map((m) => ({
        id: m.id,
        is_host: m.is_host
      }));

      for (const m of room.members) {
        safeSend(m.ws, {
          type: "room_state",
          room: roomCode,
          sender_id: senderId,
          max_players: room.maxPlayers,
          members: publicMembers
        });
      }
      return;
    }

    if (rooms.has(roomCode)) {
      const room = rooms.get(roomCode);
      if (type === "room_state" && Array.isArray(msg.members)) {
        room.maxPlayers = Math.min(4, Math.max(2, Number(msg.max_players || room.maxPlayers)));
      }
      for (const m of room.members) {
        if (m.ws !== ws) {
          safeSend(m.ws, msg);
        }
      }
    }
  });

  ws.on("close", () => {
    removeFromAllQueues(ws);
    removeFromRooms(ws);
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
