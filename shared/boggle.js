// Shared Family Boggle engine (4x4 Standard & 5x5 Big Boggle)
// Enforces non-crossing diagonal paths, 5-letter minimum default,
// 5L=1pt linear scaling, 2-team-have / 1-team-missing (-0.5) rule,
// invalid challenge (-0.25) penalty, and individual + combined team scores.

export const STANDARD_DICE_4X4 = [
  'AAEEGN', 'ABBJOO', 'ACHOPS', 'AFFKPS',
  'AOOTTW', 'CIMOTU', 'DEILRX', 'DELRVY',
  'DISTTY', 'EEGHNW', 'EEINSU', 'EHRTVW',
  'EIOSST', 'ELRTTY', 'HIMNQU', 'HLNNRZ',
];

export const BIG_DICE_5X5 = [
  'AAAFRS', 'AAEEEE', 'AAFIRS', 'ADENNN', 'AEEEEM',
  'AEEGMU', 'AEGMNN', 'AFIRSY', 'BJKQXZ', 'CCNSTW',
  'CEIILT', 'CEILPT', 'CEIPST', 'DDLNOR', 'DHHLOR',
  'DHHNOT', 'DHLNOR', 'EIIITT', 'EMOTTT', 'ENSSSU',
  'FIPRSY', 'GORRVW', 'HIPRRY', 'NOOTUW', 'OOOTTU',
];

export const DEFAULT_RULES = {
  boardType: 'big',             // 'standard' (4x4) | 'big' (5x5)
  timerSeconds: 180,            // 3 minutes default
  minWordLength: 5,             // 5-letter word minimum default
  allowCrossing: false,         // No diagonal X-crossings on the grid
  reshuffleWindowSeconds: 20,   // Voting window in first 20 seconds
  scoringMode: 'linear',        // 'linear' (5L=1, 6L=2, 7L=3...) | 'classic'
  duplicateMissPenalty: -0.5,   // Penalty to a team missing a word found by 2+ other teams
  invalidChallengePenalty: -0.25, // Penalty to a player whose challenged word is invalid
  checkDictLive: false,         // False = allow bluff/paper-style challenges (-0.25) at review!
  allowPlayerPhotoScan: false,  // False = Host-only AI audio & photo scanning; True = players can snap their own paper
  teamSizeTarget: 2,            // Teams of 2
};

export const DEFAULT_TEAMS = [
  { id: 'team-1', name: 'Team 1', color: '#2563eb' },
  { id: 'team-2', name: 'Team 2', color: '#dc2626' },
  { id: 'team-3', name: 'Team 3', color: '#16a34a' },
  { id: 'team-4', name: 'Team 4', color: '#9333ea' },
];

export function normalizeWord(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
}

