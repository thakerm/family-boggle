// Built-in offline English Boggle Dictionary (~275k words from an-array-of-english-words)
// Memory-efficient: stores only the word Set (~25-35 MB) and builds a tiny filtered
// prefix set on-demand when solving a finished board (<15ms!).

import { createRequire } from 'node:module';
import { normalizeWord } from '../shared/boggle.js';

const require = createRequire(import.meta.url);
const words = require('an-array-of-english-words');

export class BoggleDictionary {
  constructor() {
    this.wordSet = new Set();
    for (const raw of words) {
      if (typeof raw !== 'string' || raw.length < 3) continue;
      if (!/^[a-z]+$/.test(raw)) continue;
      this.wordSet.add(raw.toUpperCase());
    }
  }

  get size() {
    return this.wordSet.size;
  }

  has(rawWord) {
    const clean = normalizeWord(rawWord);
    if (clean.length < 3) return false;
    return this.wordSet.has(clean);
  }

  // Find valid dictionary words on a Boggle board (respecting no-diagonal-crossing)
  solveBoard(letters, { minLength = 5, allowCrossing = false, maxWords = 80 } = {}) {
    if (!Array.isArray(letters) || letters.length === 0) return [];
    const size = letters.length;

    // Count available single-char frequencies on the board for ultra-fast candidate pruning
    const charCounts = new Int8Array(26);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const tile = letters[r][c];
        for (let i = 0; i < tile.length; i++) {
          const code = tile.charCodeAt(i) - 65;
          if (code >= 0 && code < 26) charCounts[code]++;
        }
      }
    }

    const candidateSet = new Set();
    const prefixSet = new Set();
    const maxWordLen = Math.min(14, size * size);

    outer: for (const w of this.wordSet) {
      const len = w.length;
      if (len < minLength || len > maxWordLen) continue;
      // Fast letter-availability filter
      for (let i = 0; i < len; i++) {
        if (charCounts[w.charCodeAt(i) - 65] === 0) continue outer;
      }
      candidateSet.add(w);
      for (let p = 1; p <= len; p++) {
        prefixSet.add(w.slice(0, p));
      }
    }

    const visited = Array.from({ length: size }, () => Array(size).fill(false));
    const usedDiagCenters = new Set();
    const found = new Map(); // word -> path

    const dfs = (r, c, currentWord, path) => {
      const nextWord = currentWord + letters[r][c];
      if (!prefixSet.has(nextWord)) return;

      visited[r][c] = true;
      path.push([r, c]);

      if (candidateSet.has(nextWord) && !found.has(nextWord)) {
        found.set(nextWord, path.slice());
      }

      if (nextWord.length < maxWordLen) {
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

            dfs(nr, nc, nextWord, path);

            if (diagKey !== null) usedDiagCenters.delete(diagKey);
          }
        }
      }

      path.pop();
      visited[r][c] = false;
    };

    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        dfs(r, c, '', []);
      }
    }

    return Array.from(found.entries())
      .map(([word, path]) => ({ word, path }))
      .sort((a, b) => b.word.length - a.word.length || a.word.localeCompare(b.word))
      .slice(0, maxWords);
  }
}
