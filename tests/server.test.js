import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createBoggleServer } from '../server/index.js';

function connectClient(port, origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { origin: origin ?? `http://127.0.0.1:${port}` },
    });
    const queue = [];
    const waiters = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      const idx = waiters.findIndex((w) => w.predicate(msg));
      if (idx !== -1) {
        const w = waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        queue.push(msg);
      }
    });
    ws.waitFor = (predicate, timeoutMs = 3000) => {
      const idx = queue.findIndex(predicate);
      if (idx !== -1) return Promise.resolve(queue.splice(idx, 1)[0]);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    };
    ws.sendJSON = (obj) => ws.send(JSON.stringify(obj));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

describe('Family Boggle Server Integration', () => {
  let app;
  let port;
  let tmpDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boggle-test-'));
    app = createBoggleServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: tmpDir,
      familyPasscode: 'bogglefam',
    });
    const addr = await app.listen();
    port = addr.port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves /health and sets camera=(self), microphone=(self), fullscreen=(self) Permissions-Policy', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('permissions-policy') || '', /camera=\(self\)/);
    assert.match(res.headers.get('permissions-policy') || '', /microphone=\(self\)/);
    assert.match(res.headers.get('permissions-policy') || '', /fullscreen=\(self\)/);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.dictionaryWords > 100_000);
  });

  it('runs reshuffle vote in first 20s, word challenges (-0.25), WebRTC signaling, and score commit', async () => {
    const p1 = await connectClient(port);
    const p2 = await connectClient(port);

    try {
      p1.sendJSON({
        type: 'join_room',
        mode: 'create',
        nickname: 'Mihir',
        boardType: 'big',
        roomCode: 'FAMB',
        serverPasscode: 'bogglefam',
      });
      const j1 = await p1.waitFor((m) => m.type === 'joined');
      assert.equal(j1.room.rules.boardType, 'big');
      assert.equal(j1.room.rules.minWordLength, 5);

      p2.sendJSON({
        type: 'join_room',
        mode: 'join',
        nickname: 'Maya',
        roomCode: 'FAMB',
        serverPasscode: 'bogglefam',
      });
      const j2 = await p2.waitFor((m) => m.type === 'joined');

      // Put Maya on Team 2 so we have 2 distinct teams
      p2.sendJSON({ type: 'set_team', teamId: 'team-2' });
      await p1.waitFor((m) => m.type === 'room_state' && m.room.players.some((p) => p.nickname === 'Maya' && p.teamId === 'team-2'));

      // Start round
      p1.sendJSON({ type: 'start_round' });
      await p1.waitFor((m) => m.type === 'round_started');
      await p2.waitFor((m) => m.type === 'round_started');

      // Both teams vote to reshuffle within the 20s window -> triggers instant reshuffle!
      p1.sendJSON({ type: 'vote_reshuffle' });
      p2.sendJSON({ type: 'vote_reshuffle' });
      const reshuffled = await p1.waitFor((m) => m.type === 'board_reshuffled');
      assert.equal(reshuffled.board.size, 5);

      // End timer early to enter Review phase
      p1.sendJSON({ type: 'end_round' });
      await p1.waitFor((m) => m.type === 'round_review_started');

      // Challenge a made-up word spoken by Maya -> -0.25 to Maya, explicitly checking dictionary!
      p1.sendJSON({
        type: 'challenge_word',
        playerId: j2.clientId,
        word: 'ZZZZZ',
      });
      const challengeRes = await p1.waitFor((m) => m.type === 'challenge_result');
      assert.equal(challengeRes.result.valid, false);
      assert.equal(challengeRes.validInDict, false);
      assert.equal(challengeRes.penalty, -0.25);
      assert.match(challengeRes.reason, /NOT in the Boggle dictionary/);
      const stateAfterChallenge = await p1.waitFor(
        (m) => m.type === 'room_state' && m.room.review?.scored?.players?.some((p) => p.id === j2.clientId && p.roundScore === -0.25)
      );
      assert.ok(stateAfterChallenge);

      // Test WebRTC video signaling relay between peers
      p1.sendJSON({ type: 'rtc_join', audioEnabled: true, videoEnabled: true });
      await p1.waitFor((m) => m.type === 'rtc_peers');
      p2.sendJSON({ type: 'rtc_join', audioEnabled: true, videoEnabled: true });
      const p2Peers = await p2.waitFor((m) => m.type === 'rtc_peers');
      assert.equal(p2Peers.peers.length, 1);

      p2.sendJSON({ type: 'rtc_signal', to: j1.clientId, signal: { type: 'offer', sdp: 'v=0' } });
      const sig = await p1.waitFor((m) => m.type === 'rtc_signal');
      assert.equal(sig.signal.type, 'offer');

      // Commit round scores into persistent match total
      p1.sendJSON({ type: 'commit_round' });
      const committed = await p1.waitFor((m) => m.type === 'room_state' && m.room.review?.roundCommitted === true);
      assert.equal(committed.room.review.roundCommitted, true);
    } finally {
      p1.close();
      p2.close();
    }
  });

  it('lists active rooms in lobby, defaults inputMode to touch, supports batch paper score sheet, and expires rooms after TTL', async () => {
    const p1 = await connectClient(port);
    try {
      p1.sendJSON({
        type: 'join_room',
        mode: 'create',
        nickname: 'Host',
        roomName: 'Lobby Room',
        roomCode: 'LOB1',
        isPrivate: false,
        serverPasscode: 'bogglefam',
      });
      const joined = await p1.waitFor((m) => m.type === 'joined');
      const me = joined.room.players.find((p) => p.id === joined.clientId);
      assert.equal(me.inputMode, 'touch');

      // Lobby API returns active room with player count & names
      const cfgRes = await fetch(`http://127.0.0.1:${port}/api/config`);
      const cfg = await cfgRes.json();
      const listed = cfg.publicRooms.find((r) => r.code === 'LOB1');
      assert.ok(listed);
      assert.equal(listed.playerCount, 1);
      assert.deepEqual(listed.playerNames, ['Host']);

      // Start round, submit a fake word during play, end round -> confirm it is PRIVATE and NOT auto-scored!
      p1.sendJSON({ type: 'start_round' });
      await p1.waitFor((m) => m.type === 'round_started');
      p1.sendJSON({ type: 'submit_word', word: 'FLURP' });
      await p1.waitFor((m) => m.type === 'word_feedback' && m.ok === true);
      p1.sendJSON({ type: 'end_round' });
      await p1.waitFor((m) => m.type === 'round_review_started');
      const revState = await p1.waitFor((m) => m.type === 'room_state' && m.room.phase === 'review');
      const hostWord = revState.room.review.myWords.find((w) => w.word === 'FLURP');
      assert.ok(hostWord);
      assert.equal(hostWord.challenged, false);
      assert.equal(hostWord.challengeValid, null);
      assert.equal(revState.room.review.scored.players[0].roundScore, 0);
      assert.equal(revState.room.review.scored.players[0].words, undefined);
      assert.equal(revState.room.review.scored.players[0].wordCount, 1);

      // Submit fast manual Paper Score Sheet
      p1.sendJSON({
        type: 'set_paper_scores',
        playerScores: { [joined.clientId]: 4.5 },
        teamPenalties: { 'team-1': -0.5 },
      });
      const scoredState = await p1.waitFor(
        (m) => m.type === 'room_state' && m.room.review?.scored?.teams?.[0]?.roundScore === 4
      );
      assert.equal(scoredState.room.review.scored.teams[0].roundScore, 4);
    } finally {
      p1.close();
    }

    // Wait briefly for disconnect, then simulate >24h elapsed and verify room expires cleanly
    await new Promise((r) => setTimeout(r, 40));
    const room = app.roomManager.rooms.get('LOB1');
    assert.ok(room);
    room.lastActivityAt = Date.now() - 25 * 60 * 60 * 1000;
    const pruned = app.roomManager.pruneExpiredRooms();
    assert.ok(pruned >= 1);
    assert.equal(app.roomManager.rooms.has('LOB1'), false);
  });

  it('enforces Host-only Gemini AI audio & photo scan endpoints and keeps added words unverified', async () => {
    const aiTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boggle-ai-test-'));
    const mockGeminiAI = {
      isEnabled: () => true,
      transcribeAudio: async () => ['PLANET', 'FLURP'],
      scanPaperImage: async () => ['QUARTZ'],
    };
    const aiApp = createBoggleServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: aiTmpDir,
      geminiAI: mockGeminiAI,
    });
    const addr = await aiApp.listen();
    const aiPort = addr.port;

    const hostWs = await connectClient(aiPort);
    const guestWs = await connectClient(aiPort);
    const originHeader = `http://127.0.0.1:${aiPort}`;

    try {
      const cfg = await (await fetch(`http://127.0.0.1:${aiPort}/api/config`)).json();
      assert.equal(cfg.aiEnabled, true);

      hostWs.sendJSON({ type: 'join_room', mode: 'create', nickname: 'Mihir', roomCode: 'AIBG' });
      const jHost = await hostWs.waitFor((m) => m.type === 'joined');
      assert.ok(jHost.sessionSecret);

      guestWs.sendJSON({ type: 'join_room', mode: 'join', nickname: 'Maya', roomCode: 'AIBG' });
      const jGuest = await guestWs.waitFor((m) => m.type === 'joined');
      assert.ok(jGuest.sessionSecret);

      hostWs.sendJSON({ type: 'start_round' });
      await hostWs.waitFor((m) => m.type === 'round_started');
      hostWs.sendJSON({ type: 'end_round' });
      await hostWs.waitFor((m) => m.type === 'round_review_started');
      await hostWs.waitFor((m) => m.type === 'room_state' && m.room.phase === 'review');

      const fakePayload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz').toString('base64');

      // 1. Non-host cannot call /api/ai/transcribe (403)
      const guestAudioRes = await fetch(`http://127.0.0.1:${aiPort}/api/ai/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: originHeader },
        body: JSON.stringify({
          roomCode: 'AIBG',
          clientId: jGuest.clientId,
          sessionSecret: jGuest.sessionSecret,
          targetPlayerId: jGuest.clientId,
          audioBase64: fakePayload,
          mimeType: 'audio/webm',
        }),
      });
      assert.equal(guestAudioRes.status, 403);

      // 2. Non-host cannot call /api/ai/scan-paper when allowPlayerPhotoScan is false (403)
      const guestPhotoBlocked = await fetch(`http://127.0.0.1:${aiPort}/api/ai/scan-paper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: originHeader },
        body: JSON.stringify({
          roomCode: 'AIBG',
          clientId: jGuest.clientId,
          sessionSecret: jGuest.sessionSecret,
          targetPlayerId: jGuest.clientId,
          imageBase64: fakePayload,
          mimeType: 'image/jpeg',
        }),
      });
      assert.equal(guestPhotoBlocked.status, 403);

      // 3. Host can transcribe audio for guest; words arrive NEUTRALLY (never auto-scored!)
      const hostAudioRes = await fetch(`http://127.0.0.1:${aiPort}/api/ai/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: originHeader },
        body: JSON.stringify({
          roomCode: 'AIBG',
          clientId: jHost.clientId,
          sessionSecret: jHost.sessionSecret,
          targetPlayerId: jGuest.clientId,
          audioBase64: fakePayload,
          mimeType: 'audio/webm',
        }),
      });
      assert.equal(hostAudioRes.status, 200);
      const audioJson = await hostAudioRes.json();
      assert.deepEqual(audioJson.added, ['PLANET', 'FLURP']);

      const stateAfterAudio = await guestWs.waitFor(
        (m) => m.type === 'room_state' && m.room.review?.myWords?.length === 2
      );
      const guestReview = stateAfterAudio.room.review.scored.players.find((p) => p.id === jGuest.clientId);
      assert.equal(guestReview.roundScore, 0);
      assert.equal(guestReview.wordCount, 2);
      assert.ok(stateAfterAudio.room.review.myWords.every((w) => w.challenged === false && w.challengeValid === null));

      // Verify typed words stay strictly private (Host's room_state never sees Guest's manually typed words!)
      const hostStateAfterAudio = await hostWs.waitFor(
        (m) => m.type === 'room_state' && m.room.review?.aiCaptured?.length === 2
      );
      assert.equal(hostStateAfterAudio.room.review.myWords.length, 0);
      assert.equal(hostStateAfterAudio.room.review.scored.players.find((p) => p.id === jGuest.clientId).challengedWords.length, 0);

      // 4. Host enables allowPlayerPhotoScan -> Guest can scan own sheet (200), still blocked from scanning Host (403)
      hostWs.sendJSON({ type: 'update_rules', rules: { allowPlayerPhotoScan: true } });
      await hostWs.waitFor((m) => m.type === 'room_state' && m.room.rules.allowPlayerPhotoScan === true);

      const guestSelfPhoto = await fetch(`http://127.0.0.1:${aiPort}/api/ai/scan-paper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: originHeader },
        body: JSON.stringify({
          roomCode: 'AIBG',
          clientId: jGuest.clientId,
          sessionSecret: jGuest.sessionSecret,
          targetPlayerId: jGuest.clientId,
          imageBase64: fakePayload,
          mimeType: 'image/jpeg',
        }),
      });
      assert.equal(guestSelfPhoto.status, 200);
      const selfJson = await guestSelfPhoto.json();
      assert.deepEqual(selfJson.added, ['QUARTZ']);

      const guestOtherPhoto = await fetch(`http://127.0.0.1:${aiPort}/api/ai/scan-paper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: originHeader },
        body: JSON.stringify({
          roomCode: 'AIBG',
          clientId: jGuest.clientId,
          sessionSecret: jGuest.sessionSecret,
          targetPlayerId: jHost.clientId,
          imageBase64: fakePayload,
          mimeType: 'image/jpeg',
        }),
      });
      assert.equal(guestOtherPhoto.status, 403);
    } finally {
      hostWs.close();
      guestWs.close();
      await aiApp.close();
      fs.rmSync(aiTmpDir, { recursive: true, force: true });
    }
  });
});
