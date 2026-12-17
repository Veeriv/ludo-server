"use strict";

const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const MIN_BET_COINS = 500;
const AUTO_MODE_COST = 5000;
const EMOJI_COST = 50;
const LIVE_CHAT_COST = 500;

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

/**
 * Room state structure:
 * {
 *   id: string,
 *   code: string,
 *   kind: "online" | "friends",
 *   mode: "classic" | "one_kill" | "quick",
 *   maxPlayers: 2 | 4,
 *   betCoins: number,
 *   status: "waiting" | "playing" | "finished",
 *   hostId: string | null,
 *   turnIndex: number,
 *   lastDice: number,
 *   players: Array<{
 *     id: string,
 *     clientId: string,
 *     name: string,
 *     avatarId: string,
 *     countryCode: string,
 *     seatIndex: number,
 *     coins: number,
 *     swapTokens: number,
 *     equipped: { token: string, board: string, dice: string },
 *     tokens: number[], // -1 = yard, 0..50 = track, 51..56 = home stretch, 57 = home triangle
 *     eliminated: boolean,
 *     finishedRank: number,
 *     autoEnabled: boolean,
 *     connected: boolean,
 *     ws: WebSocket | null
 *   }>,
 *   finishOrder: string[]
 * }
 */
const rooms = new Map();
const clients = new Map();

function randomCode(len = 6) {
	const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
	let out = "";
	for (let i = 0; i < len; i++) {
		out += chars[crypto.randomInt(0, chars.length)];
	}
	return out;
}

function getModeMultiplier(mode) {
	switch (mode) {
		case "one_kill":
			return 1.35;
		case "quick":
			return 1.15;
		case "classic":
		default:
			return 1.25;
	}
}

function calculatePayouts(room) {
	const activeCount = Math.max(2, room.players.length);
	const totalPot = Math.round(room.betCoins * activeCount * getModeMultiplier(room.mode));
	const payouts = {};

	if (room.finishOrder.length === 0) {
		const alive = room.players.filter((p) => !p.eliminated);
		if (alive.length === 1) {
			payouts[alive[0].clientId] = totalPot;
		}
		return payouts;
	}

	if (room.finishOrder.length === 1) {
		payouts[room.finishOrder[0]] = totalPot;
		return payouts;
	}

	const weights = [0.65, 0.25, 0.10];
	let weightSum = 0;
	for (let i = 0; i < room.finishOrder.length; i++) {
		weightSum += weights[i] || 0.05;
	}

	for (let i = 0; i < room.finishOrder.length; i++) {
		const cid = room.finishOrder[i];
		const w = (weights[i] || 0.05) / weightSum;
		payouts[cid] = Math.round(totalPot * w);
	}
	return payouts;
}

function sanitizeRoom(room) {
	return {
		id: room.id,
		code: room.code,
		kind: room.kind,
		mode: room.mode,
		maxPlayers: room.maxPlayers,
		betCoins: room.betCoins,
		status: room.status,
		hostId: room.hostId,
		turnIndex: room.turnIndex,
		lastDice: room.lastDice,
		finishOrder: room.finishOrder,
		players: room.players.map((p) => ({
			id: p.id,
			clientId: p.clientId,
			name: p.name,
			avatarId: p.avatarId,
			countryCode: p.countryCode,
			seatIndex: p.seatIndex,
			coins: p.coins,
			swapTokens: p.swapTokens,
			equipped: p.equipped,
			tokens: p.tokens,
			eliminated: p.eliminated,
			finishedRank: p.finishedRank,
			autoEnabled: p.autoEnabled,
			connected: p.connected
		}))
	};
}

function sendJson(ws, payload) {
	if (ws && ws.readyState === ws.OPEN) {
		ws.send(JSON.stringify(payload));
	}
}

function broadcastRoom(room, eventName, extra = {}) {
	const snap = sanitizeRoom(room);
	for (const p of room.players) {
		if (p.ws && p.ws.readyState === p.ws.OPEN) {
			sendJson(p.ws, {
				type: eventName,
				room: snap,
				...extra
			});
		}
	}
}

