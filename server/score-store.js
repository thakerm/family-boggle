// Persistent Family Boggle Leaderboard / Match History store

import fs from 'node:fs';
import path from 'node:path';
import { roundScore } from '../shared/boggle.js';

export class ScoreStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'boggle-scores.json');
    this.data = { players: {}, teams: {}, recentRounds: [] };
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          this.data = {
            players: parsed.players || {},
            teams: parsed.teams || {},
            recentRounds: Array.isArray(parsed.recentRounds) ? parsed.recentRounds : [],
          };
        }
      }
    } catch {
      this.data = { players: {}, teams: {}, recentRounds: [] };
    }
  }

  _save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Ignore write failures in read-only environments
    }
  }

  recordRound({ roomName, roundNumber, boardType, scored }) {
    const now = new Date().toISOString();

    for (const p of scored.players || []) {
      const key = p.nickname.toLowerCase();
      const existing = this.data.players[key] || {
        name: p.nickname,
        totalPoints: 0,
        roundsPlayed: 0,
        bestRound: 0,
        lastPlayed: now,
      };
      existing.name = p.nickname;
      existing.totalPoints = roundScore(existing.totalPoints + p.roundScore);
      existing.roundsPlayed += 1;
      if (p.roundScore > existing.bestRound) existing.bestRound = p.roundScore;
      existing.lastPlayed = now;
      this.data.players[key] = existing;
    }

    const topScore = scored.teams?.[0]?.roundScore;
    for (const t of scored.teams || []) {
      const key = t.name.toLowerCase();
      const existing = this.data.teams[key] || {
        name: t.name,
        totalPoints: 0,
        roundWins: 0,
        roundsPlayed: 0,
        lastPlayed: now,
      };
      existing.name = t.name;
      existing.totalPoints = roundScore(existing.totalPoints + t.roundScore);
      existing.roundsPlayed += 1;
      if (scored.teams.length > 1 && t.roundScore === topScore && topScore > 0) {
        existing.roundWins += 1;
      }
      existing.lastPlayed = now;
      this.data.teams[key] = existing;
    }

    this.data.recentRounds.unshift({
      ts: now,
      roomName,
      roundNumber,
      boardType,
      teams: (scored.teams || []).map((t) => ({ name: t.name, score: t.roundScore })),
    });
    if (this.data.recentRounds.length > 30) this.data.recentRounds.pop();

    this._save();
    return this.getSummary();
  }

  getSummary() {
    const players = Object.values(this.data.players).sort((a, b) => b.totalPoints - a.totalPoints);
    const teams = Object.values(this.data.teams).sort((a, b) => b.totalPoints - a.totalPoints);
    return {
      players,
      teams,
      recentRounds: this.data.recentRounds.slice(0, 10),
    };
  }

  reset() {
    this.data = { players: {}, teams: {}, recentRounds: [] };
    this._save();
    return this.getSummary();
  }
}
