import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateBoard,
  canExtendPath,
  findWordPath,
  getWordPoints,
  computeRoundScores,
  DEFAULT_RULES,
  DEFAULT_TEAMS,
} from '../shared/boggle.js';
import { BoggleDictionary } from '../server/dictionary.js';

describe('Family Boggle Rules & Non-Crossing Engine', () => {
  it('generates Standard 4x4 and Big 5x5 boards cleanly', () => {
    const b4 = generateBoard('standard');
    assert.equal(b4.size, 4);
    assert.equal(b4.letters.length, 4);
    assert.equal(b4.letters[0].length, 4);

    const b5 = generateBoard('big');
    assert.equal(b5.size, 5);
    assert.equal(b5.letters.length, 5);
    assert.equal(b5.letters[0].length, 5);
  });

  it('forbids diagonal X-crossing paths while allowing non-crossing paths', () => {
    // 2x2 board:
    //  A  C
    //  D  B
    // Path A(0,0) -> B(1,1) -> C(0,1) -> D(1,0) crosses diagonal (0,0)-(1,1) with (0,1)-(1,0)!
    const grid = [
      ['A', 'C', 'X', 'X'],
      ['D', 'B', 'X', 'X'],
      ['X', 'X', 'X', 'X'],
      ['X', 'X', 'X', 'X'],
    ];

    // Step-by-step check catches the X crossing!
    const pathSoFar = [[0, 0], [1, 1], [0, 1]];
    const blocked = canExtendPath(pathSoFar, 1, 0, 4, false);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'diagonal_crossing');

    // findWordPath rejects "ABCD" when allowCrossing=false, accepts when allowCrossing=true
    assert.equal(findWordPath(grid, 'ABCD', { allowCrossing: false }), null);
    assert.ok(findWordPath(grid, 'ABCD', { allowCrossing: true }));

    // Non-crossing perimeter path A(0,0)->C(0,1)->B(1,1)->D(1,0) = "ACBD" is allowed!
    const legal = findWordPath(grid, 'ACBD', { allowCrossing: false });
    assert.deepEqual(legal, [[0, 0], [0, 1], [1, 1], [1, 0]]);
  });

  it('handles Qu tiles as 2 letters in word length and path tracing', () => {
    const grid = [
      ['QU', 'A', 'R', 'T'],
      ['X', 'X', 'X', 'Z'],
      ['X', 'X', 'X', 'X'],
      ['X', 'X', 'X', 'X'],
    ];
    const path = findWordPath(grid, 'QUARTZ', { allowCrossing: false });
    assert.deepEqual(path, [[0, 0], [0, 1], [0, 2], [0, 3], [1, 3]]);
    // QUARTZ is 6 letters -> 2 pts under 5-letter linear scoring!
    assert.equal(getWordPoints('QUARTZ', DEFAULT_RULES), 2);
  });

  it('scores linear points: 5L=1, 6L=2, 7L=3, 8L=4, <5L=0', () => {
    assert.equal(getWordPoints('CATS', DEFAULT_RULES), 0);
    assert.equal(getWordPoints('HOUSE', DEFAULT_RULES), 1);
    assert.equal(getWordPoints('HOUSES', DEFAULT_RULES), 2);
    assert.equal(getWordPoints('PLANETS', DEFAULT_RULES), 3);
    assert.equal(getWordPoints('ELEPHANT', DEFAULT_RULES), 4);
  });

  it('applies exact 3-team scoring: unique pts, 2-team-have/1-team-missing (-0.5), and challenged invalid (-0.25)', () => {
    const players = [
      { id: 'p1', nickname: 'Mom', teamId: 'team-1' },
      { id: 'p2', nickname: 'Dad', teamId: 'team-1' },
      { id: 'p3', nickname: 'A', teamId: 'team-2' },
      { id: 'p4', nickname: 'B', teamId: 'team-2' },
      { id: 'p5', nickname: 'C', teamId: 'team-3' },
      { id: 'p6', nickname: 'D', teamId: 'team-3' },
    ];

    const submissions = [
      // Unique 6-letter word by Mom (+2 pts to Mom & Team 1)
      { id: 's1', playerId: 'p1', word: 'PLANET', validInDict: true, onBoard: true, challenged: false },
      // Unique 5-letter word by Dad (+1 pt to Dad & Team 1)
      { id: 's2', playerId: 'p2', word: 'STONE', validInDict: true, onBoard: true, challenged: false },
      // Shared word found by Team 1 (Mom) AND Team 2 (A), MISSED by Team 3 -> 0 to T1/T2, -0.5 to Team 3!
      { id: 's3', playerId: 'p1', word: 'WATER', validInDict: true, onBoard: true, challenged: false },
      { id: 's4', playerId: 'p3', word: 'WATER', validInDict: true, onBoard: true, challenged: false },
      // Shared word found by ALL 3 teams -> 0 to everyone, no penalty!
      { id: 's5', playerId: 'p1', word: 'HOUSE', validInDict: true, onBoard: true, challenged: false },
      { id: 's6', playerId: 'p3', word: 'HOUSE', validInDict: true, onBoard: true, challenged: false },
      { id: 's7', playerId: 'p5', word: 'HOUSE', validInDict: true, onBoard: true, challenged: false },
      // Made-up word claimed by C (Team 3) and challenged -> -0.25 to C!
      { id: 's8', playerId: 'p5', word: 'FLURPZ', validInDict: false, onBoard: true, challenged: true },
    ];

    const result = computeRoundScores({
      players,
      teams: DEFAULT_TEAMS,
      submissions,
      rules: DEFAULT_RULES,
    });

    const mom = result.players.find((p) => p.id === 'p1');
    const dad = result.players.find((p) => p.id === 'p2');
    const playerC = result.players.find((p) => p.id === 'p5');
    assert.equal(mom.roundScore, 2);
    assert.equal(dad.roundScore, 1);
    assert.equal(playerC.roundScore, -0.25);

    const t1 = result.teams.find((t) => t.id === 'team-1');
    const t2 = result.teams.find((t) => t.id === 'team-2');
    const t3 = result.teams.find((t) => t.id === 'team-3');
    assert.equal(t1.roundScore, 3);      // 2 (Mom) + 1 (Dad)
    assert.equal(t2.roundScore, 0);      // WATER & HOUSE cancelled
    assert.equal(t3.roundScore, -0.75);  // -0.25 (C's invalid challenge) + -0.5 (Team 3 missed WATER)
    assert.equal(result.sharedMissEvents.length, 1);
    assert.equal(result.sharedMissEvents[0].missingTeamId, 'team-3');
  });

  it('loads built-in Boggle dictionary and solves valid non-crossing words', () => {
    const dict = new BoggleDictionary();
    assert.ok(dict.size > 100_000);
    assert.equal(dict.has('QUARTZ'), true);
    assert.equal(dict.has('HOUSE'), true);
    assert.equal(dict.has('FLURPZ'), false);

    const grid = [
      ['P', 'L', 'A', 'N'],
      ['X', 'X', 'E', 'T'],
      ['X', 'X', 'S', 'X'],
      ['X', 'X', 'X', 'X'],
    ];
    const solved = dict.solveBoard(grid, { minLength: 5, allowCrossing: false });
    assert.ok(solved.some((w) => w.word === 'PLANET' || w.word === 'PLANETS'));
  });
});
