// Family Boggle v6 — Main Client Controller
// Always-on Touch/Mouse & Text entry (no mode switcher!), Full Screen toggle,
// Clean Paper-First Round Review (no auto-revealing digital words, no post-round adding words!),
// Dictionary Check & Challenge (-0.25), and Host-only Gemini 2.5 Flash Audio + Paper Photo Scan.

import {
  canExtendPath,
  pathToWord,
  findWordPath,
  getWordPoints,
  formatScore,
  roundScore,
  normalizeWord,
} from '/shared/boggle.js';
import { BoggleSound } from './sound.js';
import { FamilyVideoChat } from './video-chat.js';
import { AiAudioRecorder, compressPaperPhoto } from './ai-assistant.js';

const $ = (id) => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';

const state = {
  ws: null,
  connected: false,
  clientId: null,
  sessionSecret: null,
  aiEnabled: false,
  aiBusy: false,
  aiRecordTimer: null,
  aiRecordStartedAt: 0,
  aiRecordSourceLabel: '',
  room: null,
  entryMode: 'create',
  boardRotation: 0,
  tiltedDice: false,
  tracePath: [],
  isPointerDragging: false,
  highlightPath: null,
  highlightTimer: null,
  serverClockOffset: 0,
  lastTickSec: -1,
  lastJoinPayload: null,
  toastTimer: null,
};

const sfx = new BoggleSound();
const videoChat = new FamilyVideoChat({
  sendWS: (payload) => sendWS(payload),
  containerEl: $('video-grid'),
  onStatusChange: () => syncVideoButtons(),
});
const aiRecorder = new AiAudioRecorder();

function showAiResult(text, ok = true) {
  const el = $('ai-result-line');
  el.classList.remove('hidden', 'ok', 'err');
  el.classList.add(ok ? 'ok' : 'err');
  el.textContent = text;
}

function stopAiRecordingUI() {
  clearInterval(state.aiRecordTimer);
  state.aiRecordTimer = null;
  const btn = $('btn-ai-record');
  btn.textContent = "🎙️ Record Player's List";
  btn.classList.remove('btn-danger');
  btn.classList.add('btn-primary');
  $('ai-recording-bar').classList.add('hidden');
}

function abortAiRecording() {
  if (aiRecorder.recording) aiRecorder.abort();
  stopAiRecordingUI();
}

function syncAiDrawer() {
  const pill = $('ai-status-pill');
  const setupNote = $('ai-setup-note');
  const controlsWrap = $('ai-controls-wrap');
  const host = isHost();
  const canPlayerScan = Boolean(state.room?.rules?.allowPlayerPhotoScan);
  const locked = Boolean(state.room?.review?.roundCommitted);

  if (!state.aiEnabled) {
    pill.textContent = 'Setup Needed';
    pill.classList.remove('pill-ok');
    setupNote.classList.remove('hidden');
    setupNote.textContent =
      'Set GEMINI_API_KEY on your Synology Container Manager to enable Host-only Gemini Flash Audio (records directly from remote WebRTC video call tracks!) & Paper Photo Scanning.';
    controlsWrap.classList.add('hidden');
    return;
  }

  pill.textContent = 'AI Ready';
  pill.classList.add('pill-ok');

  if (!host && !canPlayerScan) {
    setupNote.classList.remove('hidden');
    setupNote.textContent =
      'AI Scorekeeper is Host-only by default. The Host can transcribe anyone on the call or enable Player Paper Photo Scan in Settings.';
    controlsWrap.classList.add('hidden');
    return;
  }

  setupNote.classList.add('hidden');
  controlsWrap.classList.remove('hidden');

  const selectEl = $('ai-player-select');
  const prevSel = selectEl.value;
  selectEl.replaceChildren();
  const ordered = getOrderedPlayersByTeam();
  for (const p of ordered) {
    if (!host && p.id !== state.clientId) continue;
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.nickname} (${p.teamName})`;
    selectEl.append(opt);
  }
  if (!host && state.clientId) {
    selectEl.value = state.clientId;
  } else if (ordered.some((p) => p.id === prevSel)) {
    selectEl.value = prevSel;
  }
  selectEl.disabled = !host || locked || state.aiBusy;

  const audioField = $('ai-audio-source').closest('label');
  if (audioField) audioField.classList.toggle('hidden', !host);
  $('btn-ai-record').classList.toggle('hidden', !host);
  $('btn-ai-next-player').classList.toggle('hidden', !host);

  $('btn-ai-record').disabled = locked || state.aiBusy;
  $('btn-ai-next-player').disabled = locked || state.aiBusy || ordered.length <= 1;
  $('ai-photo-input').disabled = locked || state.aiBusy;
  $('btn-ai-photo-label').classList.toggle('hidden', locked);
}

async function stopAndTranscribeCurrentPlayer() {
  if (!aiRecorder.recording) return;
  const targetPlayerId = $('ai-player-select').value;
  const targetName = $('ai-player-select').selectedOptions[0]?.textContent || 'player';

  state.aiBusy = true;
  stopAiRecordingUI();
  syncAiDrawer();
  showAiResult(`Sending ${targetName}'s audio to Gemini Flash...`, true);

  try {
    const clip = await aiRecorder.stop();
    if (!clip || !clip.audioBase64) {
      showAiResult('No audio was captured. Try recording a bit longer.', false);
      return;
    }
    const res = await fetch('/api/ai/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomCode: state.room?.code,
        clientId: state.clientId,
        sessionSecret: state.sessionSecret,
        targetPlayerId,
        audioBase64: clip.audioBase64,
        mimeType: clip.mimeType,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAiResult(data.error || 'Gemini transcription failed.', false);
      return;
    }
    const count = Array.isArray(data.added) ? data.added.length : 0;
    const total = Array.isArray(data.words) ? data.words.length : 0;
    showAiResult(
      total > 0
        ? `Added ${count} new word${count === 1 ? '' : 's'} (${total} heard in ${clip.durationSec}s) to ${targetName}'s unverified list.`
        : `No ${state.room?.rules?.minWordLength || 5}+ letter words detected in ${clip.durationSec}s clip.`,
      total > 0
    );
    if (count > 0) sfx.wordAdded();
  } catch (err) {
    showAiResult(err.message || 'Could not transcribe audio.', false);
  } finally {
    state.aiBusy = false;
    syncAiDrawer();
  }
}

async function toggleAiAudioRecording() {
  if (state.aiBusy || !state.room) return;
  if (aiRecorder.recording) {
    await stopAndTranscribeCurrentPlayer();
    return;
  }

  const targetPlayerId = $('ai-player-select').value;
  const targetName = $('ai-player-select').selectedOptions[0]?.textContent || 'player';
  const sourceMode = $('ai-audio-source').value;

  try {
    const { sourceLabel } = await aiRecorder.start({
      sourceMode,
      targetPlayerId,
      selfId: state.clientId,
      videoChat,
    });
    state.aiRecordStartedAt = Date.now();
    state.aiRecordSourceLabel = sourceLabel;
    const btn = $('btn-ai-record');
    btn.textContent = '⏹ Stop & Transcribe';
    btn.classList.remove('btn-primary');
    btn.classList.add('btn-danger');
    $('ai-recording-bar').classList.remove('hidden');
    const updateTick = () => {
      const sec = Math.max(0, Math.floor((Date.now() - state.aiRecordStartedAt) / 1000));
      const mm = Math.floor(sec / 60);
      const ss = String(sec % 60).padStart(2, '0');
      $('ai-recording-text').textContent = `Recording ${targetName} via ${sourceLabel} (${mm}:${ss}) — click Stop when done`;
    };
    updateTick();
    clearInterval(state.aiRecordTimer);
    state.aiRecordTimer = setInterval(updateTick, 500);
  } catch (err) {
    showAiResult(err.message || 'Could not start audio recording.', false);
  }
}