export function roundScore(val) {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

export function formatScore(val) {
  const n = roundScore(val);
  if (Object.is(n, -0)) return '0';
  return Number.isInteger(n) ? String(n) : String(n);
}

// Shuffle dice and generate a 4x4 or 5x5 Boggle board
// Returns { size, letters: string[][], rotations: number[][] }
export function generateBoard(boardType = 'big', rng = Math.random) {
  const isBig = boardType === 'big';
  const size = isBig ? 5 : 4;
  const dice = (isBig ? BIG_DICE_5X5 : STANDARD_DICE_4X4).slice();

  // Fisher-Yates shuffle
  for (let i = dice.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [dice[i], dice[j]] = [dice[j], dice[i]];
  }

  const letters = [];
  const rotations = [];
  for (let r = 0; r < size; r++) {
    const rowLetters = [];
    const rowRots = [];
    for (let c = 0; c < size; c++) {
      const die = dice[r * size + c];
      const face = die[Math.floor(rng() * die.length)];
      rowLetters.push(face === 'Q' ? 'QU' : face);
      rowRots.push(Math.floor(rng() * 4) * 90);
    }
    letters.push(rowLetters);
    rotations.push(rowRots);
  }

  return { size, boardType: isBig ? 'big' : 'standard', letters, rotations };
}

// Check whether moving from path[last] -> (nextR, nextC) is legal without reusing a cell
// or crossing an earlier diagonal X segment.
export function canExtendPath(path, nextR, nextC, size, allowCrossing = false) {
  if (nextR < 0 || nextR >= size || nextC < 0 || nextC >= size) {
    return { ok: false, reason: 'out_of_bounds' };
  }
  if (path.some(([r, c]) => r === nextR && c === nextC)) {
    return { ok: false, reason: 'reused_tile' };
  }
  if (path.length === 0) return { ok: true };

  const [prevR, prevC] = path[path.length - 1];
  const dr = Math.abs(nextR - prevR);
  const dc = Math.abs(nextC - prevC);
  if (dr > 1 || dc > 1 || (dr === 0 && dc === 0)) {
    return { ok: false, reason: 'not_adjacent' };
  }

  // Exact diagonal X-crossing check:
  // Two diagonal unit-steps cross if and only if they share the exact same 2x2 cell center (r1+r2, c1+c2).
  if (!allowCrossing && dr === 1 && dc === 1) {
    const sumR = prevR + nextR;
    const sumC = prevC + nextC;
    for (let i = 0; i < path.length - 1; i++) {
      const [ar, ac] = path[i];
      const [br, bc] = path[i + 1];
      if (Math.abs(br - ar) === 1 && Math.abs(bc - ac) === 1) {
        if (ar + br === sumR && ac + bc === sumC) {
          return { ok: false, reason: 'diagonal_crossing' };
        }
      }
    }
  }

  return { ok: true };
}

export function pathToWord(letters, path) {
  return path.map(([r, c]) => letters[r][c]).join('');
}

// Find a valid path for `rawWord` on `letters` (respecting no-diagonal-crossing when allowCrossing=false).
// Returns array of [r, c] coordinates or null if impossible.
export function findWordPath(letters, rawWord, { allowCrossing = false } = {}) {
  const word = normalizeWord(rawWord);
  if (!word || !Array.isArray(letters) || letters.length === 0) return null;
  const size = letters.length;

  const visited = Array.from({ length: size }, () => Array(size).fill(false));
  const usedDiagCenters = new Set();
  const path = [];

  const dfs = (r, c, idx) => {
    const tile = letters[r][c];
    if (!word.startsWith(tile, idx)) return false;

    visited[r][c] = true;
    path.push([r, c]);

    const nextIdx = idx + tile.length;
    if (nextIdx === word.length) return true;

    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= size || nc < 0 || nc >= size) continue;
        if (visited[nr][nc]) continue;

        let diagKey = null;
        if (!allowCrossing && dr !== 0 && dc !== 0) {
          diagKey = `${r + nr},${c + nc}`;
          if (usedDiagCenters.has(diagKey)) continue;
          usedDiagCenters.add(diagKey);
        }

        if (dfs(nr, nc, nextIdx)) return true;

        if (diagKey !== null) usedDiagCenters.delete(diagKey);
      }
    }

    path.pop();
    visited[r][c] = false;
    return false;
  };

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (dfs(r, c, 0)) {
        return path.slice();
      }
    }
  }
  return null;
}

// Points for a valid unique word under the family's rules:
// Default ('linear'): minWordLength (5) = 1 pt, 6 = 2 pts, 7 = 3 pts, 8 = 4 pts, ...
export function getWordPoints(word, rules = DEFAULT_RULES) {
  const len = normalizeWord(word).length;
  const minLen = Math.max(3, Number(rules.minWordLength) || 5);
  if (len < minLen) return 0;

  if (rules.scoringMode === 'classic') {
    if (len <= 4) return 1;
    if (len === 5) return 2;
    if (len === 6) return 3;
    if (len === 7) return 5;
    return 11;
  }

  // Family linear rule: 5 letters = 1 pt, 6 = 2 pts, 7 = 3 pts, etc.
  return len - minLen + 1;
}

