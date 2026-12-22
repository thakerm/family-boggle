// Family Boggle Multiplayer Room Manager + WebRTC Video Signaling
// Handles private rooms, teams of 2, Standard (4x4) & Big Boggle (5x5),
// 20-second reshuffle voting, Pencil & Paper + Touch/Text submissions,
// built-in dictionary & non-crossing path verification, -0.5 & -0.25 rules,
// and WebRTC peer-to-peer video chat signaling.

import crypto from 'node:crypto';
import {
  DEFAULT_RULES,
  DEFAULT_TEAMS,
  generateBoard,
  normalizeWord,
  findWordPath,
  computeRoundScores,
  roundScore,
  formatScore,
} from '../shared/boggle.js';

const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 24 * 60 * 60 * 1000; // Expire inactive rooms after 24 hours

function sanitizeText(str, maxLen = 160) {
  return String(str ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, maxLen);
}

function sanitizeRoomCode(code) {
  return String(code ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, 12);
}

function generateRoomCode(existing) {
  for (let i = 0; i < 50; i++) {
    let code = '';
    const bytes = crypto.randomBytes(4);
    for (let j = 0; j < 4; j++) {
      code += ROOM_CODE_CHARS[bytes[j] % ROOM_CODE_CHARS.length];
    }
    if (!existing.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeRules(input, current = DEFAULT_RULES) {
  if (!input || typeof input !== 'object') return structuredClone(current);
  const next = structuredClone(current);
  if (input.boardType === 'standard' || input.boardType === 'big') next.boardType = input.boardType;
  if (input.timerSeconds !== undefined) next.timerSeconds = Math.round(clampNum(input.timerSeconds, 30, 600, next.timerSeconds));
  if (input.minWordLength !== undefined) next.minWordLength = Math.round(clampNum(input.minWordLength, 3, 7, next.minWordLength));
  if (input.allowCrossing !== undefined) next.allowCrossing = Boolean(input.allowCrossing);
  if (input.reshuffleWindowSeconds !== undefined) {
    next.reshuffleWindowSeconds = Math.round(clampNum(input.reshuffleWindowSeconds, 0, 60, next.reshuffleWindowSeconds));
  }
  if (input.scoringMode === 'linear' || input.scoringMode === 'classic') next.scoringMode = input.scoringMode;
  if (input.duplicateMissPenalty !== undefined) {
    next.duplicateMissPenalty = roundScore(clampNum(input.duplicateMissPenalty, -5, 0, next.duplicateMissPenalty));
  }
  if (input.invalidChallengePenalty !== undefined) {
    next.invalidChallengePenalty = roundScore(clampNum(input.invalidChallengePenalty, -5, 0, next.invalidChallengePenalty));
  }
  if (input.checkDictLive !== undefined) next.checkDictLive = Boolean(input.checkDictLive);
  if (input.allowPlayerPhotoScan !== undefined) next.allowPlayerPhotoScan = Boolean(input.allowPlayerPhotoScan);
  return next;
}

export class BoggleRoomManager {
  constructor({ dictionary, scoreStore, serverPasscode = '', maxRooms = 20, roomTtlMs = ROOM_TTL_MS } = {}) {
    this.dictionary = dictionary;
    this.scoreStore = scoreStore;
    this.serverPasscode = sanitizeText(serverPasscode, 64);
    this.maxRooms = Math.max(1, Number(maxRooms) || 20);
    this.roomTtlMs = Math.max(1000, Number(roomTtlMs) || ROOM_TTL_MS);
    this.rooms = new Map();
    this.clientToRoom = new Map();
    this.failedAuthByIp = new Map();

    // Periodically sweep rooms older than 24h of inactivity
    this._expiryInterval = setInterval(() => this.pruneExpiredRooms(), 5 * 60_000);
    this._expiryInterval.unref?.();
  }

  pruneExpiredRooms(now = Date.now()) {
    let removed = 0;
    for (const [code, room] of this.rooms.entries()) {
      if (room.clients.size === 0 && now - room.lastActivityAt >= this.roomTtlMs) {
        this._clearTimers(room);
        this.rooms.delete(code);
        removed++;
      } else if (now - room.createdAt >= this.roomTtlMs && room.phase !== 'playing' && now - room.lastActivityAt >= this.roomTtlMs) {
        this._clearTimers(room);
        this.rooms.delete(code);
        removed++;
      }
    }
    return removed;
  }

  getStats() {
    this.pruneExpiredRooms();
    let players = 0;
    for (const r of this.rooms.values()) players += r.clients.size;
    return {
      rooms: this.rooms.size,
      players,
      dictionaryWords: this.dictionary ? this.dictionary.size : 0,
    };
  }

  listPublicRooms() {
    this.pruneExpiredRooms();
    const now = Date.now();
    const out = [];
    for (const r of this.rooms.values()) {
      if (r.isPrivate) continue;
      out.push({
        code: r.code,
        name: r.name,
        playerCount: r.clients.size,
        playerNames: Array.from(r.clients.values()).map((c) => c.nickname).slice(0, 8),
        phase: r.phase,
        roundNumber: r.roundNumber,
        boardType: r.rules.boardType,
        hasPasscode: Boolean(r.passcode),
        createdAt: r.createdAt,
        lastActivityAt: r.lastActivityAt,
        expiresAt: r.lastActivityAt + this.roomTtlMs,
        ageMinutes: Math.max(0, Math.floor((now - r.createdAt) / 60_000)),
      });
    }
    return out.sort((a, b) => b.playerCount - a.playerCount || b.lastActivityAt - a.lastActivityAt);
  }

  _checkAuthLockout(ip) {
    const entry = this.failedAuthByIp.get(ip);
    if (!entry) return false;
    if (Date.now() > entry.resetAt) {
      this.failedAuthByIp.delete(ip);
      return false;
    }
    return entry.count >= 10;
  }

  _recordAuthFailure(ip) {
    const now = Date.now();
    const entry = this.failedAuthByIp.get(ip);
    if (!entry || now > entry.resetAt) {
      this.failedAuthByIp.set(ip, { count: 1, resetAt: now + 10 * 60_000 });
    } else {
      entry.count += 1;
    }
  }

  _clearAuthFailure(ip) {
    this.failedAuthByIp.delete(ip);
  }

  createRoom({ name, code, passcode = '', isPrivate = false, boardType = 'big' } = {}) {
    this.pruneExpiredRooms();
    let roomCode = sanitizeRoomCode(code);
    if (!roomCode || this.rooms.has(roomCode)) {
      roomCode = generateRoomCode(this.rooms);
    }
    const now = Date.now();
    const rules = sanitizeRules({ boardType }, DEFAULT_RULES);
    const room = {
      code: roomCode,
      name: sanitizeText(name || `Boggle ${roomCode}`, 32) || `Boggle ${roomCode}`,
      passcode: sanitizeText(passcode, 32),
      isPrivate: Boolean(isPrivate),
      createdAt: now,
      lastActivityAt: now,
      rules,
      teams: structuredClone(DEFAULT_TEAMS),
      clients: new Map(), // clientId -> clientObj
      hostId: null,
      phase: 'lobby', // 'lobby' | 'playing' | 'review'
      roundNumber: 0,
      board: null, // { size, boardType, letters, rotations }
      roundStartedAt: null,
      endsAt: null,
      reshuffleEndsAt: null,
      reshuffleVotes: new Set(), // Set<clientId>
      reshuffleCount: 0,
      submissions: [], // [{ id, playerId, word, validInDict, onBoard, path, challenged }]
      manualEntries: [], // [{ id, playerId, teamId, word, delta, note }]
      roundCommitted: false,
      matchPlayerTotals: new Map(), // clientId -> cumulative match pts
      matchTeamTotals: new Map(),   // teamId -> cumulative match pts
      missedBoardWords: [],         // top valid words on board revealed during review
      challengeLog: [],
      chatHistory: [],
      aiCallCount: 0,
      roundTimer: null,
      reshuffleTimer: null,
      cleanupTimer: null,
    };
    this.rooms.set(roomCode, room);
    return room;
  }

  send(ws, payload) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(payload));
    }
  }

  broadcast(room, payload, excludeClientId = null) {
    const raw = JSON.stringify(payload);
    for (const c of room.clients.values()) {
      if (excludeClientId && c.id === excludeClientId) continue;
      if (c.ws.readyState === 1) c.ws.send(raw);
    }
  }

  _pickDefaultTeamId(room) {
    // Auto-assign into Teams 1, 2, 3 (teams of 2) cleanly!
    const counts = new Map(room.teams.map((t) => [t.id, 0]));
    for (const c of room.clients.values()) {
      if (c.teamId && counts.has(c.teamId)) {
        counts.set(c.teamId, counts.get(c.teamId) + 1);
      }
    }
    // Prefer first team with < 2 players (Team 1 -> Team 2 -> Team 3 -> Team 4)
    for (const t of room.teams) {
      if ((counts.get(t.id) || 0) < 2) return t.id;
    }
    // Otherwise pick least-populated team
    let best = room.teams[0].id;
    let bestCount = Infinity;
    for (const t of room.teams) {
      const cnt = counts.get(t.id) || 0;
      if (cnt < bestCount) {
        bestCount = cnt;
        best = t.id;
      }
    }
    return best;
  }

  _computeCurrentRoundScore(room) {
    // Players' typed/traced word lists remain STRICTLY PRIVATE — never broadcast to other players!
    // Public scoreboard only exposes each player's numeric paper score, word count, and officially challenged words (-0.25).
    const players = Array.from(room.clients.values()).map((c) => {
      const ownSubs = room.submissions.filter((s) => s.playerId === c.id);
      return {
        id: c.id,
        nickname: c.nickname,
        teamId: c.teamId,
        roundScore: 0,
        paperScore: 0,
        challengePenaltyTotal: 0,
        wordCount: ownSubs.filter((s) => !s.onlyFromChallenge).length,
        challengedWords: ownSubs
          .filter((s) => s.challenged)
          .map((s) => ({
            id: s.id,
            word: s.word,
            valid: Boolean(s.challengeValid),
            validInDict: Boolean(s.validInDict),
            onBoard: Boolean(s.onBoard),
            reason: s.challengeReason || '',
            path: s.path,
          })),
        penalties: [],
      };
    });
    const playerMap = new Map(players.map((p) => [p.id, p]));

    const activeTeamIds = new Set(players.map((p) => p.teamId).filter(Boolean));
    const teams = room.teams
      .filter((t) => activeTeamIds.has(t.id))
      .map((t) => ({
        id: t.id,
        name: t.name,
        color: t.color,
        memberIds: players.filter((p) => p.teamId === t.id).map((p) => p.id),
        memberTotal: 0,
        teamPenaltyTotal: 0,
        teamPenalties: [],
        roundScore: 0,
      }));
    const teamMap = new Map(teams.map((t) => [t.id, t]));

    // Apply invalid challenge penalties (-0.25) on challenged words
    for (const s of room.submissions) {
      if (s.challenged && s.challengeValid === false && playerMap.has(s.playerId)) {
        const p = playerMap.get(s.playerId);
        const pen = roundScore(room.rules.invalidChallengePenalty ?? -0.25);
        p.challengePenaltyTotal = roundScore(p.challengePenaltyTotal + pen);
        p.roundScore = roundScore(p.roundScore + pen);
        p.penalties.push({
          delta: pen,
          word: s.word,
          reason: `Challenged invalid word (${s.challengeReason || 'invalid'})`,
        });
      }
    }

    // Apply manual paper sheet scores & team -0.5 miss adjustments
    for (const adj of room.manualEntries) {
      const delta = roundScore(adj.delta || 0);
      if (adj.playerId && playerMap.has(adj.playerId)) {
        const p = playerMap.get(adj.playerId);
        if (adj.isPaperSheet) p.paperScore = roundScore(p.paperScore + delta);
        p.roundScore = roundScore(p.roundScore + delta);
        if (!adj.isPaperSheet) {
          p.penalties.push({ delta, word: adj.word || '', reason: adj.note || 'Adjustment' });
        }
      } else if (adj.teamId && teamMap.has(adj.teamId)) {
        const t = teamMap.get(adj.teamId);
        t.teamPenaltyTotal = roundScore(t.teamPenaltyTotal + delta);
        t.teamPenalties.push({ delta, word: adj.word || '', reason: adj.note || 'Team -0.5 misses' });
      }
    }

    for (const t of teams) {
      let sum = 0;
      for (const pid of t.memberIds) {
        const p = playerMap.get(pid);
        if (p) sum = roundScore(sum + p.roundScore);
      }
      t.memberTotal = roundScore(sum);
      t.roundScore = roundScore(t.memberTotal + t.teamPenaltyTotal);
    }

    teams.sort((a, b) => b.roundScore - a.roundScore);
    return { players, teams };
  }

  serializeRoomState(room, forClientId = null) {
    const now = Date.now();
    const players = Array.from(room.clients.values()).map((c) => ({
      id: c.id,
      nickname: c.nickname,
      teamId: c.teamId,
      inputMode: c.inputMode,
      isHost: c.id === room.hostId,
      isSelf: c.id === forClientId,
      inVideo: c.inVideo,
      audioEnabled: c.audioEnabled,
      videoEnabled: c.videoEnabled,
      matchScore: roundScore(room.matchPlayerTotals.get(c.id) || 0),
      wordCount: room.submissions.filter((s) => s.playerId === c.id).length,
    }));

    const teams = room.teams.map((t) => ({
      ...t,
      matchScore: roundScore(room.matchTeamTotals.get(t.id) || 0),
      memberIds: players.filter((p) => p.teamId === t.id).map((p) => p.id),
    }));

    // Active teams participating in reshuffle voting
    const activeTeamIds = new Set(players.map((p) => p.teamId).filter(Boolean));
    const votedTeamIds = new Set();
    for (const cid of room.reshuffleVotes) {
      const c = room.clients.get(cid);
      if (c && c.teamId) votedTeamIds.add(c.teamId);
    }

    const reshuffleActive =
      room.phase === 'playing' &&
      room.reshuffleEndsAt != null &&
      now < room.reshuffleEndsAt;

    // During 'playing' and 'review', ONLY send the requesting player's OWN private word list (never others'!)
    const myWords =
      forClientId
        ? room.submissions
            .filter((s) => s.playerId === forClientId && !s.onlyFromChallenge)
            .map((s) => ({
              id: s.id,
              word: s.word,
              crossedOff: Boolean(s.crossedOff),
              challenged: Boolean(s.challenged),
              challengeValid: s.challenged ? Boolean(s.challengeValid) : null,
              challengeReason: s.challenged ? s.challengeReason || '' : '',
              path: s.challenged ? s.path : null,
              source: s.source || 'manual',
            }))
        : [];

    // AI-captured words (spoken aloud or scanned by Host during Review) are visible only to the Host in the AI drawer
    const aiCaptured =
      room.phase === 'review' && forClientId && forClientId === room.hostId
        ? room.submissions
            .filter((s) => s.source === 'ai')
            .map((s) => ({
              id: s.id,
              playerId: s.playerId,
              playerName: room.clients.get(s.playerId)?.nickname || 'Player',
              word: s.word,
              challenged: Boolean(s.challenged),
              challengeValid: s.challenged ? Boolean(s.challengeValid) : null,
            }))
        : [];

    const review =
      room.phase === 'review'
        ? {
            scored: this._computeCurrentRoundScore(room),
            myWords,
            aiCaptured,
            roundCommitted: room.roundCommitted,
            missedBoardWords: room.missedBoardWords,
            challengeLog: room.challengeLog,
          }
        : null;

    return {
      code: room.code,
      name: room.name,
      isPrivate: room.isPrivate,
      hasPasscode: Boolean(room.passcode),
      hostId: room.hostId,
      phase: room.phase,
      roundNumber: room.roundNumber,
      rules: room.rules,
      board: room.board,
      serverNow: now,
      endsAt: room.endsAt,
      reshuffleEndsAt: room.reshuffleEndsAt,
      reshuffleActive,
      reshuffleVotes: Array.from(room.reshuffleVotes),
      reshuffleTeamsAgreed: votedTeamIds.size,
      reshuffleTeamsTotal: activeTeamIds.size,
      reshuffleCount: room.reshuffleCount,
      players,
      teams,
      myWords,
      review,
      leaderboard: this.scoreStore ? this.scoreStore.getSummary() : { players: [], teams: [], recentRounds: [] },
    };
  }

  broadcastRoomState(room) {
    for (const c of room.clients.values()) {
      this.send(c.ws, {
        type: 'room_state',
        room: this.serializeRoomState(room, c.id),
      });
    }
  }

  pushChat(room, entry) {
    const item = {
      id: crypto.randomBytes(4).toString('hex'),
      ts: Date.now(),
      ...entry,
    };
    room.chatHistory.push(item);
    if (room.chatHistory.length > 100) room.chatHistory.shift();
    this.broadcast(room, { type: 'chat', message: item });
  }

  _getContext(ws) {
    const ref = this.clientToRoom.get(ws);
    if (!ref) return null;
    const room = this.rooms.get(ref.roomCode);
    if (!room) return null;
    const client = room.clients.get(ref.clientId);
    if (!client) return null;
    room.lastActivityAt = Date.now();
    return { room, client };
  }

  handleMessage(ws, rawMsg) {
    let msg;
    try {
      msg = JSON.parse(rawMsg);
    } catch {
      this.send(ws, { type: 'error', message: 'Invalid JSON payload.' });
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'join_room':
        this._handleJoin(ws, msg);
        break;
      case 'leave_room':
        this.handleDisconnect(ws);
        break;
      case 'set_team':
        this._handleSetTeam(ws, msg);
        break;
      case 'rename_team':
        this._handleRenameTeam(ws, msg);
        break;
      case 'set_input_mode':
        this._handleSetInputMode(ws, msg);
        break;
      case 'update_rules':
        this._handleUpdateRules(ws, msg);
        break;
      case 'start_round':
        this._handleStartRound(ws);
        break;
      case 'end_round':
        this._handleEndRoundEarly(ws);
        break;
      case 'vote_reshuffle':
        this._handleVoteReshuffle(ws);
        break;
      case 'submit_word':
        this._handleSubmitWord(ws, msg);
        break;
      case 'remove_word':
        this._handleRemoveWord(ws, msg);
        break;
      case 'toggle_cross_word':
        this._handleToggleCrossWord(ws, msg);
        break;
      case 'challenge_word':
        this._handleChallengeWord(ws, msg);
        break;
      case 'lookup_word':
        this._handleLookupWord(ws, msg);
        break;
      case 'manual_adjustment':
        this._handleManualAdjustment(ws, msg);
        break;
      case 'set_paper_scores':
        this._handleSetPaperScores(ws, msg);
        break;
      case 'commit_round':
        this._handleCommitRound(ws);
        break;
      case 'reset_match':
        this._handleResetMatch(ws);
        break;
      case 'chat':
        this._handleChat(ws, msg);
        break;
      // WebRTC Video Chat Signaling
      case 'rtc_join':
        this._handleRtcJoin(ws, msg);
        break;
      case 'rtc_leave':
        this._handleRtcLeave(ws);
        break;
      case 'rtc_media_state':
        this._handleRtcMediaState(ws, msg);
        break;
      case 'rtc_signal':
        this._handleRtcSignal(ws, msg);
        break;
      case 'ping':
        this.send(ws, { type: 'pong', ts: Date.now() });
        break;
      default:
        break;
    }
  }

  _handleJoin(ws, msg) {
    const clientIp = ws.clientIp || 'unknown';
    if (this._checkAuthLockout(clientIp)) {
      this.send(ws, {
        type: 'join_error',
        code: 'RATE_LIMITED',
        message: 'Too many failed passcode attempts. Please wait a few minutes.',
      });
      return;
    }

    if (this.serverPasscode) {
      const provided = sanitizeText(msg.serverPasscode || '', 64);
      if (provided !== this.serverPasscode) {
        this._recordAuthFailure(clientIp);
        this.send(ws, {
          type: 'join_error',
          code: 'SERVER_PASSCODE',
          message: 'Incorrect family server passcode.',
        });
        return;
      }
    }

    const nickname = sanitizeText(msg.nickname, 18);
    if (!nickname) {
      this.send(ws, { type: 'join_error', message: 'Please enter your nickname.' });
      return;
    }

    if (this.clientToRoom.has(ws)) {
      this.handleDisconnect(ws);
    }

    const mode = msg.mode === 'create' ? 'create' : 'join';
    let room;
    if (mode === 'create') {
      this.pruneExpiredRooms();
      if (this.rooms.size >= this.maxRooms) {
        this.send(ws, {
          type: 'join_error',
          code: 'MAX_ROOMS',
          message: 'Server room limit reached. Please join an existing room.',
        });
        return;
      }
      room = this.createRoom({
        name: msg.roomName || `${nickname}'s Boggle`,
        code: msg.roomCode,
        passcode: msg.roomPasscode || '',
        isPrivate: Boolean(msg.isPrivate),
        boardType: msg.boardType === 'standard' ? 'standard' : 'big',
      });
    } else {
      const code = sanitizeRoomCode(msg.roomCode);
      if (!code) {
        this.send(ws, { type: 'join_error', message: 'Please enter a room code.' });
        return;
      }
      room = this.rooms.get(code);
      if (!room) {
        this.send(ws, {
          type: 'join_error',
          code: 'ROOM_NOT_FOUND',
          message: `Room "${code}" not found. Check the code or create a new room.`,
        });
        return;
      }
      if (room.passcode) {
        const provided = sanitizeText(msg.roomPasscode || '', 32);
        if (provided !== room.passcode) {
          this._recordAuthFailure(clientIp);
          this.send(ws, {
            type: 'join_error',
            code: 'ROOM_PASSCODE',
            message: 'Incorrect room passcode.',
          });
          return;
        }
      }
    }

    this._clearAuthFailure(clientIp);

    if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;
    }

    let uniqueNick = nickname;
    const existing = new Set(Array.from(room.clients.values()).map((c) => c.nickname.toLowerCase()));
    if (existing.has(uniqueNick.toLowerCase())) {
      let n = 2;
      while (existing.has(`${nickname}${n}`.toLowerCase())) n++;
      uniqueNick = `${nickname.slice(0, 15)}${n}`;
    }

    const clientId = crypto.randomBytes(6).toString('hex');
    const sessionSecret = crypto.randomBytes(16).toString('hex');
    const requestedTeam = room.teams.find((t) => t.id === msg.teamId)?.id;
    const teamId = requestedTeam || this._pickDefaultTeamId(room);
    const inputMode = ['paper', 'touch', 'text'].includes(msg.inputMode) ? msg.inputMode : 'touch';
    room.lastActivityAt = Date.now();

    const client = {
      id: clientId,
      sessionSecret,
      ws,
      nickname: uniqueNick,
      teamId,
      inputMode,
      inVideo: false,
      audioEnabled: true,
      videoEnabled: true,
    };

    room.clients.set(clientId, client);
    if (!room.hostId) room.hostId = clientId;
    this.clientToRoom.set(ws, { roomCode: room.code, clientId });

    this.send(ws, {
      type: 'joined',
      clientId,
      sessionSecret,
      room: this.serializeRoomState(room, clientId),
      chatHistory: room.chatHistory,
    });

    this.broadcastRoomState(room);
    const teamName = room.teams.find((t) => t.id === teamId)?.name || 'Team 1';
    this.pushChat(room, { kind: 'system', text: `${client.nickname} joined (${teamName}).` });
  }

  _handleSetTeam(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.phase === 'playing') {
      this.send(ws, { type: 'error', message: 'Wait until the timer ends to switch teams.' });
      return;
    }
    const targetTeam = room.teams.find((t) => t.id === msg.teamId);
    if (!targetTeam || client.teamId === targetTeam.id) return;
    client.teamId = targetTeam.id;
    this.broadcastRoomState(room);
    this.pushChat(room, { kind: 'system', text: `${client.nickname} joined ${targetTeam.name}.` });
  }

  _handleRenameTeam(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room } = ctx;
    const team = room.teams.find((t) => t.id === msg.teamId);
    if (!team) return;
    const newName = sanitizeText(msg.name, 20);
    if (!newName) return;
    team.name = newName;
    this.broadcastRoomState(room);
  }

  _handleSetInputMode(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (['paper', 'touch', 'text'].includes(msg.inputMode)) {
      client.inputMode = msg.inputMode;
      this.broadcastRoomState(room);
    }
  }

  _handleUpdateRules(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.hostId !== client.id) {
      this.send(ws, { type: 'error', message: 'Only the room host can update game settings.' });
      return;
    }
    if (room.phase === 'playing') {
      this.send(ws, { type: 'error', message: 'Cannot change settings while a round is running.' });
      return;
    }
    room.rules = sanitizeRules(msg.rules, room.rules);
    this.broadcastRoomState(room);
    const boardLabel = room.rules.boardType === 'big' ? 'Big Boggle (5×5)' : 'Standard Boggle (4×4)';
    this.pushChat(room, {
      kind: 'system',
      text: `${client.nickname} updated rules: ${boardLabel}, ${room.rules.timerSeconds}s timer, ${room.rules.minWordLength}+ letters.`,
    });
  }

  _clearTimers(room) {
    if (room.roundTimer) {
      clearTimeout(room.roundTimer);
      room.roundTimer = null;
    }
    if (room.reshuffleTimer) {
      clearTimeout(room.reshuffleTimer);
      room.reshuffleTimer = null;
    }
  }

  _beginFreshBoard(room, isReshuffle = false) {
    this._clearTimers(room);
    const now = Date.now();
    room.phase = 'playing';
    if (!isReshuffle) {
      room.roundNumber += 1;
      room.reshuffleCount = 0;
    } else {
      room.reshuffleCount += 1;
    }
    room.board = generateBoard(room.rules.boardType);
    room.roundStartedAt = now;
    room.endsAt = now + room.rules.timerSeconds * 1000;
    room.reshuffleEndsAt =
      room.rules.reshuffleWindowSeconds > 0
        ? now + room.rules.reshuffleWindowSeconds * 1000
        : null;
    room.reshuffleVotes = new Set();
    room.submissions = [];
    room.manualEntries = [];
    room.challengeLog = [];
    room.missedBoardWords = [];
    room.roundCommitted = false;

    room.roundTimer = setTimeout(() => {
      if (room.phase === 'playing') {
        this._finishTimerToReview(room);
      }
    }, room.rules.timerSeconds * 1000);
    room.roundTimer.unref?.();

    if (room.reshuffleEndsAt) {
      room.reshuffleTimer = setTimeout(() => {
        if (room.phase === 'playing') {
          this.broadcastRoomState(room);
        }
      }, room.rules.reshuffleWindowSeconds * 1000 + 100);
      room.reshuffleTimer.unref?.();
    }

    this.broadcast(room, {
      type: isReshuffle ? 'board_reshuffled' : 'round_started',
      roundNumber: room.roundNumber,
      board: room.board,
      endsAt: room.endsAt,
      reshuffleEndsAt: room.reshuffleEndsAt,
    });
    this.broadcastRoomState(room);
  }

  _handleStartRound(ws) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.hostId !== client.id) {
      this.send(ws, { type: 'error', message: 'Only the room host can start a round.' });
      return;
    }
    if (room.phase === 'playing') return;

    this._beginFreshBoard(room, false);
    const label = room.rules.boardType === 'big' ? 'Big Boggle 5×5' : 'Standard Boggle 4×4';
    this.pushChat(room, {
      kind: 'system',
      text: `Round #${room.roundNumber} started (${label}, ${room.rules.minWordLength}+ letters)! Reshuffle voting open for ${room.rules.reshuffleWindowSeconds}s.`,
    });
  }

  _handleEndRoundEarly(ws) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.hostId !== client.id || room.phase !== 'playing') return;
    this._finishTimerToReview(room, `Round ended early by ${client.nickname}.`);
  }

  _handleVoteReshuffle(ws) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.phase !== 'playing') return;
    if (!room.reshuffleEndsAt || Date.now() >= room.reshuffleEndsAt) {
      this.send(ws, { type: 'error', message: 'The 20-second reshuffle voting window has closed.' });
      return;
    }

    if (room.reshuffleVotes.has(client.id)) {
      room.reshuffleVotes.delete(client.id);
    } else {
      room.reshuffleVotes.add(client.id);
    }

    // Check consensus: every active team has at least 1 member who voted to reshuffle!
    const activeTeamIds = new Set();
    for (const c of room.clients.values()) {
      if (c.teamId) activeTeamIds.add(c.teamId);
    }
    const votedTeamIds = new Set();
    for (const cid of room.reshuffleVotes) {
      const c = room.clients.get(cid);
      if (c && c.teamId) votedTeamIds.add(c.teamId);
    }

    const consensus =
      activeTeamIds.size > 1
        ? votedTeamIds.size >= activeTeamIds.size
        : room.reshuffleVotes.size > room.clients.size / 2;

    if (consensus) {
      this._beginFreshBoard(room, true);
      this.pushChat(room, {
        kind: 'system',
        text: `All teams voted to reshuffle! Fresh board dealt & timer reset.`,
      });
    } else {
      this.broadcastRoomState(room);
      this.pushChat(room, {
        kind: 'system',
        text: `${client.nickname} voted to reshuffle (${votedTeamIds.size}/${activeTeamIds.size} teams agreed).`,
      });
    }
  }

  _evaluateWord(room, rawWord) {
    const word = normalizeWord(rawWord);
    const path = room.board
      ? findWordPath(room.board.letters, word, { allowCrossing: room.rules.allowCrossing })
      : null;
    const onBoard = Boolean(path);
    const validInDict = this.dictionary ? this.dictionary.has(word) : false;
    const meetsLength = word.length >= room.rules.minWordLength;
    return { word, path, onBoard, validInDict, meetsLength };
  }

  _handleSubmitWord(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.phase !== 'playing') return;

    const evalRes = this._evaluateWord(room, msg.word);
    if (evalRes.word.length < 2) return;

    if (room.submissions.some((s) => s.playerId === client.id && s.word === evalRes.word)) {
      this.send(ws, { type: 'word_feedback', ok: false, word: evalRes.word, message: 'Already in your list.' });
      return;
    }

    if (!evalRes.meetsLength) {
      this.send(ws, {
        type: 'word_feedback',
        ok: false,
        word: evalRes.word,
        message: `Minimum length is ${room.rules.minWordLength} letters.`,
      });
      return;
    }

    // If checkDictLive is enabled, block non-board or non-dictionary words right away.
    // Default (checkDictLive=false) lets players submit any traced/typed word so the family can challenge at Review for -0.25!
    if (room.rules.checkDictLive) {
      if (!evalRes.onBoard) {
        this.send(ws, {
          type: 'word_feedback',
          ok: false,
          word: evalRes.word,
          message: 'Word not found on board (or crosses a diagonal).',
        });
        return;
      }
      if (!evalRes.validInDict) {
        this.send(ws, {
          type: 'word_feedback',
          ok: false,
          word: evalRes.word,
          message: 'Not in Boggle dictionary.',
        });
        return;
      }
    }

    const entry = {
      id: crypto.randomBytes(4).toString('hex'),
      playerId: client.id,
      word: evalRes.word,
      onBoard: evalRes.onBoard,
      validInDict: evalRes.validInDict,
      path: evalRes.path,
      challenged: false,
    };
    room.submissions.push(entry);

    this.send(ws, {
      type: 'word_feedback',
      ok: true,
      word: evalRes.word,
      id: entry.id,
      onBoard: evalRes.onBoard,
    });
    this.broadcastRoomState(room);
  }

  _handleRemoveWord(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.phase !== 'playing') return;
    const idx = room.submissions.findIndex((s) => s.id === msg.id && s.playerId === client.id);
    if (idx !== -1) {
      room.submissions.splice(idx, 1);
      this.broadcastRoomState(room);
    }
  }

  _finishTimerToReview(room, customMsg = null) {
    this._clearTimers(room);
    room.phase = 'review';
    room.endsAt = null;
    room.reshuffleEndsAt = null;

    // Solve top valid words hiding on the board for post-round fun
    if (this.dictionary && room.board) {
      const allFound = this.dictionary.solveBoard(room.board.letters, {
        minLength: room.rules.minWordLength,
        allowCrossing: room.rules.allowCrossing,
        maxWords: 60,
      });
      const submittedSet = new Set(room.submissions.map((s) => s.word));
      room.missedBoardWords = allFound.filter((item) => !submittedSet.has(item.word)).slice(0, 35);
    }

    this.broadcast(room, { type: 'round_review_started', roundNumber: room.roundNumber });
    this.broadcastRoomState(room);
    this.pushChat(room, {
      kind: 'system',
      text: customMsg || `Time's up for Round #${room.roundNumber}! Compare words, challenge made-up words (-0.25), and tally scores.`,
    });
  }

  // Review phase: let players visually cross off shared words on their OWN private digital list
  _handleToggleCrossWord(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.phase !== 'review') return;
    const entry = room.submissions.find((s) => s.id === msg.id && s.playerId === client.id);
    if (!entry) return;
    entry.crossedOff = !entry.crossedOff;
    this.broadcastRoomState(room);
  }

  // Challenge a word ONLY after a player reads/claims it aloud!
  // Checks built-in 274k dictionary + min length + legal non-crossing board path.
  // If invalid -> -0.25 penalty to the player who claimed/said the word!
  _handleChallengeWord(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) {
      this.send(ws, { type: 'error', message: 'Not connected to an active room — please rejoin.' });
      return;
    }
    const { room, client } = ctx;
    if (room.phase !== 'review') {
      this.send(ws, { type: 'error', message: 'Challenges are only available after the timer ends (Round Review).' });
      return;
    }
    if (room.roundCommitted) {
      this.send(ws, { type: 'error', message: 'Round scores are already locked — start a new round to continue.' });
      return;
    }

    let entry = null;
    let targetPlayer = null;

    if (msg.submissionId) {
      entry = room.submissions.find((s) => s.id === msg.submissionId);
      if (!entry) {
        this.send(ws, { type: 'error', message: 'Word entry not found.' });
        return;
      }
      targetPlayer = room.clients.get(entry.playerId);
    } else {
      targetPlayer = room.clients.get(msg.playerId);
      const evalRes = this._evaluateWord(room, msg.word);
      if (!targetPlayer) {
        this.send(ws, { type: 'error', message: 'Please select which player said the word.' });
        return;
      }
      if (!evalRes.word || evalRes.word.length < 2) {
        this.send(ws, { type: 'error', message: 'Please type a valid word (letters only) to challenge.' });
        return;
      }

      entry = room.submissions.find((s) => s.playerId === targetPlayer.id && s.word === evalRes.word);
      if (!entry) {
        entry = {
          id: crypto.randomBytes(4).toString('hex'),
          playerId: targetPlayer.id,
          word: evalRes.word,
          onBoard: evalRes.onBoard,
          validInDict: evalRes.validInDict,
          path: evalRes.path,
          challenged: false,
          crossedOff: false,
          onlyFromChallenge: true,
        };
        room.submissions.push(entry);
      }
    }

    if (!targetPlayer) return;
    if (entry.challenged) {
      this.send(ws, { type: 'error', message: `"${entry.word}" was already challenged for ${targetPlayer.nickname}.` });
      return;
    }

    // Re-evaluate fresh against dictionary + board to guarantee accuracy
    const fresh = this._evaluateWord(room, entry.word);
    entry.onBoard = fresh.onBoard;
    entry.validInDict = fresh.validInDict;
    entry.path = fresh.path;

    const meetsLength = fresh.meetsLength;
    const isValid = meetsLength && fresh.validInDict && fresh.onBoard;
    const reasons = [];
    if (!meetsLength) reasons.push(`shorter than ${room.rules.minWordLength} letters`);
    if (!fresh.validInDict) reasons.push('NOT in the Boggle dictionary');
    if (!fresh.onBoard) reasons.push('no legal non-crossing path on the board');
    const reason = reasons.join(' & ');

    entry.challenged = true;
    entry.challengeValid = isValid;
    entry.challengeReason = isValid ? '' : reason;

    const penalty = isValid ? 0 : roundScore(room.rules.invalidChallengePenalty ?? -0.25);
    let verdictText;
    if (isValid) {
      verdictText = `VALID: ${client.nickname} challenged ${targetPlayer.nickname}'s "${entry.word}" — In 274k Boggle dictionary & legal non-crossing path! (0 penalty)`;
    } else {
      verdictText = `INVALID: ${client.nickname} challenged ${targetPlayer.nickname}'s "${entry.word}" — ${reason}! (${formatScore(penalty)} pts to ${targetPlayer.nickname})`;
    }

    const logItem = {
      id: crypto.randomBytes(4).toString('hex'),
      ts: Date.now(),
      word: entry.word,
      challenger: client.nickname,
      targetPlayer: targetPlayer.nickname,
      valid: isValid,
      validInDict: fresh.validInDict,
      onBoard: fresh.onBoard,
      meetsLength,
      reason: isValid ? '' : reason,
      penalty,
      text: verdictText,
    };
    room.challengeLog.unshift(logItem);

    this.broadcast(room, {
      type: 'challenge_result',
      result: logItem,
      word: entry.word,
      targetPlayer: targetPlayer.nickname,
      valid: isValid,
      validInDict: fresh.validInDict,
      onBoard: fresh.onBoard,
      meetsLength,
      minWordLength: room.rules.minWordLength,
      penalty,
      reason: isValid ? '' : reason,
      path: entry.path,
    });
    this.broadcastRoomState(room);
    this.pushChat(room, { kind: 'system', text: verdictText });
  }

  // Dictionary + Non-Crossing Board Path Lookup (without penalizing anyone — pure check!)
  _handleLookupWord(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room } = ctx;
    if (room.phase === 'playing') {
      this.send(ws, { type: 'error', message: 'Dictionary lookup unlocks after the timer ends!' });
      return;
    }
    const evalRes = this._evaluateWord(room, msg.word);
    if (!evalRes.word) return;

    this.send(ws, {
      type: 'lookup_result',
      ...evalRes,
      minWordLength: room.rules.minWordLength,
    });
    if (evalRes.path) {
      this.broadcast(room, {
        type: 'highlight_word',
        word: evalRes.word,
        path: evalRes.path,
        valid: evalRes.validInDict && evalRes.meetsLength,
      });
    }
  }

  // Quick Pencil & Paper manual adjustment (e.g. manual -0.5 team miss, manual +1/-0.25)
  _handleManualAdjustment(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.phase !== 'review' || room.roundCommitted) return;

    const delta = roundScore(clampNum(msg.delta, -20, 50, 0));
    if (delta === 0) return;

    const player = msg.playerId ? room.clients.get(msg.playerId) : null;
    const team = msg.teamId ? room.teams.find((t) => t.id === msg.teamId) : null;
    if (!player && !team) return;

    const word = normalizeWord(msg.word || '');
    const note = sanitizeText(msg.note || `Adjusted by ${client.nickname}`, 80);

    room.manualEntries.push({
      id: crypto.randomBytes(4).toString('hex'),
      playerId: player ? player.id : null,
      teamId: !player && team ? team.id : null,
      word,
      delta,
      note,
    });

    const targetLabel = player ? player.nickname : team.name;
    this.pushChat(room, {
      kind: 'system',
      text: `${client.nickname} recorded ${delta > 0 ? '+' : ''}${formatScore(delta)} pts for ${targetLabel}${word ? ` (${word})` : ''}: ${note}`,
    });
    this.broadcastRoomState(room);
  }

  // Fast Paper Score Entry: enter each player's & team's paper-tallied score for the round in one shot!
  _handleSetPaperScores(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.phase !== 'review' || room.roundCommitted) return;

    const playerScores = msg.playerScores && typeof msg.playerScores === 'object' ? msg.playerScores : {};
    const teamPenalties = msg.teamPenalties && typeof msg.teamPenalties === 'object' ? msg.teamPenalties : {};

    // Replace any previous 'paper_sheet' manual entries so re-submitting updates cleanly without doubling!
    room.manualEntries = room.manualEntries.filter((e) => !e.isPaperSheet);

    for (const [pid, rawVal] of Object.entries(playerScores)) {
      if (!room.clients.has(pid)) continue;
      const val = roundScore(clampNum(rawVal, -50, 200, 0));
      if (val === 0) continue;
      room.manualEntries.push({
        id: crypto.randomBytes(4).toString('hex'),
        playerId: pid,
        teamId: null,
        word: '',
        delta: val,
        note: 'Paper sheet score',
        isPaperSheet: true,
      });
    }

    for (const [tid, rawVal] of Object.entries(teamPenalties)) {
      if (!room.teams.some((t) => t.id === tid)) continue;
      const val = roundScore(clampNum(rawVal, -50, 50, 0));
      if (val === 0) continue;
      room.manualEntries.push({
        id: crypto.randomBytes(4).toString('hex'),
        playerId: null,
        teamId: tid,
        word: '',
        delta: val,
        note: 'Paper sheet team adjustment / -0.5 misses',
        isPaperSheet: true,
      });
    }

    this.pushChat(room, {
      kind: 'system',
      text: `${client.nickname} updated the manual Paper Score Sheet for Round #${room.roundNumber}.`,
    });
    this.broadcastRoomState(room);
  }

  // Lock Round Scores into cumulative Match Totals + persistent Leaderboard
  _handleCommitRound(ws) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.hostId !== client.id || room.phase !== 'review' || room.roundCommitted) return;

    const scored = this._computeCurrentRoundScore(room);
    room.roundCommitted = true;

    for (const p of scored.players) {
      const prev = room.matchPlayerTotals.get(p.id) || 0;
      room.matchPlayerTotals.set(p.id, roundScore(prev + p.roundScore));
    }
    for (const t of scored.teams) {
      const prev = room.matchTeamTotals.get(t.id) || 0;
      room.matchTeamTotals.set(t.id, roundScore(prev + t.roundScore));
    }

    if (this.scoreStore) {
      this.scoreStore.recordRound({
        roomName: room.name,
        roundNumber: room.roundNumber,
        boardType: room.rules.boardType,
        scored,
      });
    }

    const summary = scored.teams
      .map((t) => `${t.name}: ${formatScore(t.roundScore)}`)
      .join(' | ');
    this.pushChat(room, {
      kind: 'system',
      text: `Round #${room.roundNumber} locked in! (${summary})`,
    });
    this.broadcastRoomState(room);
  }

  _handleResetMatch(ws) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (room.hostId !== client.id) return;
    room.matchPlayerTotals.clear();
    room.matchTeamTotals.clear();
    room.roundNumber = 0;
    this.broadcastRoomState(room);
    this.pushChat(room, { kind: 'system', text: `${client.nickname} reset the match totals.` });
  }

  _handleChat(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    const text = sanitizeText(msg.text, 240);
    if (!text) return;
    const team = room.teams.find((t) => t.id === client.teamId);
    this.pushChat(room, {
      kind: 'player',
      sender: client.nickname,
      teamName: team?.name || '',
      text,
    });
  }

  // =========================================================
  // WEBRTC VIDEO & AUDIO SIGNALING
  // =========================================================
  _handleRtcJoin(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    client.inVideo = true;
    client.audioEnabled = msg.audioEnabled !== false;
    client.videoEnabled = msg.videoEnabled !== false;

    const existingPeers = [];
    for (const other of room.clients.values()) {
      if (other.id !== client.id && other.inVideo) {
        existingPeers.push({
          id: other.id,
          nickname: other.nickname,
          audioEnabled: other.audioEnabled,
          videoEnabled: other.videoEnabled,
        });
      }
    }

    this.send(ws, { type: 'rtc_peers', peers: existingPeers });
    this.broadcast(
      room,
      {
        type: 'rtc_peer_joined',
        peer: {
          id: client.id,
          nickname: client.nickname,
          audioEnabled: client.audioEnabled,
          videoEnabled: client.videoEnabled,
        },
      },
      client.id
    );
    this.broadcastRoomState(room);
  }

  _handleRtcLeave(ws) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (!client.inVideo) return;
    client.inVideo = false;
    this.broadcast(room, { type: 'rtc_peer_left', peerId: client.id }, client.id);
    this.broadcastRoomState(room);
  }

  _handleRtcMediaState(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    if (!client.inVideo) return;
    client.audioEnabled = Boolean(msg.audioEnabled);
    client.videoEnabled = Boolean(msg.videoEnabled);
    this.broadcast(
      room,
      {
        type: 'rtc_media_state',
        peerId: client.id,
        audioEnabled: client.audioEnabled,
        videoEnabled: client.videoEnabled,
      },
      client.id
    );
  }

  _handleRtcSignal(ws, msg) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;
    const target = room.clients.get(msg.to);
    if (!target || !target.inVideo) return;
    this.send(target.ws, {
      type: 'rtc_signal',
      from: client.id,
      fromNickname: client.nickname,
      signal: msg.signal,
    });
  }

  handleDisconnect(ws) {
    const ctx = this._getContext(ws);
    if (!ctx) return;
    const { room, client } = ctx;

    this.clientToRoom.delete(ws);
    room.clients.delete(client.id);
    room.reshuffleVotes.delete(client.id);

    if (client.inVideo) {
      this.broadcast(room, { type: 'rtc_peer_left', peerId: client.id });
    }

    if (room.hostId === client.id) {
      const next = room.clients.keys().next();
      room.hostId = next.done ? null : next.value;
    }

    if (room.clients.size === 0) {
      this._clearTimers(room);
      if (room.phase === 'playing') room.phase = 'lobby';
      room.lastActivityAt = Date.now();
      // Keep room in lobby for up to 24h (pruned automatically by pruneExpiredRooms)
      return;
    }

    this.pushChat(room, { kind: 'system', text: `${client.nickname} left the room.` });
    this.broadcastRoomState(room);
  }

  // Validate HTTP AI API request (Host-only for audio, Host or optional self for photo scan)
  authorizeAiRequest({ roomCode, clientId, sessionSecret, targetPlayerId, kind }) {
    const code = sanitizeRoomCode(roomCode);
    const room = this.rooms.get(code);
    if (!room) return { ok: false, status: 404, error: 'Room not found.' };
    const client = room.clients.get(clientId);
    if (!client || !sessionSecret || client.sessionSecret !== sessionSecret) {
      return { ok: false, status: 403, error: 'Unauthorized session.' };
    }
    if (room.phase !== 'review' || room.roundCommitted) {
      return { ok: false, status: 400, error: 'AI listening/scanning is only available during an unlocked Round Review.' };
    }
    const isHost = room.hostId === client.id;
    const target = room.clients.get(targetPlayerId || client.id);
    if (!target) return { ok: false, status: 404, error: 'Target player not found.' };

    if (kind === 'audio' && !isHost) {
      return { ok: false, status: 403, error: 'Only the room Host can use AI Audio listening.' };
    }
    if (kind === 'photo' && !isHost) {
      if (!room.rules.allowPlayerPhotoScan || target.id !== client.id) {
        return { ok: false, status: 403, error: 'Only the room Host can scan paper photos (Host can enable player scanning in Settings).' };
      }
    }
    if (room.aiCallCount >= 40) {
      return { ok: false, status: 429, error: 'Room AI call limit (40) reached for this room.' };
    }
    room.aiCallCount += 1;
    room.lastActivityAt = Date.now();
    return { ok: true, room, client, target };
  }

  // Add AI-transcribed/scanned words into the target player's NEUTRAL unverified review list
  addAiWords(room, targetPlayer, rawWords, sourceLabel) {
    const added = [];
    for (const raw of rawWords || []) {
      const evalRes = this._evaluateWord(room, raw);
      if (evalRes.word.length < 3) continue;
      if (room.submissions.some((s) => s.playerId === targetPlayer.id && s.word === evalRes.word)) {
        continue;
      }
      room.submissions.push({
        id: crypto.randomBytes(4).toString('hex'),
        playerId: targetPlayer.id,
        word: evalRes.word,
        onBoard: evalRes.onBoard,
        validInDict: evalRes.validInDict,
        path: evalRes.path,
        challenged: false,
        crossedOff: false,
        source: 'ai',
      });
      added.push(evalRes.word);
    }
    if (added.length > 0) {
      this.pushChat(room, {
        kind: 'system',
        text: `${sourceLabel} added ${added.length} unverified word${added.length === 1 ? '' : 's'} to ${targetPlayer.nickname}'s list.`,
      });
      this.broadcastRoomState(room);
    }
    return added;
  }

  destroy() {
    clearInterval(this._expiryInterval);
    for (const room of this.rooms.values()) {
      this._clearTimers(room);
      if (room.cleanupTimer) {
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = null;
      }
    }
    this.rooms.clear();
    this.clientToRoom.clear();
  }
}