async function handlePaperPhotoUpload(file) {
  if (!file || state.aiBusy || !state.room) return;
  const targetPlayerId = isHost() ? $('ai-player-select').value : state.clientId;
  const targetName = $('ai-player-select').selectedOptions[0]?.textContent || 'your';

  state.aiBusy = true;
  syncAiDrawer();
  showAiResult(`Scanning handwritten sheet for ${targetName} with Gemini Vision...`, true);

  try {
    const { imageBase64, mimeType } = await compressPaperPhoto(file, 1400);
    const res = await fetch('/api/ai/scan-paper', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomCode: state.room?.code,
        clientId: state.clientId,
        sessionSecret: state.sessionSecret,
        targetPlayerId,
        imageBase64,
        mimeType,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAiResult(data.error || 'Gemini photo scan failed.', false);
      return;
    }
    const count = Array.isArray(data.added) ? data.added.length : 0;
    const total = Array.isArray(data.words) ? data.words.length : 0;
    showAiResult(
      total > 0
        ? `Scanned ${total} word${total === 1 ? '' : 's'} (${count} new) into ${targetName}'s unverified list.`
        : 'No readable words found in that photo — try brighter lighting or holding closer.',
      total > 0
    );
    if (count > 0) sfx.wordAdded();
  } catch (err) {
    showAiResult(err.message || 'Could not process paper photo.', false);
  } finally {
    state.aiBusy = false;
    syncAiDrawer();
  }
}

// =========================================================
// HELPERS, THEME & FULL SCREEN
// =========================================================
function showToast(text, duration = 2600) {
  const el = $('toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
}

function formatAge(mins) {
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

function applyTheme(theme) {
  const norm = theme === 'dark' ? 'dark' : 'warm';
  document.documentElement.dataset.theme = norm;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.content = norm === 'dark' ? 'dark' : 'light';
  try {
    localStorage.setItem('boggle-theme', norm);
  } catch {}
  $('theme-toggle-btn').textContent = norm === 'dark' ? 'Theme: Dark' : 'Theme: Warm';
}

function initFullscreen() {
  const btn = $('fullscreen-btn');
  const getFsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  const syncFsLabel = () => {
    const active = Boolean(getFsEl());
    btn.textContent = active ? '✕ Exit Full Screen' : '⛶ Full Screen';
  };
  document.addEventListener('fullscreenchange', syncFsLabel);
  document.addEventListener('webkitfullscreenchange', syncFsLabel);
  syncFsLabel();

  btn.addEventListener('click', async () => {
    try {
      if (getFsEl()) {
        if (document.exitFullscreen) await document.exitFullscreen();
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      } else {
        const root = document.documentElement;
        if (root.requestFullscreen) await root.requestFullscreen();
        else if (root.webkitRequestFullscreen) root.webkitRequestFullscreen();
        else showToast('Full Screen is not supported in this browser.');
      }
    } catch {
      showToast('Browser blocked Full Screen — try pressing F11 or Control+Cmd+F.');
    }
  });
}

function initThemeAndSound() {
  applyTheme(document.documentElement.dataset.theme || 'warm');
  $('theme-toggle-btn').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'warm' : 'dark');
  });

  const sfxBtn = $('sound-toggle-btn');
  const syncSfx = () => {
    sfxBtn.textContent = sfx.enabled ? 'SFX: On' : 'SFX: Off';
    sfxBtn.setAttribute('aria-pressed', String(sfx.enabled));
  };
  syncSfx();
  sfxBtn.addEventListener('click', () => {
    sfx.toggle();
    syncSfx();
  });
}

function initDialogs() {
  const wireDialog = (dialog) => {
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressed = false;
      dialog.addEventListener('pointerdown', (e) => { pressed = outside(e); });
      dialog.addEventListener('pointerup', (e) => { if (pressed && outside(e)) dialog.close(); });
    }
  };

  const rulesDialog = $('rules-dialog');
  const settingsDialog = $('settings-dialog');
  wireDialog(rulesDialog);
  wireDialog(settingsDialog);

  $('rules-help-btn').addEventListener('click', () => rulesDialog.showModal());
  $('btn-settings-open').addEventListener('click', () => {
    populateSettingsForm();
    settingsDialog.showModal();
  });
  $('btn-settings-cancel').addEventListener('click', () => settingsDialog.close());

  $('settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!isHost() || state.room?.phase === 'playing') return;
    sendWS({
      type: 'update_rules',
      rules: {
        boardType: $('set-boardType').value,
        timerSeconds: Number($('set-timerSeconds').value),
        minWordLength: Number($('set-minWordLength').value),
        reshuffleWindowSeconds: Number($('set-reshuffleWindowSeconds').value),
        duplicateMissPenalty: Number($('set-duplicateMissPenalty').value),
        invalidChallengePenalty: Number($('set-invalidChallengePenalty').value),
        allowCrossing: !$('set-noCrossing').checked,
        allowPlayerPhotoScan: $('set-allowPlayerPhotoScan').checked,
      },
    });
    settingsDialog.close();
  });
}

function populateSettingsForm() {
  if (!state.room) return;
  const r = state.room.rules;
  const editable = isHost() && state.room.phase !== 'playing';
  $('settings-host-note').textContent = editable
    ? 'Changes apply to the next round.'
    : state.room.phase === 'playing'
      ? 'Settings are locked while a round is running.'
      : 'Only the room host can edit settings.';

  $('set-boardType').value = r.boardType;
  $('set-timerSeconds').value = String(r.timerSeconds);
  $('set-minWordLength').value = String(r.minWordLength);
  $('set-reshuffleWindowSeconds').value = String(r.reshuffleWindowSeconds);
  $('set-duplicateMissPenalty').value = String(r.duplicateMissPenalty);
  $('set-invalidChallengePenalty').value = String(r.invalidChallengePenalty);
  $('set-noCrossing').checked = !r.allowCrossing;
  $('set-allowPlayerPhotoScan').checked = Boolean(r.allowPlayerPhotoScan);

  for (const el of $('settings-form').querySelectorAll('input, select')) {
    el.disabled = !editable;
  }
  $('btn-settings-save').disabled = !editable;
}

// =========================================================
// WEBSOCKET & ACTIVE GAMES LOBBY
// =========================================================
function sendWS(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function connectWS() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
  state.ws = ws;
  const dot = $('connection-status');
  dot.textContent = 'Connecting...';
  dot.className = 'conn-dot';

  ws.addEventListener('open', () => {
    state.connected = true;
    dot.textContent = 'Online';
    dot.className = 'conn-dot connected';
    if (state.lastJoinPayload && state.room) {
      sendWS({ ...state.lastJoinPayload, mode: 'join', roomCode: state.room.code });
    }
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleServerMessage(msg);
  });

  ws.addEventListener('close', () => {
    state.connected = false;
    dot.textContent = 'Reconnecting...';
    dot.className = 'conn-dot disconnected';
    setTimeout(connectWS, 2000);
  });
}

async function fetchConfigAndLobby() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (!res.ok) return;
    const cfg = await res.json();
    state.aiEnabled = Boolean(cfg.aiEnabled);
    $('server-passcode-row').classList.toggle('hidden', !cfg.requiresServerPasscode);
    if (cfg.dictionaryWords) {
      $('dict-badge').textContent = `${cfg.dictionaryWords.toLocaleString()} Dictionary Words`;
    }
    renderLobbyRooms(cfg.publicRooms || []);
    if (state.room?.phase === 'review') syncAiDrawer();
  } catch {}
}

