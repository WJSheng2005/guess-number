import { DurableObject } from "cloudflare:workers";

const VALID_MODES = new Set(["versus", "race", "coop"]);
const VALID_LENGTHS = new Set([3, 4, 5, 6]);
const ROOM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours of inactivity

function generateSecret(length) {
  const firstPool = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
  const firstDigit = firstPool[Math.floor(Math.random() * firstPool.length)];
  const restPool = ["0", ...firstPool.filter((d) => d !== firstDigit)];
  const out = [firstDigit];
  for (let i = 1; i < length; i++) {
    out.push(restPool.splice(Math.floor(Math.random() * restPool.length), 1)[0]);
  }
  return out.join("");
}

function validateNumber(value, length) {
  if (typeof value !== "string" || value.length !== length) {
    return `请输入完整的 ${length} 位数字`;
  }
  if (!/^\d+$/.test(value)) {
    return "只能包含数字 0–9";
  }
  if (value[0] === "0") {
    return "首位不能是 0";
  }
  if (new Set(value.split("")).size !== length) {
    return "各位数字不能重复";
  }
  return null;
}

function evaluateGuess(secret, guess) {
  let exactMatches = 0;
  let digitMatches = 0;
  for (let i = 0; i < secret.length; i++) {
    if (guess[i] === secret[i]) exactMatches++;
    if (secret.includes(guess[i])) digitMatches++;
  }
  return { digitMatches, exactMatches };
}

function sanitizeName(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().slice(0, 12);
  return trimmed || fallback;
}

