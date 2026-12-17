const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 8787;
const onlineQueues = new Map(); // key: `${playerCount}_${mode}_${bet}` -> Array<Client>
const friendRooms = new Map();  // roomCode -> { code, hostId, players: Array<Client>, started: boolean }

function computeAcceptKey(secKey) {
  return crypto
    .createHash("sha1")
    .update(secKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
}

function sendFrame(socket, text) {
  if (!socket || socket.destroyed) return;
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function decodeFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const byte1 = buffer[offset];
    const byte2 = buffer[offset + 1];
    const opcode = byte1 & 0x0f;
    const masked = (byte2 & 0x80) !== 0;
    let payloadLen = byte2 & 0x7f;
    let idx = offset + 2;

    if (payloadLen === 126) {
      if (idx + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(idx);
      idx += 2;
    } else if (payloadLen === 127) {
      if (idx + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(idx));
      idx += 8;
    }

    const maskBytes = masked ? 4 : 0;
    if (idx + maskBytes + payloadLen > buffer.length) break;

    let body = buffer.subarray(idx + maskBytes, idx + maskBytes + payloadLen);
    if (masked) {
      const maskKey = buffer.subarray(idx, idx + 4);
      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = body[i] ^ maskKey[i % 4];
      }
      body = unmasked;
    }

    offset = idx + maskBytes + payloadLen;
    if (opcode === 0x8) {
      messages.push({ __close: true });
      break;
    }
    if (opcode === 0x1) {
      messages.push({ __text: body.toString("utf8") });
    }
  }
  return { messages, remaining: buffer.subarray(offset) };
}

function removeFromOnlineQueues(client) {
  for (const [k, list] of onlineQueues.entries()) {
    const filtered = list.filter((c) => c.id !== client.id);
    if (filtered.length === 0) onlineQueues.delete(k);
    else onlineQueues.set(k, filtered);
  }
}

function removeFromFriendRooms(client) {
  for (const [code, room] of friendRooms.entries()) {
    const idx = room.players.findIndex((p) => p.client.id === client.id);
    if (idx !== -1) {
      room.players.splice(idx, 1);
      for (const member of room.players) {
        sendFrame(
          member.client.socket,
          JSON.stringify({
            type: room.started ? "player_left" : "room_updated",
            seat_idx: idx,
            players: room.players.map((p) => p.profile)
          })
        );
      }
      if (room.players.length === 0) {
        friendRooms.delete(code);
      }
    }
  }
}

function handleMessage(client, rawText) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch (_err) {
    return;
  }
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "find_online_match") {
    const playerCount = Number(msg.player_count) === 2 ? 2 : 4;
    const bet = Math.max(500, Number(msg.bet) || 500);
    const mode = String(msg.mode || "classic");
    const key = `${playerCount}_${mode}_${bet}`;
    removeFromOnlineQueues(client);

    const queue = onlineQueues.get(key) || [];
    queue.push({ client, profile: msg.profile || {} });
    onlineQueues.set(key, queue);

    for (const entry of queue) {
      sendFrame(
        entry.client.socket,
        JSON.stringify({ type: "queue_status", players_found: queue.length, needed: playerCount })
      );
    }

    if (queue.length >= playerCount) {
      const matched = queue.splice(0, playerCount);
      if (queue.length === 0) onlineQueues.delete(key);
      const roster = matched.map((m) => m.profile);
      for (const m of matched) {
        sendFrame(m.client.socket, JSON.stringify({ type: "match_found", players: roster }));
      }
    }
  } else if (msg.type === "create_friend_room") {
    const code = String(msg.room_code || "").toUpperCase().trim();
    if (!code) return;
    removeFromFriendRooms(client);
    const room = {
      code,
      players: [{ client, profile: msg.player || {} }],
      started: false
    };
    friendRooms.set(code, room);
    sendFrame(
      client.socket,
      JSON.stringify({ type: "room_updated", room_code: code, players: room.players.map((p) => p.profile) })
    );
  } else if (msg.type === "join_friend_room") {
    const code = String(msg.room_code || "").toUpperCase().trim();
    const room = friendRooms.get(code);
    if (!room) {
      sendFrame(client.socket, JSON.stringify({ type: "room_error", error: "Room not found" }));
      return;
    }
    if (room.players.length >= 4) {
      sendFrame(client.socket, JSON.stringify({ type: "room_error", error: "Room is full" }));
      return;
    }
    room.players.push({ client, profile: msg.player || {} });
    const roster = room.players.map((p) => p.profile);
    for (const member of room.players) {
      sendFrame(member.client.socket, JSON.stringify({ type: "room_updated", room_code: code, players: roster }));
    }
  } else if (msg.type === "start_friend_room") {
    const code = String(msg.room_code || "").toUpperCase().trim();
    const room = friendRooms.get(code);
    if (!room) return;
    room.started = true;
    const roster = room.players.map((p) => p.profile);
    for (const member of room.players) {
      sendFrame(member.client.socket, JSON.stringify({ type: "room_started", room_code: code, players: roster }));
    }
  } else if (msg.type === "chat_event") {
    for (const [, room] of friendRooms.entries()) {
      if (room.players.some((p) => p.client.id === client.id)) {
        for (const member of room.players) {
          sendFrame(member.client.socket, JSON.stringify({ type: "chat_event", text: String(msg.text || "") }));
        }
      }
    }
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, service: "ludo-online-friends-server" }));
});

server.on("upgrade", (req, socket) => {
  const secKey = req.headers["sec-websocket-key"];
  if (!secKey) {
    socket.destroy();
    return;
  }
  const acceptKey = computeAcceptKey(secKey);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
  );

  const client = {
    id: crypto.randomUUID(),
    socket,
    buf: Buffer.alloc(0)
  };

  socket.on("data", (chunk) => {
    client.buf = Buffer.concat([client.buf, chunk]);
    const { messages, remaining } = decodeFrames(client.buf);
    client.buf = remaining;
    for (const item of messages) {
      if (item.__close) {
        socket.end();
        break;
      }
      if (item.__text) {
        handleMessage(client, item.__text);
      }
    }
  });

  const cleanup = () => {
    removeFromOnlineQueues(client);
    removeFromFriendRooms(client);
  };
  socket.on("close", cleanup);
  socket.on("error", cleanup);
});

server.listen(PORT, () => {
  console.log(`Ludo Online & Friends server listening on port ${PORT}`);
});