function renderLobbyRooms(rooms) {
  const list = $('lobby-rooms-list');
  const empty = $('lobby-empty-note');
  list.replaceChildren();
  empty.classList.toggle('hidden', rooms.length > 0);

  for (const r of rooms) {
    const item = document.createElement('div');
    item.className = 'lobby-room-item';

    const meta = document.createElement('div');
    meta.className = 'lobby-room-meta';

    const titleRow = document.createElement('div');
    titleRow.className = 'lobby-room-title';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = r.name;
    const codePill = document.createElement('span');
    codePill.className = 'pill pill-mono';
    codePill.textContent = r.code;
    const sizePill = document.createElement('span');
    sizePill.className = 'pill';
    sizePill.textContent = r.boardType === 'big' ? '5×5 Big' : '4×4 Std';
    titleRow.append(nameSpan, codePill, sizePill);

    const sub = document.createElement('div');
    sub.className = 'muted-text';
    const phaseLabel =
      r.phase === 'playing'
        ? `Round #${r.roundNumber} Playing`
        : r.phase === 'review'
          ? `Round #${r.roundNumber} Review`
          : 'In Lobby';
    const who = r.playerNames?.length ? ` (${r.playerNames.join(', ')})` : '';
    sub.textContent = `${r.playerCount} player${r.playerCount === 1 ? '' : 's'}${who} • ${phaseLabel} • ${formatAge(r.ageMinutes)}${r.hasPasscode ? ' • 🔒' : ''}`;
    meta.append(titleRow, sub);

    const joinBtn = document.createElement('button');
    joinBtn.type = 'button';
    joinBtn.className = 'btn btn-sm btn-join';
    joinBtn.textContent = 'Join →';
    joinBtn.addEventListener('click', () => {
      setEntryMode('join');
      $('input-join-code').value = r.code;
      const nick = $('input-nickname').value.trim();
      if (nick && !r.hasPasscode && $('server-passcode-row').classList.contains('hidden')) {
        $('entry-form').requestSubmit();
      } else {
        (nick ? $('input-join-passcode') : $('input-nickname')).focus();
        showToast(`Selected room ${r.code} — enter your name & click Join!`);
      }
    });

    item.append(meta, joinBtn);
    list.append(item);
  }
}

setInterval(() => {
  if (!state.room) fetchConfigAndLobby();
}, 10_000);

// =========================================================
// ENTRY FORM
// =========================================================
function setEntryMode(mode) {
  state.entryMode = mode;
  const isCreate = mode === 'create';
  $('mode-create-btn').classList.toggle('active', isCreate);
  $('mode-create-btn').setAttribute('aria-selected', String(isCreate));
  $('mode-join-btn').classList.toggle('active', !isCreate);
  $('mode-join-btn').setAttribute('aria-selected', String(!isCreate));
  $('create-fields').classList.toggle('hidden', !isCreate);
  $('join-fields').classList.toggle('hidden', isCreate);

  const banner = $('mode-banner');
  banner.className = `mode-banner ${isCreate ? 'mode-banner-create' : 'mode-banner-join'}`;
  banner.replaceChildren();
  const strong = document.createElement('strong');
  strong.textContent = isCreate ? 'Creating a New Room' : 'Joining an Existing Room';
  banner.append(
    strong,
    document.createTextNode(
      isCreate
        ? ' — pick board size & invite family, or let them join from the Lobby.'
        : ' — enter the 4-letter Room Code (or click any room in the Lobby on the left).'
    )
  );

  const submitBtn = $('entry-submit-btn');
  submitBtn.textContent = isCreate ? 'Create & Enter Room' : 'Join Room →';
  submitBtn.classList.toggle('btn-primary', isCreate);
  submitBtn.classList.toggle('btn-join', !isCreate);
  $('entry-error').classList.add('hidden');
}

function initEntryForm() {
  $('mode-create-btn').addEventListener('click', () => setEntryMode('create'));
  $('mode-join-btn').addEventListener('click', () => setEntryMode('join'));
  $('btn-refresh-lobby').addEventListener('click', () => {
    fetchConfigAndLobby();
    showToast('Lobby refreshed!');
  });

  try {
    const savedNick = localStorage.getItem('boggle-nick');
    if (savedNick) $('input-nickname').value = savedNick;
  } catch {}

  const params = new URLSearchParams(window.location.search);
  const invitedRoom = params.get('room');
  if (invitedRoom) {
    setEntryMode('join');
    $('input-join-code').value = invitedRoom.toUpperCase().slice(0, 12);
    $('input-nickname').focus();
  } else {
    setEntryMode('create');
  }

  $('entry-form').addEventListener('submit', (e) => {
    e.preventDefault();
    $('entry-error').classList.add('hidden');
    if (!state.connected) {
      showEntryError('Still connecting to server — try again in a second.');
      return;
    }
    const nickname = $('input-nickname').value.trim();
    if (!nickname) {
      showEntryError('Please enter your name.');
      return;
    }
    try { localStorage.setItem('boggle-nick', nickname); } catch {}

    const payload = {
      type: 'join_room',
      mode: state.entryMode,
      nickname,
      inputMode: 'touch',
      serverPasscode: $('input-server-passcode').value,
    };

    if (state.entryMode === 'create') {
      payload.boardType = document.querySelector('input[name="boardType"]:checked')?.value || 'big';
      payload.roomName = $('input-room-name').value.trim() || `${nickname}'s Boggle`;
      payload.roomCode = $('input-create-code').value.trim();
      payload.roomPasscode = $('input-create-passcode').value;
      payload.isPrivate = !$('input-list-in-lobby').checked;
    } else {
      payload.roomCode = $('input-join-code').value.trim();
      payload.roomPasscode = $('input-join-passcode').value;
      if (!payload.roomCode) {
        showEntryError('Please enter the room code.');
        return;
      }
    }

    state.lastJoinPayload = payload;
    sendWS(payload);
  });
}

function showEntryError(msg) {
  const el = $('entry-error');
  el.textContent = msg;
  el.classList.remove('hidden');
}

// =========================================================
// SERVER MESSAGES
// =========================================================
function handleServerMessage(msg) {
  switch (msg.type) {
    case 'join_error':
      if (state.room) {
        // Server restarted or room expired while we were inside it — cleanly return to Lobby!
        leaveRoom(false);
        showToast(msg.message || 'Room session expired — please create or rejoin a room.', 4500);
      }
      showEntryError(msg.message || 'Could not join room.');
      if (msg.code === 'SERVER_PASSCODE') $('server-passcode-row').classList.remove('hidden');
      break;

    case 'joined':
      state.clientId = msg.clientId;
      state.sessionSecret = msg.sessionSecret || null;
      state.room = msg.room;
      state.serverClockOffset = (msg.room.serverNow || Date.now()) - Date.now();
      enterRoom(msg);
      break;

    case 'room_state':
      state.room = msg.room;
      state.serverClockOffset = (msg.room.serverNow || Date.now()) - Date.now();
      if (state.room.phase !== 'review') abortAiRecording();
      syncRoomUI();
      break;

    case 'round_started':
      abortAiRecording();
      $('ai-result-line').classList.add('hidden');
      $('lookup-banner').classList.add('hidden');
      clearTrace();
      clearHighlight();
      sfx.shake();
      showToast(`Round #${msg.roundNumber} started!`);
      break;

    case 'board_reshuffled':
      clearTrace();
      clearHighlight();
      sfx.shake();
      showToast('Board reshuffled! Timer reset.');
      break;

    case 'round_review_started':
      clearTrace();
      $('ai-result-line').classList.add('hidden');
      sfx.buzzer();
      showToast("Time's up! Tally paper scores & challenge any disputed words.");
      break;

    case 'word_feedback':
      showWordFeedback(msg);
      break;

    case 'lookup_result':
      showLookupBanner(msg);
      break;

    case 'highlight_word':
      highlightBoardPath(msg.path, msg.valid, msg.word);
      break;

    case 'challenge_result':
      if (msg.path) highlightBoardPath(msg.path, msg.result.valid, msg.result.word);
      showChallengeBanner(msg);
      showToast(msg.result.text, 5000);
      if (msg.result.valid) sfx.wordAdded();
      else sfx.warn();
      break;

    case 'chat':
      appendChat(msg.message);
      break;

    case 'error':
      showToast(msg.message || 'Action could not be completed.');
      break;

    case 'rtc_peers':
      videoChat.handleExistingPeers(msg.peers);
      break;
    case 'rtc_peer_joined':
      videoChat.handlePeerJoined(msg.peer);
      break;
    case 'rtc_peer_left':
      videoChat.handlePeerLeft(msg.peerId);
      break;
    case 'rtc_media_state':
      videoChat.handleMediaState(msg.peerId, msg.audioEnabled, msg.videoEnabled);
      break;
    case 'rtc_signal':
      videoChat.handleSignal(msg.from, msg.fromNickname, msg.signal);
      break;

    default:
      break;
  }
}

