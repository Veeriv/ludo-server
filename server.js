const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 10000;
const COLORS = ["blue", "red", "green", "yellow"];
const SAFE_TILES = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const START_IDX = { red: 0, green: 13, yellow: 26, blue: 39 };
const TURN_SECONDS = 20;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Ludo Friends WebSocket Server Running");
});

const wss = new WebSocket.Server({ server });

// roomCode -> room state
const rooms = new Map();

function generateCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function normalizeRoomCode(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim().toUpperCase();
  const match = s.match(/([A-Z0-9]{6})/);
  if (match) return match[1];
  return s;
}

function broadcast(room, payload) {
  const data = JSON.stringify(payload);
  for (const client of room.clients) {
    if (client.ws && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}

function sendTo(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function pickAvailableColor(room, preferred) {
  const pref = (preferred || "").toLowerCase();
  if (COLORS.includes(pref) && !room.seats[pref]) {
    return pref;
  }
  for (const c of ["green", "red", "yellow", "blue"]) {
    if (!room.seats[c]) return c;
  }
  return null;
}

function getGlobalTrackIndex(color, step) {
  if (step < 0 || step > 50) return -1;
  return (START_IDX[color] + step) % 52;
}

function hasFinishedAll(room, color) {
  const arr = room.tokenSteps[color];
  if (!arr) return false;
  return arr.every((st) => st >= 57);
}

function checkWinCondition(room, color) {
  if (room.gameMode === "one_kill") {
    return (room.seats[color]?.kills || 0) >= 1;
  }
  if (room.gameMode === "quick_win") {
    return (room.seats[color]?.kills || 0) >= 1 || room.tokenSteps[color].some((st) => st >= 57);
  }
  return hasFinishedAll(room, color);
}

function advanceTurn(room) {
  if (!room.turnOrder.length) return;
  for (let i = 0; i < room.turnOrder.length; i++) {
    room.currentTurnIdx = (room.currentTurnIdx + 1) % room.turnOrder.length;
    const cand = room.turnOrder[room.currentTurnIdx];
    const seat = room.seats[cand];
    if (seat && seat.connected && !room.rankings.includes(cand)) {
      room.timerRemaining = TURN_SECONDS;
      return;
    }
  }
}

function settlePlayerRemovalOrWin(room, color, won) {
  if (won && !room.rankings.includes(color)) {
    room.rankings.push(color);
  }
  const activeContenders = room.activeColors.filter(
    (c) => room.seats[c] && room.seats[c].connected && !room.rankings.includes(c)
  );

  if (room.activeColors.length <= 2) {
    if (room.rankings.length >= 1 || activeContenders.length <= 1) {
      for (const rem of activeContenders) {
        if (!room.rankings.includes(rem)) room.rankings.push(rem);
      }
      for (const c of room.activeColors) {
        if (!room.rankings.includes(c)) room.rankings.push(c);
      }
      room.isMatchOver = true;
    }
  } else {
    if (activeContenders.length <= 1) {
      for (const rem of activeContenders) {
        if (!room.rankings.includes(rem)) room.rankings.push(rem);
      }
      for (const c of room.activeColors) {
        if (!room.rankings.includes(c)) room.rankings.push(c);
      }
      room.isMatchOver = true;
    } else if (room.turnOrder[room.currentTurnIdx] === color) {
      advanceTurn(room);
    }
  }
}

function getValidTokens(room, color, rollVal) {
  const arr = room.tokenSteps[color];
  if (!arr || rollVal <= 0) return [];
  const valid = [];
  for (let i = 0; i < 4; i++) {
    const st = arr[i];
    if (st >= 57) continue;
    if (st === -1) {
      if (rollVal === 6) valid.push(i);
    } else if (st + rollVal <= 57) {
      valid.push(i);
    }
  }
  return valid;
}

function serializeRoomState(room) {
  return {
    type: "room_state",
    room_code: room.code,
    host_id: room.hostId,
    started: room.started,
    game_mode: room.gameMode,
    entry_coins: room.entryCoins,
    voice_chat: room.voiceChat,
    seats: room.seats,
    active_colors: room.activeColors,
    turn_order: room.turnOrder,
    current_turn_idx: room.currentTurnIdx,
    current_color: room.turnOrder[room.currentTurnIdx] || "blue",
    token_steps: room.tokenSteps,
    current_roll: room.currentRoll,
    has_rolled: room.hasRolled,
    consecutive_sixes: room.consecutiveSixes,
    timer_remaining: room.timerRemaining,
    rankings: room.rankings,
    is_match_over: room.isMatchOver
  };
}

// Authoritative room timer loop
setInterval(() => {
  for (const room of rooms.values()) {
    if (!room.started || room.isMatchOver) continue;
    room.timerRemaining -= 1;
    if (room.timerRemaining <= 0) {
      const curColor = room.turnOrder[room.currentTurnIdx];
      const seat = room.seats[curColor];
      let disconnected = false;
      if (seat) {
        seat.missedChances = (seat.missedChances || 0) + 1;
        if (seat.missedChances >= 3) {
          seat.connected = false;
          disconnected = true;
          settlePlayerRemovalOrWin(room, curColor, false);
        }
      }
      room.hasRolled = false;
      room.currentRoll = 0;
      room.consecutiveSixes = 0;
      if (!disconnected && !room.isMatchOver) {
        advanceTurn(room);
      }
      room.timerRemaining = TURN_SECONDS;
      broadcast(room, serializeRoomState(room));
    } else {
      broadcast(room, {
        type: "timer_tick",
        room_code: room.code,
        timer_remaining: room.timerRemaining
      });
    }
  }
}, 1000);

wss.on("connection", (ws) => {
  let boundRoomCode = null;
  let boundColor = null;

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    const type = msg.type;

    if (type === "create_room") {
      let code = generateCode();
      while (rooms.has(code)) code = generateCode();

      const hostColor = COLORS.includes((msg.color || "").toLowerCase())
        ? msg.color.toLowerCase()
        : "blue";

      const room = {
        code,
        hostId: msg.player_id,
        started: false,
        gameMode: msg.game_mode || "classic",
        entryCoins: Number(msg.entry_coins) || 500,
        voiceChat: Boolean(msg.voice_chat),
        seats: {
          [hostColor]: {
            id: msg.player_id,
            name: msg.player_name || "Host",
            avatar: msg.avatar || "👑",
            skin: msg.skin || "default",
            connected: true,
            autoMode: Boolean(msg.auto_mode),
            missedChances: 0,
            kills: 0
          }
        },
        activeColors: [hostColor],
        turnOrder: [hostColor],
        currentTurnIdx: 0,
        tokenSteps: {
          red: [-1, -1, -1, -1],
          green: [-1, -1, -1, -1],
          yellow: [-1, -1, -1, -1],
          blue: [-1, -1, -1, -1]
        },
        currentRoll: 0,
        hasRolled: false,
        consecutiveSixes: 0,
        timerRemaining: TURN_SECONDS,
        rankings: [],
        isMatchOver: false,
        clients: [{ ws, playerId: msg.player_id, color: hostColor }]
      };

      rooms.set(code, room);
      boundRoomCode = code;
      boundColor = hostColor;

      sendTo(ws, {
        type: "room_created",
        room_code: code,
        assigned_color: hostColor,
        state: serializeRoomState(room)
      });
      broadcast(room, serializeRoomState(room));
      return;
    }

    if (type === "join_room") {
      const code = normalizeRoomCode(msg.room_code);
      const room = rooms.get(code);
      if (!room) {
        sendTo(ws, {
          type: "room_error",
          reason: "Invalid room ID or link. Room does not exist."
        });
        return;
      }
      if (room.started) {
        sendTo(ws, {
          type: "room_error",
          reason: "Match has already started in this room."
        });
        return;
      }
      if (Object.keys(room.seats).length >= 4) {
        sendTo(ws, {
          type: "room_error",
          reason: "Room is full (maximum 4 players)."
        });
        return;
      }

      const assignedColor = pickAvailableColor(room, msg.color);
      if (!assignedColor) {
        sendTo(ws, {
          type: "room_error",
          reason: "No available color seat in room."
        });
        return;
      }

      room.seats[assignedColor] = {
        id: msg.player_id,
        name: msg.player_name || "Friend",
        avatar: msg.avatar || "😎",
        skin: msg.skin || "default",
        connected: true,
        autoMode: false,
        missedChances: 0,
        kills: 0
      };
      room.activeColors = Object.keys(room.seats);
      room.turnOrder = [...room.activeColors];
      room.clients.push({ ws, playerId: msg.player_id, color: assignedColor });

      boundRoomCode = code;
      boundColor = assignedColor;

      sendTo(ws, {
        type: "room_joined",
        room_code: code,
        assigned_color: assignedColor,
        state: serializeRoomState(room)
      });
      broadcast(room, serializeRoomState(room));
      return;
    }

    const room = rooms.get(boundRoomCode || normalizeRoomCode(msg.room_code));
    if (!room) return;

    if (type === "start_match") {
      if (msg.player_id !== room.hostId) {
        sendTo(ws, { type: "room_error", reason: "Only the room host can start the match." });
        return;
      }
      room.activeColors = Object.keys(room.seats);
      if (room.activeColors.length < 2) {
        sendTo(ws, { type: "room_error", reason: "At least 2 players are required to start." });
        return;
      }
      room.turnOrder = [...room.activeColors];
      room.currentTurnIdx = 0;
      room.started = true;
      room.isMatchOver = false;
      room.rankings = [];
      room.hasRolled = false;
      room.currentRoll = 0;
      room.consecutiveSixes = 0;
      room.timerRemaining = TURN_SECONDS;
      room.tokenSteps = {
        red: [-1, -1, -1, -1],
        green: [-1, -1, -1, -1],
        yellow: [-1, -1, -1, -1],
        blue: [-1, -1, -1, -1]
      };
      for (const c of room.activeColors) {
        room.seats[c].missedChances = 0;
        room.seats[c].kills = 0;
      }
      broadcast(room, serializeRoomState(room));
      return;
    }

    if (type === "roll_dice") {
      const curColor = room.turnOrder[room.currentTurnIdx];
      const curSeat = room.seats[curColor];
      if (!room.started || room.isMatchOver || room.hasRolled) return;
      if (!curSeat || curSeat.id !== msg.player_id) return;

      const roll = Math.floor(Math.random() * 6) + 1;
      room.currentRoll = roll;
      room.hasRolled = true;

      let forfeited = false;
      let noMoves = false;

      if (roll === 6) {
        room.consecutiveSixes += 1;
        if (room.consecutiveSixes >= 3) {
          forfeited = true;
          room.consecutiveSixes = 0;
          room.hasRolled = false;
          room.currentRoll = 0;
          advanceTurn(room);
        }
      } else {
        room.consecutiveSixes = 0;
      }

      let validTokens = [];
      if (!forfeited) {
        validTokens = getValidTokens(room, curColor, roll);
        if (validTokens.length === 0) {
          noMoves = true;
          room.hasRolled = false;
          room.consecutiveSixes = 0;
          advanceTurn(room);
        }
      }

      broadcast(room, {
        type: "dice_rolled",
        room_code: room.code,
        color: curColor,
        roll,
        forfeited,
        no_moves: noMoves,
        valid_tokens: validTokens,
        state: serializeRoomState(room)
      });
      return;
    }

    if (type === "move_token") {
      const curColor = room.turnOrder[room.currentTurnIdx];
      const curSeat = room.seats[curColor];
      const tokenIdx = Number(msg.token_idx);
      if (!room.started || room.isMatchOver || !room.hasRolled) return;
      if (!curSeat || curSeat.id !== msg.player_id) return;

      const valid = getValidTokens(room, curColor, room.currentRoll);
      if (!valid.includes(tokenIdx)) return;

      const arr = room.tokenSteps[curColor];
      const oldStep = arr[tokenIdx];
      const newStep = oldStep === -1 ? 0 : oldStep + room.currentRoll;
      arr[tokenIdx] = newStep;

      const captured = [];
      const reachedHome = newStep === 57;

      if (newStep >= 0 && newStep <= 50) {
        const gTile = getGlobalTrackIndex(curColor, newStep);
        if (!SAFE_TILES.has(gTile)) {
          for (const oppColor of room.activeColors) {
            if (oppColor === curColor) continue;
            const oppArr = room.tokenSteps[oppColor];
            for (let oi = 0; oi < 4; oi++) {
              const ost = oppArr[oi];
              if (ost >= 0 && ost <= 50 && getGlobalTrackIndex(oppColor, ost) === gTile) {
                oppArr[oi] = -1;
                captured.push({ color: oppColor, token_idx: oi, from_step: ost });
              }
            }
          }
        }
      }

      if (captured.length > 0 && room.seats[curColor]) {
        room.seats[curColor].kills = (room.seats[curColor].kills || 0) + captured.length;
      }

      const won = checkWinCondition(room, curColor);
      if (won) {
        settlePlayerRemovalOrWin(room, curColor, true);
      }

      const bonusRoll =
        !won && (room.currentRoll === 6 || captured.length > 0 || reachedHome);

      const usedRoll = room.currentRoll;
      room.hasRolled = false;
      room.currentRoll = 0;
      room.timerRemaining = TURN_SECONDS;
      if (!bonusRoll) {
        room.consecutiveSixes = 0;
        if (!room.isMatchOver) advanceTurn(room);
      }

      broadcast(room, {
        type: "token_moved",
        room_code: room.code,
        color: curColor,
        token_idx: tokenIdx,
        old_step: oldStep,
        new_step: newStep,
        roll_used: usedRoll,
        captured,
        reached_home: reachedHome,
        state: serializeRoomState(room)
      });
      return;
    }

    if (type === "chat_reaction") {
      broadcast(room, {
        type: "chat_reaction",
        room_code: room.code,
        sender_color: msg.sender_color || boundColor,
        sender_name: msg.sender_name || "Player",
        text: msg.text || ""
      });
      return;
    }

    if (type === "player_exit" && boundColor && room.seats[boundColor]) {
      room.seats[boundColor].connected = false;
      settlePlayerRemovalOrWin(room, boundColor, false);
      broadcast(room, serializeRoomState(room));
    }
  });

  ws.on("close", () => {
    if (!boundRoomCode || !boundColor) return;
    const room = rooms.get(boundRoomCode);
    if (!room) return;
    room.clients = room.clients.filter((c) => c.ws !== ws);
    if (room.seats[boundColor]) {
      room.seats[boundColor].connected = false;
      if (room.started && !room.isMatchOver) {
        settlePlayerRemovalOrWin(room, boundColor, false);
      }
    }
    const anyConnected = Object.values(room.seats).some((s) => s.connected);
    if (!anyConnected) {
      rooms.delete(boundRoomCode);
    } else {
      broadcast(room, serializeRoomState(room));
    }
  });
});

server.listen(PORT, () => {
  console.log(`Ludo Friends server listening on port ${PORT}`);
});