// Compute complete round scores (individual player scores + combined team scores)
// Implements:
//  - Unique to 1 team -> +wordPoints to each player on that team who had it
//  - Found by 2+ teams (and missed by >=1 active team) -> 0 pts to teams who had it, -0.5 to each active team missing it
//  - Found by all active teams -> 0 pts to everyone
//  - Challenged & invalid word -> -0.25 to the player who said/submitted it
//  - Manual Pencil & Paper entries/adjustments included cleanly!
export function computeRoundScores({
  players = [],       // [{ id, nickname, teamId }]
  teams = [],         // [{ id, name, color }]
  submissions = [],   // [{ id, playerId, teamId, word, validInDict, onBoard, meetsLength, challenged, path }]
  manualEntries = [], // [{ id, type: 'word'|'challenge_penalty'|'miss_penalty'|'adjustment', playerId, teamId, word, delta, note }]
  rules = DEFAULT_RULES,
}) {
  const minLen = Math.max(3, Number(rules.minWordLength) || 5);
  const missPenalty = Number(rules.duplicateMissPenalty ?? -0.5);
  const challengePenalty = Number(rules.invalidChallengePenalty ?? -0.25);

  const playerMap = new Map();
  for (const p of players) {
    playerMap.set(p.id, {
      id: p.id,
      nickname: p.nickname,
      teamId: p.teamId || null,
      roundScore: 0,
      words: [],       // [{ word, points, status, reason, challenged, onBoard, validInDict }]
      penalties: [],   // [{ delta, reason, word }]
    });
  }

  // Active teams = teams that have at least 1 player
  const activeTeamIds = new Set();
  for (const p of players) {
    if (p.teamId) activeTeamIds.add(p.teamId);
  }
  const activeTeams = teams
    .filter((t) => activeTeamIds.has(t.id))
    .map((t) => ({
      id: t.id,
      name: t.name,
      color: t.color,
      memberIds: players.filter((p) => p.teamId === t.id).map((p) => p.id),
      memberTotal: 0,
      teamPenalties: [], // [{ word, delta, reason }]
      teamPenaltyTotal: 0,
      roundScore: 0,
    }));
  const teamMap = new Map(activeTeams.map((t) => [t.id, t]));

  // Normalize all submitted words (including any manual 'word' entries from Pencil & Paper mode)
  const allWordEntries = [];
  const seenPlayerWord = new Set();

  for (const s of submissions) {
    const word = normalizeWord(s.word);
    if (!word || !playerMap.has(s.playerId)) continue;
    const key = `${s.playerId}:${word}`;
    if (seenPlayerWord.has(key)) continue;
    seenPlayerWord.add(key);
    const p = playerMap.get(s.playerId);
    allWordEntries.push({
      id: s.id,
      playerId: s.playerId,
      teamId: p.teamId,
      word,
      meetsLength: word.length >= minLen,
      validInDict: Boolean(s.validInDict),
      onBoard: Boolean(s.onBoard),
      challenged: Boolean(s.challenged),
      path: s.path || null,
    });
  }

  // Group valid words by word text to determine which teams found each word
  const wordToTeams = new Map(); // word -> Set<teamId>
  for (const entry of allWordEntries) {
    const isValid = entry.meetsLength && entry.validInDict && entry.onBoard;
    entry.isValid = isValid;
    if (isValid && entry.teamId) {
      if (!wordToTeams.has(entry.word)) wordToTeams.set(entry.word, new Set());
      wordToTeams.get(entry.word).add(entry.teamId);
    }
  }

  // Score each player's submitted words
  for (const entry of allWordEntries) {
    const p = playerMap.get(entry.playerId);
    if (!entry.isValid) {
      let reason = !entry.meetsLength
        ? `Too short (<${minLen})`
        : !entry.onBoard
          ? 'Not on board (or crossed diagonal)'
          : 'Not in Boggle dictionary';
      let pts = 0;
      if (entry.challenged) {
        pts = challengePenalty;
        p.roundScore = roundScore(p.roundScore + pts);
        p.penalties.push({ delta: pts, word: entry.word, reason: `Challenged invalid word (${reason})` });
      }
      p.words.push({
        id: entry.id,
        word: entry.word,
        points: pts,
        status: entry.challenged ? 'challenged_invalid' : 'invalid',
        reason,
        challenged: entry.challenged,
        path: entry.path,
      });
      continue;
    }

    const teamsWithWord = entry.teamId ? wordToTeams.get(entry.word) : null;
    const numTeamsWithWord = teamsWithWord ? teamsWithWord.size : 1;

    if (numTeamsWithWord === 1) {
      const pts = getWordPoints(entry.word, rules);
      p.roundScore = roundScore(p.roundScore + pts);
      p.words.push({
        id: entry.id,
        word: entry.word,
        points: pts,
        status: 'unique',
        reason: 'Unique to your team',
        challenged: entry.challenged,
        path: entry.path,
      });
    } else {
      p.words.push({
        id: entry.id,
        word: entry.word,
        points: 0,
        status: 'duplicate',
        reason: `Found by ${numTeamsWithWord} teams (0 pts)`,
        challenged: entry.challenged,
        path: entry.path,
      });
    }
  }

  // Apply the -0.5 penalty: if 2+ teams have a valid word and >=1 active team does NOT have it
  const sharedMissEvents = [];
  if (activeTeams.length >= 3) {
    for (const [word, teamsWithWord] of wordToTeams.entries()) {
      if (teamsWithWord.size >= 2 && teamsWithWord.size < activeTeams.length) {
        const missingTeams = activeTeams.filter((t) => !teamsWithWord.has(t.id));
        const havingTeamNames = activeTeams
          .filter((t) => teamsWithWord.has(t.id))
          .map((t) => t.name);
        for (const mt of missingTeams) {
          mt.teamPenalties.push({
            word,
            delta: missPenalty,
            reason: `Missed "${word}" (found by ${havingTeamNames.join(' & ')})`,
          });
          mt.teamPenaltyTotal = roundScore(mt.teamPenaltyTotal + missPenalty);
          sharedMissEvents.push({
            word,
            missingTeamId: mt.id,
            missingTeamName: mt.name,
            foundBy: havingTeamNames,
            delta: missPenalty,
          });
        }
      }
    }
  }

  // Apply manual Pencil & Paper adjustments (challenges on spoken words, manual -0.5 misses, manual point adjustments)
  for (const adj of manualEntries) {
    const delta = roundScore(adj.delta || 0);
    if (adj.playerId && playerMap.has(adj.playerId)) {
      const p = playerMap.get(adj.playerId);
      p.roundScore = roundScore(p.roundScore + delta);
      p.penalties.push({
        delta,
        word: adj.word || '',
        reason: adj.note || 'Manual adjustment',
      });
    } else if (adj.teamId && teamMap.has(adj.teamId)) {
      const t = teamMap.get(adj.teamId);
      t.teamPenaltyTotal = roundScore(t.teamPenaltyTotal + delta);
      t.teamPenalties.push({
        word: adj.word || '',
        delta,
        reason: adj.note || 'Manual team adjustment',
      });
    }
  }

  // Sum each player's individual score into their team score
  for (const t of activeTeams) {
    let sum = 0;
    for (const pid of t.memberIds) {
      const p = playerMap.get(pid);
      if (p) sum = roundScore(sum + p.roundScore);
    }
    t.memberTotal = roundScore(sum);
    t.roundScore = roundScore(t.memberTotal + t.teamPenaltyTotal);
  }

  activeTeams.sort((a, b) => b.roundScore - a.roundScore);

  return {
    players: Array.from(playerMap.values()),
    teams: activeTeams,
    sharedMissEvents,
  };
}