function generateRoomCode() {
  return String(1000 + Math.floor(Math.random() * 9000));
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );
  }

  async loadRoom() {
    return (await this.ctx.storage.get("room")) || null;
  }

  async saveRoom(room) {
    room.updatedAt = Date.now();
    await this.ctx.storage.put("room", room);
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
  }

  async alarm() {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
      return;
    }
    await this.ctx.storage.delete("room");
  }

  getOnlineSlots(excludeWs = null) {
    const online = { p1: false, p2: false };
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      try {
        const meta = ws.deserializeAttachment();
        if (meta && (meta.slot === "p1" || meta.slot === "p2")) {
          online[meta.slot] = true;
        }
      } catch (_) {}
    }
    return online;
  }

  buildClientState(room, mySlot, online) {
    const otherSlot = mySlot === "p1" ? "p2" : "p1";
    const me = room.players[mySlot];
    const opp = room.players[otherSlot];
    const revealed = room.phase === "finished";

    let oppGuessesView = [];
    if (opp) {
      if (room.config.mode === "race" && !revealed) {
        // In Race mode, never leak opponent's guessed digits before round ends
        oppGuessesView = opp.guesses.map((g) => ({
          attempt: g.attempt,
          digitMatches: g.digitMatches,
          exactMatches: g.exactMatches,
          at: g.at
        }));
      } else {
        oppGuessesView = opp.guesses;
      }
    }

    let oppBest = null;
    if (opp && opp.guesses.length > 0) {
      let bestExact = -1;
      let bestDigit = -1;
      for (const g of opp.guesses) {
        if (
          g.exactMatches > bestExact ||
          (g.exactMatches === bestExact && g.digitMatches > bestDigit)
        ) {
          bestExact = g.exactMatches;
          bestDigit = g.digitMatches;
        }
      }
      oppBest = { digitMatches: bestDigit, exactMatches: bestExact };
    }

    return {
      code: room.code,
      config: room.config,
      phase: room.phase,
      round: room.round,
      startedAt: room.startedAt,
      finishedAt: room.finishedAt,
      serverNow: Date.now(),
      mySlot,
      isHost: mySlot === "p1",
      turn: room.turn,
      pendingEqualizer: room.pendingEqualizer,
      winner: room.winner,
      winReason: room.winReason,
      scores: room.scores,
      systemSecret: revealed ? room.systemSecret : null,
      me: me
        ? {
            slot: mySlot,
            name: me.name,
            online: online[mySlot],
            secret: me.secret,
            secretLocked: me.secretLocked,
            voiceJoined: Boolean(me.voiceJoined),
            micMuted: Boolean(me.micMuted),
            guesses: me.guesses
          }
        : null,
      opponent: opp
        ? {
            slot: otherSlot,
            name: opp.name,
            online: online[otherSlot],
            secret: revealed ? opp.secret : null,
            secretLocked: opp.secretLocked,
            voiceJoined: Boolean(opp.voiceJoined),
            micMuted: Boolean(opp.micMuted),
            guessCount: opp.guesses.length,
            best: oppBest,
            guesses: oppGuessesView
          }
        : null,
      coopGuesses: room.coopGuesses,
      messages: room.messages || []
    };
  }

  broadcastState(room, eventNotice = null, excludeWs = null) {
    const online = this.getOnlineSlots(excludeWs);
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      let meta = null;
      try {
        meta = ws.deserializeAttachment();
      } catch (_) {}
      if (!meta || (meta.slot !== "p1" && meta.slot !== "p2")) continue;
      if (!room.players[meta.slot]) continue;

      const payload = {
        type: "state",
        state: this.buildClientState(room, meta.slot, online)
      };
      if (eventNotice) {
        payload.notice = eventNotice;
      }
      try {
        ws.send(JSON.stringify(payload));
      } catch (_) {}
    }
  }

  sendTo(ws, obj) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }

  sendToSlot(targetSlot, obj, excludeWs = null) {
    for (const sock of this.ctx.getWebSockets()) {
      if (excludeWs && sock === excludeWs) continue;
      try {
        const m = sock.deserializeAttachment();
        if (m && m.slot === targetSlot) {
          this.sendTo(sock, obj);
        }
      } catch (_) {}
    }
  }

  broadcastAll(obj, excludeWs = null) {
    for (const sock of this.ctx.getWebSockets()) {
      if (excludeWs && sock === excludeWs) continue;
      this.sendTo(sock, obj);
    }
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Check room status before joining
    if (url.pathname === "/info") {
      const room = await this.loadRoom();
      if (!room) {
        return jsonResponse({ exists: false });
      }
      const playerCount = (room.players.p1 ? 1 : 0) + (room.players.p2 ? 1 : 0);
      return jsonResponse({
        exists: true,
        code: room.code,
        phase: room.phase,
        mode: room.config.mode,
        length: room.config.length,
        playerCount
      });
    }

    // Initialize a brand-new room
    if (url.pathname === "/init" && request.method === "POST") {
      const existing = await this.loadRoom();
      const online = this.getOnlineSlots();
      const isBusy =
        existing &&
        (online.p1 || online.p2 || Date.now() - existing.updatedAt < 10 * 60 * 1000);
      if (isBusy) {
        return jsonResponse({ error: "room_exists" }, 409);
      }

      const body = await request.json().catch(() => ({}));
      const mode = VALID_MODES.has(body.mode) ? body.mode : "versus";
      const length = VALID_LENGTHS.has(Number(body.length)) ? Number(body.length) : 4;
      const turnBased = Boolean(body.turnBased);
      const playerId = typeof body.playerId === "string" && body.playerId.trim()
        ? body.playerId.trim().slice(0, 64)
        : crypto.randomUUID();
      const hostName = sanitizeName(body.name, "玩家A");

      const room = {
        code: String(body.code || "0000"),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        config: { mode, length, turnBased },
        phase: "lobby",
        round: 0,
        startedAt: null,
        finishedAt: null,
        systemSecret: null,
        turn: "p1",
        pendingEqualizer: null,
        winner: null,
        winReason: null,
        players: {
          p1: {
            id: playerId,
            name: hostName,
            secret: null,
            secretLocked: false,
            voiceJoined: false,
            micMuted: false,
            guesses: []
          },
          p2: null
        },
        coopGuesses: [],
        messages: [],
        scores: { p1: 0, p2: 0, coopWins: 0, draws: 0 }
      };

      await this.saveRoom(room);
      return jsonResponse({ ok: true, code: room.code });
    }

    // WebSocket connection
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }

      const room = await this.loadRoom();
      if (!room) {
        return jsonResponse({ error: "房间不存在或已过期" }, 404);
      }

      const playerId = (url.searchParams.get("playerId") || "").trim().slice(0, 64);
      if (!playerId) {
        return jsonResponse({ error: "缺少玩家标识" }, 400);
      }
      const rawName = url.searchParams.get("name") || "";

      let slot = null;
      if (room.players.p1 && room.players.p1.id === playerId) {
        slot = "p1";
        if (rawName.trim()) room.players.p1.name = sanitizeName(rawName, room.players.p1.name);
      } else if (room.players.p2 && room.players.p2.id === playerId) {
        slot = "p2";
        if (rawName.trim()) room.players.p2.name = sanitizeName(rawName, room.players.p2.name);
      } else if (!room.players.p2) {
        slot = "p2";
        const defaultName =
          room.players.p1 && room.players.p1.name === "玩家B" ? "玩家A" : "玩家B";
        room.players.p2 = {
          id: playerId,
          name: sanitizeName(rawName, defaultName),
          secret: null,
          secretLocked: false,
          voiceJoined: false,
          micMuted: false,
          guesses: []
        };
      } else {
        return jsonResponse({ error: "房间已满（2/2）" }, 403);
      }

      // Close stale sockets for the same player slot (e.g. phone reconnect)
      for (const existingWs of this.ctx.getWebSockets()) {
        try {
          const meta = existingWs.deserializeAttachment();
          if (meta && meta.slot === slot) {
            existingWs.close(1000, "replaced");
          }
        } catch (_) {}
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({
        slot,
        playerId,
        lastNudgeAt: 0
      });

      await this.saveRoom(room);
      this.broadcastState(room, `${room.players[slot].name} 已进入房间`);

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws, rawMessage) {
    if (typeof rawMessage !== "string") return;
    if (rawMessage === "ping") {
      try { ws.send("pong"); } catch (_) {}
      return;
    }

    let msg;
    try {
      msg = JSON.parse(rawMessage);
    } catch (_) {
      return;
    }

    const meta = ws.deserializeAttachment();
    if (!meta || (meta.slot !== "p1" && meta.slot !== "p2")) return;
    const slot = meta.slot;
    const otherSlot = slot === "p1" ? "p2" : "p1";

    const room = await this.loadRoom();
    if (!room || !room.players[slot]) {
      this.sendTo(ws, { type: "error", message: "房间已关闭" });
      return;
    }

    const player = room.players[slot];
    const other = room.players[otherSlot];

    switch (msg.type) {
      case "update_name": {
        const fallback = slot === "p1" ? "玩家A" : "玩家B";
        player.name = sanitizeName(msg.name, fallback);
        await this.saveRoom(room);
        this.broadcastState(room);
        break;
      }

      case "update_config": {
        if (slot !== "p1") {
          this.sendTo(ws, { type: "error", message: "只有房主可以修改房间规则" });
          return;
        }
        if (room.phase !== "lobby" && room.phase !== "finished") {
          this.sendTo(ws, { type: "error", message: "对局进行中无法修改规则" });
          return;
        }
        if (VALID_MODES.has(msg.mode)) room.config.mode = msg.mode;
        if (VALID_LENGTHS.has(Number(msg.length))) room.config.length = Number(msg.length);
        if (typeof msg.turnBased === "boolean") room.config.turnBased = msg.turnBased;
        await this.saveRoom(room);
        this.broadcastState(room);
        break;
      }

      case "start_round": {
        if (slot !== "p1") {
          this.sendTo(ws, { type: "error", message: "请等待房主开始对局" });
          return;
        }
        if (!room.players.p2) {
          this.sendTo(ws, { type: "error", message: "请先等另一位玩家加入房间" });
          return;
        }
        if (room.phase !== "lobby" && room.phase !== "finished") return;

        room.round += 1;
        room.winner = null;
        room.winReason = null;
        room.pendingEqualizer = null;
        room.finishedAt = null;
        room.coopGuesses = [];
        room.players.p1.secret = null;
        room.players.p1.secretLocked = false;
        room.players.p1.guesses = [];
        room.players.p2.secret = null;
        room.players.p2.secretLocked = false;
        room.players.p2.guesses = [];

        if (room.config.mode === "versus") {
          room.systemSecret = null;
          room.phase = "setup";
          room.startedAt = null;
          room.turn = room.round % 2 === 1 ? "p1" : "p2";
          await this.saveRoom(room);
          this.broadcastState(room, "第 " + room.round + " 局开始：请各自秘密设定谜底");
        } else {
          room.systemSecret = generateSecret(room.config.length);
          room.phase = "playing";
          room.startedAt = Date.now();
          room.turn = "p1";
          await this.saveRoom(room);
          const modeLabel = room.config.mode === "race" ? "同题竞速" : "双人协作";
          this.broadcastState(room, `第 ${room.round} 局（${modeLabel}）开始！`);
        }
        break;
      }

      case "set_secret": {
        if (room.phase !== "setup" || room.config.mode !== "versus") return;
        const secret = String(msg.secret || "");
        const err = validateNumber(secret, room.config.length);
        if (err) {
          this.sendTo(ws, { type: "error", message: err });
          return;
        }
        player.secret = secret;
        player.secretLocked = true;

        if (room.players.p1.secretLocked && room.players.p2 && room.players.p2.secretLocked) {
          room.phase = "playing";
          room.startedAt = Date.now();
          await this.saveRoom(room);
          this.broadcastState(room, "双方谜底均已锁定，正式开猜！");
        } else {
          await this.saveRoom(room);
          this.broadcastState(room, `${player.name} 已锁定谜底`);
        }
        break;
      }

      case "unlock_secret": {
        if (room.phase !== "setup" || room.config.mode !== "versus") return;
        player.secret = null;
        player.secretLocked = false;
        await this.saveRoom(room);
        this.broadcastState(room);
        break;
      }

      case "submit_guess": {
        if (room.phase !== "playing") return;
        const guess = String(msg.guess || "");
        const err = validateNumber(guess, room.config.length);
        if (err) {
          this.sendTo(ws, { type: "error", message: err });
          return;
        }

        const now = Date.now();
        const mode = room.config.mode;

        if (mode === "coop") {
          if (room.coopGuesses.some((g) => g.guess === guess)) {
            this.sendTo(ws, { type: "error", message: `已经猜过 ${guess} 了，换一个试试` });
            return;
          }
          const { digitMatches, exactMatches } = evaluateGuess(room.systemSecret, guess);
          const entry = {
            attempt: room.coopGuesses.length + 1,
            by: slot,
            byName: player.name,
            guess,
            digitMatches,
            exactMatches,
            at: now
          };
          room.coopGuesses.unshift(entry);

          if (exactMatches === room.config.length) {
            room.phase = "finished";
            room.finishedAt = now;
            room.winner = "coop";
            room.scores.coopWins += 1;
            room.winReason = `${player.name} 完成了最后一击，共猜 ${room.coopGuesses.length} 次！`;
            await this.saveRoom(room);
            this.broadcastState(room, "合作破译成功！");
          } else {
            await this.saveRoom(room);
            this.broadcastState(room);
          }
          return;
        }

        if (mode === "race") {
          if (player.guesses.some((g) => g.guess === guess)) {
            this.sendTo(ws, { type: "error", message: `你已经猜过 ${guess} 了` });
            return;
          }
          const { digitMatches, exactMatches } = evaluateGuess(room.systemSecret, guess);
          player.guesses.unshift({
            attempt: player.guesses.length + 1,
            guess,
            digitMatches,
            exactMatches,
            at: now
          });

          if (exactMatches === room.config.length) {
            room.phase = "finished";
            room.finishedAt = now;
            room.winner = slot;
            room.scores[slot] += 1;
            room.winReason = `${player.name} 用 ${player.guesses.length} 次率先破译！`;
            await this.saveRoom(room);
            this.broadcastState(room, `${player.name} 率先猜中了谜底！`);
          } else {
            await this.saveRoom(room);
            this.broadcastState(room);
          }
          return;
        }

        if (mode === "versus") {
          if (!other || !other.secret) return;
          if (room.config.turnBased && room.turn !== slot) {
            this.sendTo(ws, { type: "error", message: `现在轮到 ${other.name} 猜测` });
            return;
          }
          if (player.guesses.some((g) => g.guess === guess)) {
            this.sendTo(ws, { type: "error", message: `你已经猜过 ${guess} 了` });
            return;
          }

          const { digitMatches, exactMatches } = evaluateGuess(other.secret, guess);
          player.guesses.unshift({
            attempt: player.guesses.length + 1,
            guess,
            digitMatches,
            exactMatches,
            at: now
          });

          if (!room.config.turnBased) {
            if (exactMatches === room.config.length) {
              room.phase = "finished";
              room.finishedAt = now;
              room.winner = slot;
              room.scores[slot] += 1;
              room.winReason = `${player.name} 用 ${player.guesses.length} 次率先猜出对方数字！`;
              await this.saveRoom(room);
              this.broadcastState(room, `${player.name} 获胜！`);
            } else {
              await this.saveRoom(room);
              this.broadcastState(room);
            }
            return;
          }

          // Turn-based fair rules
          if (room.pendingEqualizer === slot) {
            room.pendingEqualizer = null;
            room.phase = "finished";
            room.finishedAt = now;
            if (exactMatches === room.config.length) {
              room.winner = "draw";
              room.scores.draws += 1;
              room.winReason = `双方同在第 ${player.guesses.length} 回合破译，精彩平局！`;
              await this.saveRoom(room);
              this.broadcastState(room, "双方同回合破译，平局！");
            } else {
              room.winner = otherSlot;
              room.scores[otherSlot] += 1;
              room.winReason = `${other.name} 在第 ${other.guesses.length} 回合率先破译获胜！`;
              await this.saveRoom(room);
              this.broadcastState(room, `${other.name} 获胜！`);
            }
            return;
          }

          if (exactMatches === room.config.length) {
            if (other.guesses.length < player.guesses.length) {
              // First mover solved first; grant second mover one final shot to tie
              room.pendingEqualizer = otherSlot;
              room.turn = otherSlot;
              await this.saveRoom(room);
              this.broadcastState(
                room,
                `${player.name} 已破译！${other.name} 获得最后一次追平机会`
              );
            } else {
              room.phase = "finished";
              room.finishedAt = now;
              room.winner = slot;
              room.scores[slot] += 1;
              room.winReason = `${player.name} 用 ${player.guesses.length} 回合破译获胜！`;
              await this.saveRoom(room);
              this.broadcastState(room, `${player.name} 获胜！`);
            }
          } else {
            room.turn = otherSlot;
            await this.saveRoom(room);
            this.broadcastState(room);
          }
        }
        break;
      }

      case "give_up": {
        if (room.phase !== "playing") return;
        room.phase = "finished";
        room.finishedAt = Date.now();
        room.pendingEqualizer = null;
        if (room.config.mode === "coop") {
          room.winner = null;
          room.winReason = `${player.name} 选择提前揭晓谜底`;
        } else {
          room.winner = otherSlot;
          if (other) room.scores[otherSlot] += 1;
          room.winReason = `${player.name} 认输，本局 ${other ? other.name : "对手"} 获胜`;
        }
        await this.saveRoom(room);
        this.broadcastState(room, room.winReason);
        break;
      }

      case "nudge": {
        const now = Date.now();
        if (now - (meta.lastNudgeAt || 0) < 3000) return;
        meta.lastNudgeAt = now;
        ws.serializeAttachment(meta);
        const text = typeof msg.text === "string" && msg.text.trim()
          ? msg.text.trim().slice(0, 20)
          : "快猜呀！";
        for (const sock of this.ctx.getWebSockets()) {
          try {
            const m = sock.deserializeAttachment();
            if (m && m.slot === otherSlot) {
              this.sendTo(sock, {
                type: "nudge",
                fromName: player.name,
                text
              });
            }
          } catch (_) {}
        }
        break;
      }

      case "chat_send": {
        const now = Date.now();
        if (now - (meta.lastChatAt || 0) < 350) return;
        const rawText = typeof msg.text === "string" ? msg.text.trim() : "";
        if (!rawText) return;
        meta.lastChatAt = now;
        ws.serializeAttachment(meta);

        if (!Array.isArray(room.messages)) room.messages = [];
        const entry = {
          id: `${now}_${Math.random().toString(36).slice(2, 6)}`,
          by: slot,
          byName: player.name,
          text: rawText.slice(0, 120),
          at: now
        };
        room.messages.push(entry);
        if (room.messages.length > 50) {
          room.messages = room.messages.slice(-50);
        }
        await this.saveRoom(room);
        this.broadcastAll({ type: "chat", message: entry });
        break;
      }

      case "voice_join": {
        player.voiceJoined = true;
        player.micMuted = Boolean(msg.micMuted);
        await this.saveRoom(room);
        const label = player.micMuted ? `${player.name} 加入了语音收听` : `${player.name} 开启了语音`;
        this.broadcastState(room, label);
        this.sendToSlot(otherSlot, { type: "rtc_peer_joined", slot, micMuted: player.micMuted }, ws);
        break;
      }

      case "voice_state": {
        player.voiceJoined = true;
        player.micMuted = Boolean(msg.micMuted);
        await this.saveRoom(room);
        this.broadcastState(room);
        break;
      }

      case "voice_leave": {
        const wasIn = Boolean(player.voiceJoined);
        player.voiceJoined = false;
        player.micMuted = false;
        await this.saveRoom(room);
        if (wasIn) {
          this.sendToSlot(otherSlot, { type: "rtc_peer_left", slot }, ws);
          this.broadcastState(room, `${player.name} 关闭了语音`);
        }
        break;
      }

      case "rtc_signal": {
        if (!msg.payload || typeof msg.payload !== "object") return;
        const raw = JSON.stringify(msg.payload);
        if (raw.length > 32768) return;
        this.sendToSlot(otherSlot, {
          type: "rtc_signal",
          from: slot,
          payload: msg.payload
        }, ws);
        break;
      }

      case "leave_room": {
        if (player.voiceJoined) {
          player.voiceJoined = false;
          player.micMuted = false;
          this.sendToSlot(otherSlot, { type: "rtc_peer_left", slot }, ws);
        }
        if (slot === "p2" && (room.phase === "lobby" || room.phase === "finished")) {
          const leftName = player.name;
          room.players.p2 = null;
          room.phase = "lobby";
          await this.saveRoom(room);
          this.broadcastState(room, `${leftName} 离开了房间`, ws);
          try {
            ws.close(1000, "left");
          } catch (_) {}
        } else if (slot === "p1" && (room.phase === "lobby" || room.phase === "finished")) {
          if (room.players.p2) {
            const leftName = player.name;
            room.players.p1 = room.players.p2;
            room.players.p2 = null;
            room.phase = "lobby";
            for (const sock of this.ctx.getWebSockets()) {
              if (sock === ws) continue;
              try {
                const m = sock.deserializeAttachment();
                if (m && m.slot === "p2") {
                  sock.serializeAttachment({ ...m, slot: "p1" });
                }
              } catch (_) {}
            }
            await this.saveRoom(room);
            this.broadcastState(
              room,
              `${leftName} 离开，${room.players.p1.name} 已成为新房主`,
              ws
            );
          } else {
            await this.ctx.storage.delete("room");
          }
          try {
            ws.close(1000, "left");
          } catch (_) {}
        } else {
          this.broadcastState(room, `${player.name} 暂时离开了房间`, ws);
          try {
            ws.close(1000, "left");
          } catch (_) {}
        }
        break;
      }
    }
  }

  async handleDisconnect(ws) {
    let meta = null;
    try {
      meta = ws.deserializeAttachment();
    } catch (_) {}
    try {
      ws.close();
    } catch (_) {}
    const room = await this.loadRoom();
    if (!room) return;

    if (meta && (meta.slot === "p1" || meta.slot === "p2")) {
      const online = this.getOnlineSlots(ws);
      const p = room.players[meta.slot];
      if (p && !online[meta.slot] && p.voiceJoined) {
        p.voiceJoined = false;
        p.micMuted = false;
        await this.saveRoom(room);
        const otherSlot = meta.slot === "p1" ? "p2" : "p1";
        this.sendToSlot(otherSlot, { type: "rtc_peer_left", slot: meta.slot }, ws);
      }
    }
    this.broadcastState(room, null, ws);
  }

  async webSocketClose(ws) {
    await this.handleDisconnect(ws);
  }

  async webSocketError(ws) {
    await this.handleDisconnect(ws);
  }
}

