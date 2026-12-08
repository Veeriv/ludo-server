const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const ALL_COLORS = ["red", "green", "yellow", "blue"];

const rooms = new Map();

function getActiveColorsForCount(playerCount, hostColor) {
	const count = Math.max(2, Math.min(4, Number(playerCount) || 2));
	const startIdx = Math.max(0, ALL_COLORS.indexOf(hostColor));
	const cw = [0, 1, 2, 3].map((i) => ALL_COLORS[(startIdx + i) % 4]);
	if (count === 2) return [cw[0], cw[2]];
	if (count === 3) return [cw[0], cw[1], cw[2]];
	return cw;
}

function serializeRoster(room) {
	return room.activeColors.map((color) => {
		const seat = room.seats.get(color) || {
			name: "Waiting",
			avatar: "⏳",
			flag: "Waiting",
			token_skin: "default",
			dice_skin: "default_die",
			connected: false,
			ready: false,
			is_bot_takeover: false
		};
		return {
			color,
			name: seat.name,
			avatar: seat.avatar,
			flag: seat.flag,
			token_skin: seat.token_skin,
			dice_skin: seat.dice_skin,
			connected: Boolean(seat.connected),
			ready: Boolean(seat.ready),
			is_bot_takeover: Boolean(seat.is_bot_takeover)
		};
	});
}

function broadcast(room, payload, excludeWs = null) {
	const raw = JSON.stringify(payload);
	for (const client of room.clients) {
		if (client !== excludeWs && client.readyState === 1) {
			client.send(raw);
		}
	}
}

function broadcastRoomState(room) {
	const raw = JSON.stringify({
		type: "room_state",
		room_code: room.code,
		player_count: room.playerCount,
		started: room.started,
		roster: serializeRoster(room)
	});
	for (const client of room.clients) {
		if (client.readyState === 1) {
			client.send(raw);
		}
	}
}

