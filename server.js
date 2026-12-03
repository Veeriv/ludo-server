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

    const roomCode = String(msg.room || "").trim();
    if (!roomCode) return;

    if (!rooms.has(roomCode)) {
      rooms.set(roomCode, new Set());
    }
    const roomSet = rooms.get(roomCode);
    roomSet.add(ws);
    ws.joinedRoom = roomCode;

    for (const client of roomSet) {
      if (client !== ws && client.readyState === WebSocket.OPEN) {
        client.send(text);
      }
    }
  });

  ws.on("close", () => {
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