// =========================================================
// ROOM LIFECYCLE & UI SYNC
// =========================================================
function isHost() {
  return Boolean(state.room && state.room.hostId === state.clientId);
}

function getMe() {
  return state.room?.players.find((p) => p.id === state.clientId) || null;
}

function getOrderedPlayersByTeam() {
  if (!state.room) return [];
  const ordered = [];
  for (const t of state.room.teams) {
    for (const p of state.room.players) {
      if (p.teamId === t.id) ordered.push({ ...p, teamName: t.name, teamColor: t.color });
    }
  }
  return ordered;
}

function enterRoom(joinedMsg) {
  $('entry-view').classList.add('hidden');
  $('room-view').classList.remove('hidden');
  $('room-pill').classList.remove('hidden');
  $('board-badge').classList.remove('hidden');
  $('copy-invite-btn').classList.remove('hidden');
  $('leave-room-btn').classList.remove('hidden');
  $('room-code-display').textContent = state.room.code;

  const url = new URL(window.location.href);
  url.searchParams.set('room', state.room.code);
  window.history.replaceState({}, '', url);

  $('chat-messages').replaceChildren();
  for (const m of joinedMsg.chatHistory || []) appendChat(m);

  syncRoomUI();
  showToast(`Joined room ${state.room.code}!`);
}

function leaveRoom(notifyServer = true) {
  abortAiRecording();
  videoChat.leave();
  if (notifyServer) sendWS({ type: 'leave_room' });
  state.room = null;
  state.clientId = null;
  state.sessionSecret = null;
  state.lastJoinPayload = null;
  clearTrace();
  clearHighlight();

  $('room-view').classList.add('hidden');
  $('room-pill').classList.add('hidden');
  $('board-badge').classList.add('hidden');
  $('copy-invite-btn').classList.add('hidden');
  $('leave-room-btn').classList.add('hidden');
  $('entry-view').classList.remove('hidden');

  const url = new URL(window.location.href);
  url.searchParams.delete('room');
  window.history.replaceState({}, '', url);
  fetchConfigAndLobby();
}

function syncRoomUI() {
  if (!state.room) return;
  const r = state.room;
  const host = isHost();
  const isBig = r.rules.boardType === 'big';

  $('board-badge').textContent = isBig ? 'Big 5×5' : 'Standard 4×4';
  $('rule-summary-text').textContent =
    `${isBig ? '5×5' : '4×4'} • ${r.rules.minWordLength}+ letters • ${r.rules.allowCrossing ? 'Crossing OK' : 'No crossing'}`;

  if (r.phase === 'lobby') {
    $('round-label').textContent = 'Lobby — Ready';
  } else if (r.phase === 'playing') {
    $('round-label').textContent = `Round #${r.roundNumber} — Playing`;
  } else {
    $('round-label').textContent = `Round #${r.roundNumber} — Review & Scoring`;
  }

  $('btn-start-round').classList.toggle('hidden', r.phase === 'playing');
  $('btn-start-round').disabled = !host;
  $('btn-start-round').textContent =
    r.roundNumber === 0 ? 'Shake & Start Round' : `Start Round #${r.roundNumber + 1}`;
  $('btn-end-round').classList.toggle('hidden', r.phase !== 'playing' || !host);
  $('btn-reset-match').classList.toggle('hidden', !host);

  $('tray-placeholder').classList.toggle('hidden', Boolean(r.board));
  $('play-panel').classList.toggle('hidden', r.phase === 'review');
  $('review-panel').classList.toggle('hidden', r.phase !== 'review');

  renderBoard();
  renderMyWords();
  renderTeamsPanel();
  renderLeaderboard();
  if (r.phase === 'review') {
    renderReviewPanel();
  }
  updateClockUI();
}

// =========================================================
// BOARD RENDERING & ALWAYS-ON TOUCH / MOUSE TRACING
// =========================================================
function visualToCanonical(vr, vc, size, rot) {
  if (rot === 90) return [size - 1 - vc, vr];
  if (rot === 180) return [size - 1 - vr, size - 1 - vc];
  if (rot === 270) return [vc, size - 1 - vr];
  return [vr, vc];
}

function canonicalToVisual(cr, cc, size, rot) {
  if (rot === 90) return [cc, size - 1 - cr];
  if (rot === 180) return [size - 1 - cr, size - 1 - cc];
  if (rot === 270) return [size - 1 - cc, cr];
  return [cr, cc];
}

function renderBoard() {
  const tray = $('boggle-tray');
  const grid = $('dice-grid');
  const board = state.room?.board;
  if (!board) {
    grid.replaceChildren();
    $('path-svg').replaceChildren();
    return;
  }

  const size = board.size;
  tray.classList.toggle('size-4', size === 4);
  tray.classList.toggle('size-5', size === 5);

  grid.replaceChildren();
  const activeSet = new Set(state.tracePath.map(([r, c]) => `${r},${c}`));
  const hlSet = new Set((state.highlightPath?.path || []).map(([r, c]) => `${r},${c}`));

  for (let vr = 0; vr < size; vr++) {
    for (let vc = 0; vc < size; vc++) {
      const [cr, cc] = visualToCanonical(vr, vc, size, state.boardRotation);
      const letter = board.letters[cr][cc];
      const dieRot = state.tiltedDice ? (board.rotations[cr][cc] + state.boardRotation) % 360 : 0;

      const tile = document.createElement('div');
      tile.className = 'die-tile';
      const key = `${cr},${cc}`;

      if (activeSet.has(key)) tile.classList.add('selected');
      if (hlSet.has(key)) {
        tile.classList.add(state.highlightPath.valid ? 'hl-valid' : 'hl-invalid');
      }

      const span = document.createElement('span');
      span.className = 'die-letter';
      span.textContent = letter === 'QU' ? 'Qu' : letter;
      if (dieRot) span.style.transform = `rotate(${dieRot}deg)`;
      tile.append(span);

      tile.addEventListener('pointerdown', (e) => onDiePointerDown(e, cr, cc));
      tile.addEventListener('pointerenter', () => onDiePointerEnter(cr, cc));

      grid.append(tile);
    }
  }

  drawPathSvg();
  updateTraceBar();
}

function drawPathSvg() {
  const svg = $('path-svg');
  svg.replaceChildren();
  const board = state.room?.board;
  if (!board) return;

  const activePath = state.highlightPath?.path || state.tracePath;
  if (!activePath || activePath.length < 2) return;

  const size = board.size;
  const pts = activePath.map(([cr, cc]) => {
    const [vr, vc] = canonicalToVisual(cr, cc, size, state.boardRotation);
    const x = ((vc + 0.5) / size) * 100;
    const y = ((vr + 0.5) / size) * 100;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });

  const polyline = document.createElementNS(SVG_NS, 'polyline');
  polyline.setAttribute('points', pts.join(' '));
  polyline.setAttribute('fill', 'none');
  polyline.setAttribute(
    'stroke',
    state.highlightPath
      ? state.highlightPath.valid
        ? '#16a34a'
        : '#dc2626'
      : '#f59e0b'
  );
  polyline.setAttribute('stroke-width', '2.4');
  polyline.setAttribute('stroke-linecap', 'round');
  polyline.setAttribute('stroke-linejoin', 'round');
  polyline.setAttribute('opacity', '0.88');
  svg.append(polyline);
}