function createPlayerRecord(clientId, data, seatIndex, ws) {
	return {
		id: crypto.randomUUID(),
		clientId,
		name: String(data.name || "Player").slice(0, 24),
		avatarId: String(data.avatarId || "default"),
		countryCode: String(data.countryCode || "IN"),
		seatIndex,
		coins: Math.max(0, Number(data.coins || 0)),
		swapTokens: Math.max(0, Number(data.swapTokens || 0)),
		equipped: {
			token: String((data.equipped && data.equipped.token) || "classic_red"),
			board: String((data.equipped && data.equipped.board) || "classic_royal"),
			dice: String((data.equipped && data.equipped.dice) || "classic_ivory")
		},
		tokens: [-1, -1, -1, -1],
		eliminated: false,
		finishedRank: 0,
		autoEnabled: false,
		connected: true,
		ws
	};
}

function advanceTurn(room) {
	if (room.status !== "playing" || room.players.length === 0) return;
	const n = room.players.length;
	for (let step = 1; step <= n; step++) {
		const idx = (room.turnIndex + step) % n;
		const candidate = room.players[idx];
		if (candidate && candidate.connected && !candidate.eliminated && candidate.finishedRank === 0) {
			room.turnIndex = idx;
			return;
		}
	}
}

function checkWinConditions(room) {
	if (room.status === "finished") return;

	const activePlayers = room.players.filter((p) => p.connected && !p.eliminated);
	const unfinishedActive = activePlayers.filter((p) => p.finishedRank === 0);

	for (const p of activePlayers) {
		if (p.finishedRank > 0) continue;
		const homeCount = p.tokens.filter((pos) => pos === 57).length;
		const goalReached = room.mode === "quick" ? homeCount >= 1 : homeCount >= 4;
		if (goalReached) {
			room.finishOrder.push(p.clientId);
			p.finishedRank = room.finishOrder.length;
		}
	}

	const remainingUnfinished = room.players.filter((p) => p.connected && !p.eliminated && p.finishedRank === 0);
	if (remainingUnfinished.length <= 1 || (room.mode === "quick" && room.finishOrder.length >= 1)) {
		if (remainingUnfinished.length === 1 && !room.finishOrder.includes(remainingUnfinished[0].clientId)) {
			room.finishOrder.push(remainingUnfinished[0].clientId);
			remainingUnfinished[0].finishedRank = room.finishOrder.length;
		}
		room.status = "finished";
		const payouts = calculatePayouts(room);
		broadcastRoom(room, "match_finished", {
			payouts,
			finishOrder: room.finishOrder
		});
	}
}

function handlePlayerExitOrEliminate(room, player, reason = "left") {
	if (!room || !player) return;

	if (reason === "eliminated") {
		player.eliminated = true;
		player.tokens = [-1, -1, -1, -1];
	} else {
		player.connected = false;
		player.eliminated = true;
		player.tokens = [-1, -1, -1, -1];
		room.players = room.players.filter((p) => p.clientId !== player.clientId);
		if (room.hostId === player.clientId) {
			room.hostId = room.players.length > 0 ? room.players[0].clientId : null;
		}
	}

	if (room.players.length === 0) {
		rooms.delete(room.id);
		return;
	}

	if (room.turnIndex >= room.players.length) {
		room.turnIndex = 0;
	}

	broadcastRoom(room, "player_exited", {
		exitedClientId: player.clientId,
		exitedName: player.name,
		reason
	});

	if (room.status === "playing") {
		checkWinConditions(room);
		if (room.status === "playing") {
			advanceTurn(room);
			broadcastRoom(room, "turn_changed", { turnIndex: room.turnIndex });
		}
	}
}