const server = http.createServer((req, res) => {
	if (req.url === "/health") {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ status: "ok", activeRooms: rooms.size }));
		return;
	}
	res.writeHead(200, { "Content-Type": "text/plain" });
	res.end("Ludo Friends WebSocket Server Running");
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
	ws.meta = { roomCode: null, color: null };

	ws.on("message", (data) => {
		let msg = null;
		try {
			msg = JSON.parse(data.toString("utf8"));
		} catch (_e) {
			return;
		}
		if (!msg || typeof msg.type !== "string") return;

		switch (msg.type) {
			case "create_room": {
				const code = String(msg.room_code || "").trim() || String(Math.floor(100000 + Math.random() * 900000));
				const playerCount = Math.max(2, Math.min(4, Number(msg.player_count) || 2));
				const hostColor = ALL_COLORS.includes(msg.host_color) ? msg.host_color : "blue";
				const activeColors = getActiveColorsForCount(playerCount, hostColor);

				let room = rooms.get(code);
				if (!room) {
					room = {
						code,
						playerCount,
						hostColor,
						activeColors,
						started: false,
						seats: new Map(),
						clients: new Set()
					};
					rooms.set(code, room);
				} else {
					room.playerCount = playerCount;
					room.hostColor = hostColor;
					room.activeColors = activeColors;
				}

				const pInfo = msg.player || {};
				room.seats.set(hostColor, {
					name: String(pInfo.name || "Host"),
					avatar: String(pInfo.avatar || "🧑"),
					flag: String(pInfo.flag || "IN"),
					token_skin: String(msg.token_skin || "default"),
					dice_skin: String(msg.dice_skin || "default_die"),
					connected: true,
					ready: true,
					is_bot_takeover: false
				});

				room.clients.add(ws);
				ws.meta = { roomCode: code, color: hostColor };
				broadcastRoomState(room);
				break;
			}

			case "join_room": {
				const code = String(msg.room_code || "").trim();
				const room = rooms.get(code);
				if (!room) {
					ws.send(JSON.stringify({ type: "error", message: `Room ${code} not found.` }));
					return;
				}

				let assignedColor = ws.meta.color;
				if (!assignedColor || !room.activeColors.includes(assignedColor)) {
					assignedColor = room.activeColors.find((c) => {
						const existing = room.seats.get(c);
						return !existing || !existing.connected;
					});
				}
				if (!assignedColor) {
					ws.send(JSON.stringify({ type: "error", message: "Room is already full." }));
					return;
				}

				const pInfo = msg.player || {};
				room.seats.set(assignedColor, {
					name: String(pInfo.name || "Friend"),
					avatar: String(pInfo.avatar || "😎"),
					flag: String(pInfo.flag || "IN"),
					token_skin: String(msg.token_skin || "default"),
					dice_skin: String(msg.dice_skin || "default_die"),
					connected: true,
					ready: true,
					is_bot_takeover: false
				});

				room.clients.add(ws);
				ws.meta = { roomCode: code, color: assignedColor };
				broadcastRoomState(room);
				break;
			}

			case "start_game": {
				const room = rooms.get(String(msg.room_code || ws.meta.roomCode || ""));
				if (!room) return;
				if (msg.player_count) {
					room.playerCount = Math.max(2, Math.min(4, Number(msg.player_count)));
					room.activeColors = getActiveColorsForCount(room.playerCount, room.hostColor);
				}
				room.started = true;
				const payload = JSON.stringify({
					type: "game_started",
					room_code: room.code,
					player_count: room.playerCount,
					roster: serializeRoster(room)
				});
				for (const client of room.clients) {
					if (client.readyState === 1) {
						client.send(payload);
					}
				}
				break;
			}

			case "roll_dice": {
				const room = rooms.get(String(msg.room_code || ws.meta.roomCode || ""));
				if (!room) return;
				broadcast(room, {
					type: "dice_rolled",
					color: String(msg.color || ws.meta.color || ""),
					roll: Number(msg.roll) || 1
				}, ws);
				break;
			}

			case "move_token": {
				const room = rooms.get(String(msg.room_code || ws.meta.roomCode || ""));
				if (!room) return;
				broadcast(room, {
					type: "token_moved",
					color: String(msg.color || ws.meta.color || ""),
					token_idx: Number(msg.token_idx) || 0
				}, ws);
				break;
			}

			case "auto_toggled": {
				const room = rooms.get(String(msg.room_code || ws.meta.roomCode || ""));
				if (!room) return;
				const col = String(msg.color || ws.meta.color || "");
				const enabled = Boolean(msg.enabled);
				const seat = room.seats.get(col);
				if (seat) {
					seat.is_bot_takeover = enabled;
				}
				broadcast(room, {
					type: "auto_toggled",
					color: col,
					enabled
				}, ws);
				break;
			}

			case "social": {
				const room = rooms.get(String(msg.room_code || ws.meta.roomCode || ""));
				if (!room) return;
				broadcast(room, {
					type: "social",
					color: String(msg.color || ws.meta.color || ""),
					kind: String(msg.kind || "emoji"),
					content: String(msg.content || "")
				}, ws);
				break;
			}

			case "player_exited": {
				const room = rooms.get(String(msg.room_code || ws.meta.roomCode || ""));
				if (!room) return;
				const col = String(msg.color || ws.meta.color || "");
				const seat = room.seats.get(col);
				if (seat) {
					seat.connected = false;
					seat.is_bot_takeover = false;
				}
				room.clients.delete(ws);
				broadcast(room, { type: "player_exited", color: col });
				broadcastRoomState(room);
				break;
			}
		}
	});

	ws.on("close", () => {
		const { roomCode, color } = ws.meta || {};
		if (!roomCode) return;
		const room = rooms.get(roomCode);
		if (!room) return;
		room.clients.delete(ws);
		if (color && room.seats.has(color)) {
			const seat = room.seats.get(color);
			seat.connected = false;
			seat.is_bot_takeover = false;
			broadcast(room, { type: "player_exited", color });
			broadcastRoomState(room);
		}
		if (room.clients.size === 0) {
			rooms.delete(roomCode);
		}
	});
});

server.listen(PORT, () => {
	console.log(`Ludo Friends server listening on port ${PORT}`);
});