// Touch / mouse tracing is ALWAYS active during a playing round!
function onDiePointerDown(e, cr, cc) {
  if (state.room?.phase !== 'playing') return;
  e.preventDefault();
  clearHighlight();

  if (
    state.tracePath.length > 0 &&
    state.tracePath[state.tracePath.length - 1][0] === cr &&
    state.tracePath[state.tracePath.length - 1][1] === cc
  ) {
    state.tracePath.pop();
    renderBoard();
    return;
  }

  const check = canExtendPath(
    state.tracePath,
    cr,
    cc,
    state.room.board.size,
    state.room.rules.allowCrossing
  );
  if (check.ok) {
    state.tracePath.push([cr, cc]);
    sfx.tap();
  } else if (check.reason === 'diagonal_crossing') {
    warnCrossing();
  } else {
    state.tracePath = [[cr, cc]];
    sfx.tap();
  }
  state.isPointerDragging = true;
  renderBoard();
}

function onDiePointerEnter(cr, cc) {
  if (!state.isPointerDragging || state.room?.phase !== 'playing') return;
  if (state.tracePath.length >= 2) {
    const [pr, pc] = state.tracePath[state.tracePath.length - 2];
    if (pr === cr && pc === cc) {
      state.tracePath.pop();
      renderBoard();
      return;
    }
  }
  const check = canExtendPath(
    state.tracePath,
    cr,
    cc,
    state.room.board.size,
    state.room.rules.allowCrossing
  );
  if (check.ok) {
    state.tracePath.push([cr, cc]);
    sfx.tap();
    renderBoard();
  } else if (check.reason === 'diagonal_crossing') {
    warnCrossing();
  }
}

function warnCrossing() {
  sfx.warn();
  const tray = $('boggle-tray');
  tray.classList.remove('shake-warn');
  void tray.offsetWidth;
  tray.classList.add('shake-warn');
  showToast('No diagonal X-crossing allowed!', 1500);
}

function clearTrace() {
  state.tracePath = [];
  state.isPointerDragging = false;
  renderBoard();
}

function submitCurrentTrace() {
  if (!state.room?.board || state.tracePath.length === 0) return;
  const word = pathToWord(state.room.board.letters, state.tracePath);
  sendWS({ type: 'submit_word', word });
  clearTrace();
}

function highlightBoardPath(path, valid, word) {
  clearTimeout(state.highlightTimer);
  state.highlightPath = { path, valid, word };
  renderBoard();
  state.highlightTimer = setTimeout(() => clearHighlight(), 4500);
}

function clearHighlight() {
  clearTimeout(state.highlightTimer);
  state.highlightPath = null;
  renderBoard();
}

function updateTraceBar() {
  const wordEl = $('trace-word');
  const hintEl = $('trace-hint');
  const actionsEl = $('trace-actions');

  if (state.highlightPath) {
    wordEl.textContent = state.highlightPath.word || '';
    hintEl.textContent = state.highlightPath.valid ? 'Valid non-crossing path' : 'Path on board';
    actionsEl.classList.add('hidden');
    return;
  }

  if (state.room?.board && state.tracePath.length > 0) {
    const word = pathToWord(state.room.board.letters, state.tracePath);
    const minLen = state.room.rules.minWordLength;
    const pts = getWordPoints(word, state.room.rules);
    wordEl.textContent = word;
    hintEl.textContent =
      word.length >= minLen ? `${word.length} letters (+${pts} pt${pts === 1 ? '' : 's'})` : `Need ${minLen}+ letters`;
    actionsEl.classList.remove('hidden');
    return;
  }

  wordEl.textContent = '';
  hintEl.textContent =
    state.room?.phase === 'playing'
      ? 'Click/drag dice, type below, or write on paper (no diagonal crossing)'
      : '';
  actionsEl.classList.add('hidden');
}

// =========================================================
// CLOCK & 20-SECOND RESHUFFLE VOTE
// =========================================================
function updateClockUI() {
  const r = state.room;
  const clockEl = $('timer-display');
  const reshuffleBar = $('reshuffle-bar');
  if (!r) return;

  if (r.phase !== 'playing' || !r.endsAt) {
    const secs = r.rules.timerSeconds || 180;
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(secs % 60).padStart(2, '0');
    clockEl.textContent = r.phase === 'review' ? '00:00' : `${mm}:${ss}`;
    clockEl.classList.remove('urgent');
    reshuffleBar.classList.add('hidden');
    return;
  }

  const nowServer = Date.now() + state.serverClockOffset;
  const remSec = Math.max(0, Math.ceil((r.endsAt - nowServer) / 1000));
  const mm = String(Math.floor(remSec / 60)).padStart(2, '0');
  const ss = String(remSec % 60).padStart(2, '0');
  clockEl.textContent = `${mm}:${ss}`;
  clockEl.classList.toggle('urgent', remSec <= 15 && remSec > 0);

  if (remSec <= 10 && remSec > 0 && remSec !== state.lastTickSec) {
    state.lastTickSec = remSec;
    sfx.tick();
  }

  if (r.reshuffleEndsAt && nowServer < r.reshuffleEndsAt) {
    const resRem = Math.max(1, Math.ceil((r.reshuffleEndsAt - nowServer) / 1000));
    reshuffleBar.classList.remove('hidden');
    $('reshuffle-countdown').textContent = `${resRem}s left`;
    $('reshuffle-tally').textContent = `(${r.reshuffleTeamsAgreed}/${r.reshuffleTeamsTotal} teams agreed)`;
    const myVote = r.reshuffleVotes.includes(state.clientId);
    $('btn-vote-reshuffle').textContent = myVote ? 'Voted ✓ (Undo)' : 'Vote Reshuffle';
  } else {
    reshuffleBar.classList.add('hidden');
  }
}

setInterval(updateClockUI, 250);

// =========================================================
// MY WORDS & SIMPLIFIED PAPER-FIRST REVIEW PANEL
// =========================================================
function showWordFeedback(msg) {
  const el = $('word-feedback');
  el.classList.remove('hidden', 'ok', 'err');
  el.classList.add(msg.ok ? 'ok' : 'err');
  el.textContent = msg.ok ? `Added "${msg.word}" (kept unverified until challenged)` : `${msg.word}: ${msg.message}`;
  if (msg.ok) sfx.wordAdded();
  else sfx.warn();
}

function renderMyWords() {
  if (!state.room) return;
  const words = state.room.myWords || [];
  $('my-words-count').textContent = String(words.length);
  const list = $('my-words-list');
  list.replaceChildren();
  for (const item of words) {
    const chip = document.createElement('span');
    chip.className = 'word-chip';
    chip.append(document.createTextNode(item.word));
    if (state.room.phase === 'playing') {
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'chip-x';
      x.textContent = '×';
      x.title = 'Remove word';
      x.addEventListener('click', () => sendWS({ type: 'remove_word', id: item.id }));
      chip.append(x);
    }
    list.append(chip);
  }
}

function showLookupBanner(res) {
  const el = $('lookup-banner');
  el.classList.remove('hidden', 'valid', 'invalid');
  const ok = res.meetsLength && res.validInDict && res.onBoard;
  el.classList.add(ok ? 'valid' : 'invalid');
  const dictLabel = res.validInDict ? 'YES (in 274k dictionary)' : 'NO (not in dictionary)';
  const boardLabel = res.onBoard ? 'YES (legal non-crossing path)' : 'NO (not on board / crosses)';
  if (ok) {
    const pts = getWordPoints(res.word, state.room.rules);
    el.textContent = `✅ "${res.word}" is VALID (${pts} pt${pts === 1 ? '' : 's'}) — Dictionary: ${dictLabel} • Board: ${boardLabel}.`;
  } else {
    const lenNote = res.meetsLength ? '' : ` • Length: NO (under ${res.minWordLength} letters)`;
    el.textContent = `❌ "${res.word}" is INVALID — Dictionary: ${dictLabel} • Board: ${boardLabel}${lenNote}.`;
  }
}