function findOrCreateOnlineMatchRoom(msg, clientId, ws) {
	const maxPlayers = Number(msg.maxPlayers) === 2 ? 2 : 4;
	const betCoins = Math.max(MIN_BET_COINS, Number(msg.betCoins || MIN_BET_COINS));
	const mode = ["classic", "one_kill", "quick"].includes(msg.mode) ? msg.mode : "classic";

	for (const room of rooms.values()) {
		if (
			room.kind === "online" &&
			room.status === "waiting" &&
			room.maxPlayers === maxPlayers &&
			room.betCoins === betCoins &&
			room.mode === mode &&
			room.players.length < room.maxPlayers
		) {
			const seatIndex = room.players.length;
			const player = createPlayerRecord(clientId, msg, seatIndex, ws);
			room.players.push(player);

			if (room.players.length >= room.maxPlayers) {
				room.status = "playing";
				room.turnIndex = 0;
			}
			return room;
		}
	}

	let code = randomCode(6);
	while ([...rooms.values()].some((r) => r.code === code)) {
		code = randomCode(6);
	}

	const room = {
		id: crypto.randomUUID(),
		code,
		kind: "online",
		mode,
		maxPlayers,
		betCoins,
		status: "waiting",
		hostId: clientId,
		turnIndex: 0,
		lastDice: 6,
		players: [],
		finishOrder: []
	};
	room.players.push(createPlayerRecord(clientId, msg, 0, ws));
	rooms.set(room.id, room);
	return room;
}

app.get("/health", (_req, res) => {
	res.json({
		ok: true,
		service: "ludo-server-2",
		activeRooms: rooms.size,
		timestamp: Date.now()
	});
});

app.get("/rooms/:code", (req, res) => {
	const code = String(req.params.code || "").toUpperCase().trim();
	const found = [...rooms.values()].find((r) => r.code === code);
	if (!found) {
		return res.status(404).json({ ok: false, error: "Room not found" });
	}
	return res.json({ ok: true, room: sanitizeRoom(found) });
});