const DEFAULT_ICE_SERVERS = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.qq.com:3478", "stun:stun.miwifi.com:3478", "stun:stun.l.google.com:19302"] }
];

async function getIceServers(env) {
  if (env && env.CF_TURN_TOKEN_ID && env.CF_TURN_API_TOKEN) {
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_TOKEN_ID}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
            "content-type": "application/json"
          },
          body: JSON.stringify({ ttl: 86400 })
        }
      );
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          return [...data.iceServers, ...DEFAULT_ICE_SERVERS];
        }
      }
    } catch (_) {}
  }
  return DEFAULT_ICE_SERVERS;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return jsonResponse({ ok: true, realtime: true, voice: true, chat: true });
    }

    if (url.pathname === "/api/ice" && request.method === "GET") {
      const iceServers = await getIceServers(env);
      return jsonResponse({ iceServers });
    }

    if (url.pathname === "/api/rooms" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      for (let attempt = 0; attempt < 12; attempt++) {
        const code = generateRoomCode();
        const id = env.GAME_ROOMS.idFromName(code);
        const stub = env.GAME_ROOMS.get(id);
        const initRes = await stub.fetch("https://room.internal/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, code })
        });
        if (initRes.status === 200) {
          return jsonResponse({ ok: true, code });
        }
      }
      return jsonResponse({ error: "当前房间繁忙，请稍后再试" }, 503);
    }

    const infoMatch = url.pathname.match(/^\/api\/room\/(\d{4})\/info$/);
    if (infoMatch && request.method === "GET") {
      const code = infoMatch[1];
      const id = env.GAME_ROOMS.idFromName(code);
      const stub = env.GAME_ROOMS.get(id);
      return stub.fetch("https://room.internal/info");
    }

    const wsMatch = url.pathname.match(/^\/api\/room\/(\d{4})\/ws$/);
    if (wsMatch) {
      const code = wsMatch[1];
      const id = env.GAME_ROOMS.idFromName(code);
      const stub = env.GAME_ROOMS.get(id);
      const forwardUrl = new URL("https://room.internal/ws");
      forwardUrl.search = url.search;
      return stub.fetch(new Request(forwardUrl.toString(), request));
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not found", { status: 404 });
  }
};