function showChallengeBanner(msg) {
  const el = $('lookup-banner');
  el.classList.remove('hidden', 'valid', 'invalid');
  const ok = Boolean(msg.valid ?? msg.result?.valid);
  el.classList.add(ok ? 'valid' : 'invalid');
  const dictLabel = msg.validInDict ? 'YES' : 'NO';
  const boardLabel = msg.onBoard ? 'YES' : 'NO';
  if (ok) {
    el.textContent = `✅ CHALLENGE VERDICT: "${msg.word}" (${msg.targetPlayer}) is VALID! Dictionary: ${dictLabel} • Board Path: ${boardLabel} (0 penalty).`;
  } else {
    el.textContent = `❌ CHALLENGE VERDICT: "${msg.word}" (${msg.targetPlayer}) is INVALID! Dictionary: ${dictLabel} • Board Path: ${boardLabel} → ${formatScore(msg.penalty)} pts to ${msg.targetPlayer}.`;
  }
}

function renderReviewPanel() {
  const r = state.room;
  const rev = r?.review;
  if (!rev) return;

  $('review-round-num').textContent = String(r.roundNumber);
  const commitBtn = $('btn-commit-round');
  commitBtn.disabled = !isHost() || rev.roundCommitted;
  commitBtn.textContent = rev.roundCommitted ? 'Round Scores Locked ✓' : 'Lock Round Scores';

  // Populate challenge player dropdown
  const selectEl = $('review-player-select');
  const prevSel = selectEl.value;
  selectEl.replaceChildren();
  const ordered = getOrderedPlayersByTeam();
  for (const p of ordered) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.nickname} (${p.teamName})`;
    selectEl.append(opt);
  }
  if (ordered.some((p) => p.id === prevSel)) selectEl.value = prevSel;

  // Render Private Word List Card (ONLY visible to the player who typed/traced them!)
  const myRevWords = rev.myWords || [];
  const privCard = $('my-private-review-card');
  privCard.classList.toggle('hidden', myRevWords.length === 0);
  $('my-review-words-count').textContent = String(myRevWords.length);
  const privList = $('my-review-words-list');
  privList.replaceChildren();
  const locked = rev.roundCommitted;
  for (const w of myRevWords) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'word-chip clickable';
    if (w.crossedOff) chip.classList.add('crossed');
    if (w.challenged && w.challengeValid === true) chip.classList.add('challenged-valid');
    if (w.challenged && w.challengeValid === false) chip.classList.add('challenged-invalid');
    chip.textContent = w.challenged
      ? w.challengeValid
        ? `✓ ${w.word}`
        : `✗ ${w.word}`
      : w.word;
    chip.title = w.challenged
      ? w.challengeValid
        ? 'Challenged aloud -> VALID (click to show path on board)'
        : `Challenged aloud -> INVALID (${w.challengeReason})`
      : 'Click to cross off if another team also has this word';
    chip.addEventListener('click', () => {
      if (w.challenged && w.path) {
        highlightBoardPath(w.path, w.challengeValid, w.word);
      } else if (!locked) {
        sendWS({ type: 'toggle_cross_word', id: w.id });
      }
    });
    privList.append(chip);
  }

  // Render Step 1: Clean Manual Paper Scoreboard (word lists stay PRIVATE; only publicly challenged words appear here!)
  const grid = $('paper-sheet-grid');
  const scored = rev.scored;
  const playerMap = new Map(scored.players.map((p) => [p.id, p]));

  // Preserve any unsaved numeric edits currently typed by the user
  const activeEl = document.activeElement;
  const prevPlayerVals = new Map();
  const prevTeamVals = new Map();
  for (const inp of grid.querySelectorAll('input[data-paper-player]')) {
    if (inp === activeEl || inp.dataset.dirty === '1') {
      prevPlayerVals.set(inp.dataset.paperPlayer, inp.value);
    }
  }
  for (const inp of grid.querySelectorAll('input[data-paper-team]')) {
    if (inp === activeEl || inp.dataset.dirty === '1') {
      prevTeamVals.set(inp.dataset.paperTeam, inp.value);
    }
  }

  grid.replaceChildren();

  for (const t of scored.teams) {
    const card = document.createElement('div');
    card.className = 'paper-team-card';
    card.style.borderTop = `4px solid ${t.color}`;

    const head = document.createElement('div');
    head.className = 'paper-team-head';
    const tName = document.createElement('span');
    tName.textContent = t.name;
    const tTotal = document.createElement('span');
    tTotal.className = 'paper-team-total';
    tTotal.textContent = `Team: ${formatScore(t.roundScore)} pts`;
    head.append(tName, tTotal);
    card.append(head);

    const updateLiveTeamTotal = () => {
      let sum = 0;
      for (const pId of t.memberIds) {
        const p = playerMap.get(pId);
        const pInp = card.querySelector(`input[data-paper-player="${pId}"]`);
        sum += (Number(pInp?.value) || 0) + (p?.challengePenaltyTotal || 0);
      }
      const mInp = card.querySelector(`input[data-paper-team="${t.id}"]`);
      sum += Number(mInp?.value) || 0;
      tTotal.textContent = `Team: ${formatScore(roundScore(sum))} pts`;
    };

    for (const pid of t.memberIds) {
      const p = playerMap.get(pid);
      if (!p) continue;
      const pSec = document.createElement('div');
      pSec.className = 'paper-player-section';

      const row = document.createElement('label');
      row.className = 'paper-player-row';
      const span = document.createElement('span');
      span.textContent = p.wordCount > 0 ? `${p.nickname} (${p.wordCount} words)` : p.nickname;
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.step = '0.25';
      inp.disabled = locked;
      inp.dataset.paperPlayer = p.id;
      inp.value = prevPlayerVals.has(p.id) ? prevPlayerVals.get(p.id) : String(p.paperScore || 0);
      inp.addEventListener('input', () => {
        inp.dataset.dirty = '1';
        updateLiveTeamTotal();
      });
      row.append(span, inp);
      pSec.append(row);

      if (p.challengePenaltyTotal !== 0) {
        const penDiv = document.createElement('div');
        penDiv.className = 'player-penalties';
        penDiv.textContent = `Challenge penalties: ${formatScore(p.challengePenaltyTotal)} pts (auto-applied)`;
        pSec.append(penDiv);
      }

      // Show ONLY publicly challenged words for this player (never expose anyone's private unchallenged list!)
      if (p.challengedWords && p.challengedWords.length > 0) {
        const wWrap = document.createElement('div');
        wWrap.className = 'word-chips';
        for (const w of p.challengedWords) {
          const chip = document.createElement('span');
          chip.className = `word-chip clickable ${w.valid ? 'challenged-valid' : 'challenged-invalid'}`;
          chip.textContent = w.valid ? `✓ ${w.word}` : `✗ ${w.word} (${formatScore(r.rules.invalidChallengePenalty)})`;
          chip.title = w.valid
            ? 'Challenged -> VALID (click to show path on board)'
            : `Challenged -> INVALID (${w.reason})`;
          if (w.path) {
            chip.addEventListener('click', () => highlightBoardPath(w.path, w.valid, w.word));
          }
          wWrap.append(chip);
        }
        pSec.append(wWrap);
      }

      card.append(pSec);
    }

    // Team -0.5 Misses quick control
    const missRow = document.createElement('div');
    missRow.className = 'miss-row';
    const missLbl = document.createElement('span');
    missLbl.className = 'muted-text';
    missLbl.textContent = '2-Team Misses (-0.5)';

    const missControls = document.createElement('div');
    missControls.className = 'miss-controls';

    const missInp = document.createElement('input');
    missInp.type = 'number';
    missInp.step = '0.5';
    missInp.disabled = locked;
    missInp.dataset.paperTeam = t.id;
    missInp.value = prevTeamVals.has(t.id) ? prevTeamVals.get(t.id) : String(t.teamPenaltyTotal || 0);
    missInp.addEventListener('input', () => {
      missInp.dataset.dirty = '1';
      updateLiveTeamTotal();
    });

    const minusBtn = document.createElement('button');
    minusBtn.type = 'button';
    minusBtn.className = 'btn btn-xs btn-warning';
    minusBtn.textContent = '-0.5';
    minusBtn.disabled = locked;
    minusBtn.title = 'Add one -0.5 missed shared word penalty';
    minusBtn.addEventListener('click', () => {
      const nextVal = roundScore((Number(missInp.value) || 0) + (r.rules.duplicateMissPenalty ?? -0.5));
      missInp.value = String(nextVal);
      missInp.dataset.dirty = '1';
      updateLiveTeamTotal();
    });

    missControls.append(minusBtn, missInp);
    missRow.append(missLbl, missControls);
    card.append(missRow);

    updateLiveTeamTotal();
    grid.append(card);
  }

  $('btn-save-paper-sheet').disabled = locked;
  $('btn-challenge-word').disabled = locked;

  // Challenge log
  const cBox = $('challenge-log-box');
  cBox.replaceChildren();
  cBox.classList.toggle('hidden', rev.challengeLog.length === 0);
  for (const c of rev.challengeLog) {
    const row = document.createElement('div');
    row.className = `challenge-entry ${c.valid ? 'valid' : 'invalid'}`;
    row.textContent = c.text;
    cBox.append(row);
  }

  // Top Words Hiding on This Board
  const missed = rev.missedBoardWords || [];
  $('missed-words-count').textContent = String(missed.length);
  const mList = $('missed-words-list');
  mList.replaceChildren();
  for (const item of missed) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'word-chip clickable';
    chip.textContent = `${item.word} (${item.word.length}L)`;
    chip.addEventListener('click', () => highlightBoardPath(item.path, true, item.word));
    mList.append(chip);
  }

  // Host-only AI captured words preview (spoken/scanned words captured during review)
  const aiCapList = $('ai-captured-list');
  const aiCap = rev.aiCaptured || [];
  aiCapList.replaceChildren();
  aiCapList.classList.toggle('hidden', aiCap.length === 0);
  for (const item of aiCap) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'word-chip clickable';
    if (item.challenged && item.challengeValid === true) btn.classList.add('challenged-valid');
    if (item.challenged && item.challengeValid === false) btn.classList.add('challenged-invalid');
    btn.textContent = `${item.playerName}: ${item.word}`;
    btn.title = 'Click to load into Dictionary Check & Challenge box';
    btn.addEventListener('click', () => {
      $('review-word-input').value = item.word;
      $('review-player-select').value = item.playerId;
      $('review-word-input').focus();
    });
    aiCapList.append(btn);
  }

  syncAiDrawer();
}

// =========================================================
// TEAMS, CHAT, LEADERBOARD & VIDEO CONTROLS
// =========================================================
function renderTeamsPanel() {
  if (!state.room) return;
  const panel = $('teams-panel');
  panel.replaceChildren();
  const me = getMe();

  for (const t of state.room.teams) {
    const members = state.room.players.filter((p) => p.teamId === t.id);
    const box = document.createElement('div');
    box.className = 'team-box';
    box.style.borderLeftColor = t.color;

    const head = document.createElement('div');
    head.className = 'team-box-head';

    const title = document.createElement('strong');
    title.textContent = `${t.name} (${formatScore(t.matchScore)} pts)`;
    head.append(title);

    if (me && me.teamId !== t.id && state.room.phase !== 'playing') {
      const joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      joinBtn.className = 'btn btn-sm';
      joinBtn.textContent = 'Join';
      joinBtn.addEventListener('click', () => sendWS({ type: 'set_team', teamId: t.id }));
      head.append(joinBtn);
    }

    const memWrap = document.createElement('div');
    memWrap.className = 'team-box-members';
    if (members.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted-text';
      empty.textContent = 'Open (2 spots)';
      memWrap.append(empty);
    } else {
      for (const m of members) {
        const row = document.createElement('div');
        row.className = 'member-row';
        const left = document.createElement('span');
        left.textContent = `${m.nickname}${m.isHost ? ' ★' : ''}${m.inVideo ? ' 📹' : ''}`;
        const right = document.createElement('span');
        right.className = 'muted-text';
        right.textContent = `${formatScore(m.matchScore)} pts`;
        row.append(left, right);
        memWrap.append(row);
      }
    }

    box.append(head, memWrap);
    panel.append(box);
  }
}

function appendChat(msg) {
  const box = $('chat-messages');
  const row = document.createElement('div');
  if (msg.kind === 'system') {
    row.className = 'chat-sys';
    row.textContent = msg.text;
  } else {
    const strong = document.createElement('strong');
    strong.textContent = `${msg.sender}: `;
    row.append(strong, document.createTextNode(msg.text));
  }
  box.append(row);
  while (box.childElementCount > 100) box.firstElementChild.remove();
  box.scrollTop = box.scrollHeight;
}

function renderLeaderboard() {
  const lb = state.room?.leaderboard;
  const box = $('leaders-content');
  box.replaceChildren();
  if (!lb || (lb.teams.length === 0 && lb.players.length === 0)) {
    const p = document.createElement('p');
    p.className = 'muted-text';
    p.textContent = 'Lock in a round to record all-time family scores!';
    box.append(p);
    return;
  }

  const h1 = document.createElement('strong');
  h1.textContent = 'Top Teams';
  box.append(h1);
  for (const t of lb.teams.slice(0, 6)) {
    const row = document.createElement('div');
    row.className = 'leader-row';
    const l = document.createElement('span');
    l.textContent = `${t.name} (${t.roundWins} wins)`;
    const r = document.createElement('strong');
    r.textContent = `${formatScore(t.totalPoints)} pts`;
    row.append(l, r);
    box.append(row);
  }

  const h2 = document.createElement('strong');
  h2.textContent = 'Top Players';
  h2.style.display = 'block';
  h2.style.marginTop = '10px';
  box.append(h2);
  for (const p of lb.players.slice(0, 8)) {
    const row = document.createElement('div');
    row.className = 'leader-row';
    const l = document.createElement('span');
    l.textContent = `${p.name} (${p.roundsPlayed} rds)`;
    const r = document.createElement('strong');
    r.textContent = `${formatScore(p.totalPoints)} pts`;
    row.append(l, r);
    box.append(row);
  }
}

function syncVideoButtons() {
  const joined = videoChat.joined;
  const micBtn = $('btn-toggle-mic');
  const camBtn = $('btn-toggle-cam');

  $('btn-join-video').classList.toggle('hidden', joined);
  $('btn-join-audio').classList.toggle('hidden', joined);
  micBtn.classList.toggle('hidden', !joined || !videoChat.hasMicTrack());
  camBtn.classList.toggle('hidden', !joined || !videoChat.hasCamTrack());
  $('btn-leave-video').classList.toggle('hidden', !joined);

  micBtn.textContent = videoChat.audioEnabled ? '🎤 Mic ON' : '🔇 Mic OFF';
  micBtn.setAttribute('aria-pressed', String(videoChat.audioEnabled));
  micBtn.classList.toggle('btn-media-on', videoChat.audioEnabled);
  micBtn.classList.toggle('btn-media-off', !videoChat.audioEnabled);

  camBtn.textContent = videoChat.videoEnabled ? '📹 Cam ON' : '🚫 Cam OFF';
  camBtn.setAttribute('aria-pressed', String(videoChat.videoEnabled));
  camBtn.classList.toggle('btn-media-on', videoChat.videoEnabled);
  camBtn.classList.toggle('btn-media-off', !videoChat.videoEnabled);

  const hint = $('video-status-hint');
  hint.classList.toggle('hidden', joined && (videoChat.hasCamTrack() || videoChat.peers.size > 0));
  if (joined && !videoChat.hasCamTrack() && videoChat.peers.size === 0) {
    hint.textContent = videoChat.hasMicTrack()
      ? 'Connected with audio only — waiting for family...'
      : 'Connected in Watch & Listen mode — waiting for family...';
  } else if (!joined) {
    hint.textContent = 'Click Join Video to see & hear family right here while playing!';
  }
}

function collectAndSendPaperScores() {
  const playerScores = {};
  const teamPenalties = {};
  for (const inp of $('paper-sheet-grid').querySelectorAll('input[data-paper-player]')) {
    playerScores[inp.dataset.paperPlayer] = Number(inp.value) || 0;
    inp.dataset.dirty = '';
  }
  for (const inp of $('paper-sheet-grid').querySelectorAll('input[data-paper-team]')) {
    teamPenalties[inp.dataset.paperTeam] = Number(inp.value) || 0;
    inp.dataset.dirty = '';
  }
  sendWS({ type: 'set_paper_scores', playerScores, teamPenalties });
}

// =========================================================
// EVENT LISTENERS
// =========================================================
function initEventListeners() {
  window.addEventListener('pointerup', () => {
    if (!state.isPointerDragging) return;
    state.isPointerDragging = false;
    if (state.room?.phase === 'playing' && state.tracePath.length >= 2) {
      const word = pathToWord(state.room.board.letters, state.tracePath);
      if (word.length >= state.room.rules.minWordLength) {
        submitCurrentTrace();
      }
    }
  });

  $('copy-invite-btn').addEventListener('click', async () => {
    if (!state.room) return;
    const url = `${window.location.origin}/?room=${encodeURIComponent(state.room.code)}`;
    try {
      await navigator.clipboard.writeText(url);
      showToast(`Invite link copied! (${url})`);
    } catch {
      showToast(`Share room code: ${state.room.code}`);
    }
  });

  $('leave-room-btn').addEventListener('click', () => leaveRoom(true));
  $('btn-start-round').addEventListener('click', () => sendWS({ type: 'start_round' }));
  $('btn-end-round').addEventListener('click', () => sendWS({ type: 'end_round' }));
  $('btn-vote-reshuffle').addEventListener('click', () => sendWS({ type: 'vote_reshuffle' }));
  $('btn-submit-trace').addEventListener('click', submitCurrentTrace);
  $('btn-clear-trace').addEventListener('click', clearTrace);

  $('btn-rotate-board').addEventListener('click', () => {
    state.boardRotation = (state.boardRotation + 90) % 360;
    renderBoard();
  });

  $('btn-tilt-toggle').addEventListener('click', () => {
    state.tiltedDice = !state.tiltedDice;
    $('btn-tilt-toggle').textContent = state.tiltedDice ? 'Dice: Tilted' : 'Dice: Upright';
    renderBoard();
  });

  // Live board path trace while typing in Text Box
  $('text-word-input').addEventListener('input', (e) => {
    if (state.room?.phase !== 'playing' || !state.room.board) return;
    const w = normalizeWord(e.currentTarget.value);
    if (!w) {
      state.tracePath = [];
      renderBoard();
      return;
    }
    const found = findWordPath(state.room.board.letters, w, {
      allowCrossing: state.room.rules.allowCrossing,
    });
    state.tracePath = found || [];
    renderBoard();
  });

  $('text-word-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('text-word-input');
    const word = input.value.trim();
    if (!word) return;
    sendWS({ type: 'submit_word', word });
    input.value = '';
    clearTrace();
  });

  // Step 1: Paper Score Sheet submit + Lock Round
  $('paper-sheet-form').addEventListener('submit', (e) => {
    e.preventDefault();
    collectAndSendPaperScores();
    showToast('Round scores saved!');
  });

  $('btn-commit-round').addEventListener('click', () => {
    collectAndSendPaperScores();
    setTimeout(() => sendWS({ type: 'commit_round' }), 60);
  });

  // Step 2: Pure Dictionary Check & Challenge (-0.25) — NO adding words!
  $('lookup-challenge-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const word = $('review-word-input').value.trim();
    if (!word) return;
    sendWS({ type: 'lookup_word', word });
  });

  $('btn-challenge-word').addEventListener('click', () => {
    const input = $('review-word-input');
    const word = input.value.trim();
    const playerId = $('review-player-select').value;
    if (!state.connected) {
      showToast('Reconnecting to server — try again in a second.');
      return;
    }
    if (!word || !playerId) {
      showToast('Type the spoken word and select who said it to challenge.');
      input.focus();
      return;
    }
    sendWS({ type: 'challenge_word', playerId, word });
    input.value = '';
  });

  // Host-only Gemini Flash AI Scorekeeper controls (Audio + Paper Photo Scan)
  $('btn-ai-record').addEventListener('click', () => {
    toggleAiAudioRecording();
  });

  $('btn-ai-next-player').addEventListener('click', async () => {
    if (state.aiBusy) return;
    if (aiRecorder.recording) {
      await stopAndTranscribeCurrentPlayer();
    }
    const sel = $('ai-player-select');
    if (sel.options.length > 1) {
      sel.selectedIndex = (sel.selectedIndex + 1) % sel.options.length;
      showToast(`Switched AI target to ${sel.selectedOptions[0]?.textContent || 'next player'}`);
    }
  });

  $('ai-photo-input').addEventListener('change', async (e) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    await handlePaperPhotoUpload(file);
    input.value = '';
  });

  $('btn-reset-match').addEventListener('click', () => {
    if (window.confirm('Reset cumulative match totals to 0?')) {
      sendWS({ type: 'reset_match' });
    }
  });

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('chat-input');
    const text = input.value.trim();
    if (!text) return;
    sendWS({ type: 'chat', text });
    input.value = '';
  });

  $('subtab-chat').addEventListener('click', () => {
    $('subtab-chat').classList.add('active');
    $('subtab-leaders').classList.remove('active');
    $('pane-chat').classList.remove('hidden');
    $('pane-leaders').classList.add('hidden');
  });

  $('subtab-leaders').addEventListener('click', () => {
    $('subtab-leaders').classList.add('active');
    $('subtab-chat').classList.remove('active');
    $('pane-leaders').classList.remove('hidden');
    $('pane-chat').classList.add('hidden');
  });

  // WebRTC Video Chat Buttons
  const startCall = async (withVideo) => {
    try {
      const nick = getMe()?.nickname || 'You';
      const res = await videoChat.join({ video: withVideo, nickname: nick });
      showToast(res?.note || (withVideo ? 'Joined family video call!' : 'Joined audio call!'), 3400);
    } catch (err) {
      showToast(err.message || 'Could not access camera/microphone.', 3600);
    }
  };
  $('btn-join-video').addEventListener('click', () => startCall(true));
  $('btn-join-audio').addEventListener('click', () => startCall(false));
  $('btn-toggle-mic').addEventListener('click', () => {
    videoChat.toggleMic();
    syncVideoButtons();
  });
  $('btn-toggle-cam').addEventListener('click', () => {
    videoChat.toggleCam();
    syncVideoButtons();
  });
  $('btn-leave-video').addEventListener('click', () => videoChat.leave());
}

// =========================================================
// BOOTSTRAP
// =========================================================
initThemeAndSound();
initFullscreen();
initDialogs();
initEntryForm();
initEventListeners();
fetchConfigAndLobby();
connectWS();