wss.on("connection", (ws) => {
	const connId = crypto.randomUUID();
	clients.set(connId, { ws, clientId: null, roomId: null });

	ws.on("message", (raw) => {
		let msg;
		try {
			msg = JSON.parse(raw.toString());
		} catch (_e) {
			sendJson(ws, { type: "error", message: "Invalid JSON payload" });
			return;
		}

		const clientMeta = clients.get(connId);
		const type = String(msg.type || "");

		if (type === "ping") {
			sendJson(ws, { type: "pong", ts: Date.now() });
			return;
		}

		if (type === "find_online_match") {
			const clientId = String(msg.clientId || connId);
			clientMeta.clientId = clientId;
			const room = findOrCreateOnlineMatchRoom(msg, clientId, ws);
			clientMeta.roomId = room.id;

			sendJson(ws, {
				type: "queue_joined",
				room: sanitizeRoom(room)
			});

			if (room.status === "playing") {
				broadcastRoom(room, "match_started");
			} else {
				broadcastRoom(room, "lobby_updated");
			}
			return;
		}

		if (type === "cancel_online_match") {
			const room = rooms.get(clientMeta.roomId);
			if (room && room.kind === "online" && room.status === "waiting") {
				const me = room.players.find((p) => p.clientId === clientMeta.clientId);
				if (me) {
					handlePlayerExitOrEliminate(room, me, "left");
				}
			}
			clientMeta.roomId = null;
			sendJson(ws, { type: "queue_cancelled" });
			return;
		}

		if (type === "create_friends_room") {
			const clientId = String(msg.clientId || connId);
			clientMeta.clientId = clientId;
			const maxPlayers = Number(msg.maxPlayers) === 2 ? 2 : 4;
			const betCoins = Math.max(MIN_BET_COINS, Number(msg.betCoins || MIN_BET_COINS));
			const mode = ["classic", "one_kill", "quick"].includes(msg.mode) ? msg.mode : "classic";

			let code = randomCode(6);
			while ([...rooms.values()].some((r) => r.code === code)) {
				code = randomCode(6);
			}

			const room = {
				id: crypto.randomUUID(),
				code,
				kind: "friends",
				mode,
				maxPlayers,
				betCoins,
				status: "waiting",
				hostId: clientId,
				turnIndex: 0,
				lastDice: 6,
				players: [],
				finishOrder: []
			};
			room.players.push(createPlayerRecord(clientId, msg, 0, ws));
			rooms.set(room.id, room);
			clientMeta.roomId = room.id;

			sendJson(ws, {
				type: "friends_room_created",
				room: sanitizeRoom(room),
				inviteCode: code
			});
			return;
		}

		if (type === "join_friends_room") {
			const clientId = String(msg.clientId || connId);
			clientMeta.clientId = clientId;
			const code = String(msg.roomCode || "").toUpperCase().trim();
			const room = [...rooms.values()].find((r) => r.code === code && r.kind === "friends");

			if (!room) {
				sendJson(ws, { type: "error", message: "Room code not found" });
				return;
			}
			if (room.status !== "waiting") {
				sendJson(ws, { type: "error", message: "Match already started or finished" });
				return;
			}
			if (room.players.length >= room.maxPlayers) {
				sendJson(ws, { type: "error", message: "Room is full" });
				return;
			}

			const existing = room.players.find((p) => p.clientId === clientId);
			if (existing) {
				existing.ws = ws;
				existing.connected = true;
			} else {
				const seatIndex = room.players.length;
				room.players.push(createPlayerRecord(clientId, msg, seatIndex, ws));
			}
			clientMeta.roomId = room.id;

			sendJson(ws, {
				type: "friends_room_joined",
				room: sanitizeRoom(room)
			});
			broadcastRoom(room, "lobby_updated");
			return;
		}

		if (type === "start_friends_match") {
			const room = rooms.get(clientMeta.roomId);
			if (!room || room.kind !== "friends") return;
			if (room.hostId !== clientMeta.clientId) {
				sendJson(ws, { type: "error", message: "Only host can start match" });
				return;
			}
			if (room.players.length < 2) {
				sendJson(ws, { type: "error", message: "Need at least 2 players to start" });
				return;
			}
			room.status = "playing";
			room.turnIndex = 0;
			broadcastRoom(room, "match_started");
			return;
		}

		const room = rooms.get(clientMeta.roomId);
		if (!room) return;
		const actor = room.players.find((p) => p.clientId === clientMeta.clientId);
		if (!actor) return;

		if (type === "roll_dice") {
			if (room.status !== "playing") return;
			const current = room.players[room.turnIndex];
			if (!current || current.clientId !== actor.clientId) return;

			const diceVal = crypto.randomInt(1, 7);
			room.lastDice = diceVal;

			const canMoveAny = actor.tokens.some((pos) => {
				if (pos === 57) return false;
				if (pos === -1) return diceVal === 6;
				return pos + diceVal <= 57;
			});

			broadcastRoom(room, "dice_rolled", {
				clientId: actor.clientId,
				seatIndex: actor.seatIndex,
				diceValue: diceVal,
				canMoveAny
			});

			if (!canMoveAny && diceVal !== 6) {
				advanceTurn(room);
				broadcastRoom(room, "turn_changed", { turnIndex: room.turnIndex });
			}
			return;
		}

		if (type === "move_token") {
			if (room.status !== "playing") return;
			const current = room.players[room.turnIndex];
			if (!current || current.clientId !== actor.clientId) return;

			const tokenIdx = Number(msg.tokenIndex);
			if (tokenIdx < 0 || tokenIdx > 3) return;
			const curPos = actor.tokens[tokenIdx];
			const diceVal = room.lastDice;

			let nextPos = curPos;
			if (curPos === -1) {
				if (diceVal !== 6) return;
				nextPos = 0;
			} else {
				if (curPos + diceVal > 57) return;
				nextPos = curPos + diceVal;
			}

			actor.tokens[tokenIdx] = nextPos;
			let capturedAny = false;

			// Capture logic on main track (0..50) outside safe squares
			const safeTrackIndices = [0, 8, 13, 21, 26, 34, 39, 47];
			if (nextPos >= 0 && nextPos <= 50 && !safeTrackIndices.includes(nextPos)) {
				for (const opp of room.players) {
					if (opp.clientId === actor.clientId || opp.eliminated) continue;
					for (let t = 0; t < opp.tokens.length; t++) {
						if (opp.tokens[t] === nextPos) {
							opp.tokens[t] = -1;
							capturedAny = true;
							if (room.mode === "one_kill") {
								handlePlayerExitOrEliminate(room, opp, "eliminated");
							}
						}
					}
				}
			}

			broadcastRoom(room, "token_moved", {
				clientId: actor.clientId,
				seatIndex: actor.seatIndex,
				tokenIndex: tokenIdx,
				newPos: nextPos,
				capturedAny
			});

			checkWinConditions(room);
			if (room.status === "playing") {
				if (diceVal !== 6 && !capturedAny) {
					advanceTurn(room);
				}
				broadcastRoom(room, "turn_changed", { turnIndex: room.turnIndex });
			}
			return;
		}

		if (type === "use_swap_token") {
			if (room.status !== "playing" || actor.swapTokens <= 0) return;
			const myTok = Number(msg.myTokenIndex);
			const oppClientId = String(msg.oppClientId || "");
			const oppTok = Number(msg.oppTokenIndex);
			const targetOpp = room.players.find((p) => p.clientId === oppClientId && !p.eliminated);
			if (!targetOpp) return;
			if (myTok < 0 || myTok > 3 || oppTok < 0 || oppTok > 3) return;
			if (actor.tokens[myTok] < 0 || actor.tokens[myTok] > 50) return;
			if (targetOpp.tokens[oppTok] < 0 || targetOpp.tokens[oppTok] > 50) return;

			const tmp = actor.tokens[myTok];
			actor.tokens[myTok] = targetOpp.tokens[oppTok];
			targetOpp.tokens[oppTok] = tmp;
			actor.swapTokens = Math.max(0, actor.swapTokens - 1);

			broadcastRoom(room, "swap_used", {
				clientId: actor.clientId,
				myTokenIndex: myTok,
				oppClientId,
				oppTokenIndex: oppTok
			});
			return;
		}

		if (type === "toggle_auto_mode") {
			const enable = Boolean(msg.enabled);
			if (enable && !actor.autoEnabled) {
				if (actor.coins < AUTO_MODE_COST) {
					sendJson(ws, { type: "error", message: "Need 5000 coins for Auto Mode" });
					return;
				}
				actor.coins -= AUTO_MODE_COST;
			}
			actor.autoEnabled = enable;
			broadcastRoom(room, "auto_mode_updated", {
				clientId: actor.clientId,
				autoEnabled: actor.autoEnabled,
				coins: actor.coins
			});
			return;
		}

		if (type === "send_emoji") {
			if (actor.coins < EMOJI_COST) {
				sendJson(ws, { type: "error", message: "Need 50 coins to send Emoji" });
				return;
			}
			actor.coins -= EMOJI_COST;
			broadcastRoom(room, "emoji_sent", {
				fromClientId: actor.clientId,
				fromName: actor.name,
				emoji: String(msg.emoji || "😄").slice(0, 8),
				coins: actor.coins
			});
			return;
		}

		if (type === "send_message") {
			const isLiveChat = Boolean(msg.isLiveChat);
			if (isLiveChat) {
				if (actor.coins < LIVE_CHAT_COST) {
					sendJson(ws, { type: "error", message: "Need 500 coins for Live Chat" });
					return;
				}
				actor.coins -= LIVE_CHAT_COST;
			}
			broadcastRoom(room, "chat_message", {
				fromClientId: actor.clientId,
				fromName: actor.name,
				text: String(msg.text || "").slice(0, 120),
				isLiveChat,
				coins: actor.coins
			});
			return;
		}

		if (type === "leave_match") {
			handlePlayerExitOrEliminate(room, actor, "left");
			clientMeta.roomId = null;
		}
	});

	ws.on("close", () => {
		const meta = clients.get(connId);
		if (meta && meta.roomId && meta.clientId) {
			const room = rooms.get(meta.roomId);
			if (room) {
				const p = room.players.find((pl) => pl.clientId === meta.clientId);
				if (p) {
					handlePlayerExitOrEliminate(room, p, "left");
				}
			}
		}
		clients.delete(connId);
	});
});

server.listen(PORT, "0.0.0.0", () => {
	console.log(`Ludo server listening on port ${PORT}`);
});
