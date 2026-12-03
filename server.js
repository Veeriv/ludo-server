function tryMatchOnlinePlayers(targetSize) {
  onlineQueue = onlineQueue.filter(
    (p) => p.ws && p.ws.readyState === WebSocket.OPEN && p.targetCount === targetSize
  );

  while (onlineQueue.length >= targetSize) {
    const matched = onlineQueue.splice(0, targetSize);
    const autoRoom = "ONLINE-" + Math.floor(100000 + Math.random() * 900000);
    const slotIds = matched.map((p) => p.id);

    const roomSet = new Set();
    matched.forEach((p, idx) => {
      p.ws.joinedRoom = autoRoom;
      roomSet.add(p.ws);
      p.ws.send(
        JSON.stringify({
          type: "online_matched",
          room: autoRoom,
          player_count: matched.length,
          slot_ids: slotIds,
          your_seat: idx,
        })
      );
    });
    rooms.set(autoRoom, roomSet);
  }
}
