const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createContext() {
  const context = vm.createContext({});
  vm.runInContext('const DRAFT_CONFIG = { ROUNDS: 4 };', context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'ManagerDashboard.js'), 'utf8'), context);
  return context;
}

test('dashboard combines records, trade totals, pickups and currently owned picks', () => {
  const context = createContext();
  const seasons = [{ season: '2024', status: 'complete' }, { season: '2025', status: 'in_season' }];
  const metadata = [
    [], [{ roster_id: 1, settings: { wins: 3, losses: 10, ties: 1 } }], [],
    [], [{ roster_id: 1, settings: { wins: 5, losses: 4, ties: 0 } },
      { roster_id: 2, settings: { wins: 6, losses: 3, ties: 0 } }], [],
  ];
  const ctx = { activeOwners: ['a', 'b'], labels: { a: 'Alice', b: 'Bob' },
    rosterOwner: { '2024': { 1: 'a' }, '2025': { 1: 'a', 2: 'b' } } };
  const summary = [['Alice', 2, 4, 3, 100, 40, 60], ['Bob', 1, 1, 1, 40, 100, -60]];
  const pickups = [
    { owner: 'a', pid: 'p', season: '2024', week: 2, points: 15 },
    { owner: 'a', pid: 'q', season: '2025', week: 3, points: 25.5 },
  ];
  const traded = [{ season: '2026', round: 1, roster_id: 1, owner_id: 2 },
    { season: '2026', round: 2, roster_id: 2, owner_id: 2 }];
  const flags = { transactions: false, scoring: false, pickups: false, warnings: [] };
  const projection = { season: '2026', rosterRanks: new Map([['1', 2], ['2', 1]]) };
  const result = JSON.parse(JSON.stringify(context.buildManagerDashboardRows_(
    seasons, metadata, ctx, summary, pickups, { p: { name: 'First' }, q: { name: 'Second' } }, traded, flags, projection)));
  const alice = result.find(row => row[0] === 'Alice');
  const bob = result.find(row => row[0] === 'Bob');
  assert.deepEqual(alice.slice(1, 9), ['5-4-0', '8-14-1', 2, '4 received / 3 sent', 60, 2, 40.5, 'Second (2025 Wk 3): 25.50']);
  assert.equal(alice[9].split('\n').length, 3);
  assert.doesNotMatch(alice[9], /2026 1\.02/);
  assert.equal(bob[9].split('\n').length, 5);
  assert.match(bob[9], /2026 1\.02 projected - original: Alice/);
  assert.match(bob[9], /2026 2\.01 projected - original: Bob/);
  assert.deepEqual(flags.warnings, []);
});

test('dashboard reports unavailable ownership and incomplete pickup data', () => {
  const context = createContext();
  const season = [{ season: '2026', status: 'pre_draft' }];
  const metadata = [[], [{ roster_id: 1, settings: { wins: 0, losses: 0, ties: 0 } }], []];
  const ctx = { activeOwners: ['a'], labels: { a: 'Alice' }, rosterOwner: { '2026': { 1: 'a' } } };
  const flags = { transactions: true, scoring: false, pickups: false, warnings: [] };
  const rows = context.buildManagerDashboardRows_(season, metadata, ctx, [], [], {}, undefined, flags);
  assert.equal(rows[0][9], 'Unavailable');
  assert.match(rows[0][10], /incomplete.*\n.*ownership unavailable/i);
  assert.equal(flags.warnings.length, 1);
  const withPicks = context.buildManagerDashboardRows_(season, metadata, ctx, [], [], {}, [], {
    transactions: false, scoring: false, pickups: false, warnings: [],
  });
  assert.match(withPicks[0][9], /2026 Rd 1 \(projection unavailable\)/);
});

test('dashboard does not apply projections from a different season or guess missing slots', () => {
  const context = createContext();
  const seasons = [{ season: '2025', status: 'complete' }];
  const metadata = [[], [{ roster_id: 1, settings: { wins: 0, losses: 0, ties: 0 } },
    { roster_id: 2, settings: { wins: 0, losses: 0, ties: 0 } }], []];
  const ctx = { activeOwners: ['a', 'b'], labels: { a: 'Alice', b: 'Bob' },
    rosterOwner: { '2025': { 1: 'a', 2: 'b' } } };
  const flags = () => ({ transactions: false, scoring: false, pickups: false, warnings: [] });
  const mismatch = flags();
  const wrongSeason = context.buildManagerDashboardRows_(seasons, metadata, ctx, [], [], {}, [], mismatch,
    { season: '2027', rosterRanks: new Map([['1', 1], ['2', 2]]) });
  assert.match(wrongSeason[0][9], /projection unavailable/);
  assert.match(wrongSeason[0][10], /projected draft slots unavailable/);
  assert.match(mismatch.warnings[0], /2026/);
  const missing = flags();
  const partial = context.buildManagerDashboardRows_(seasons, metadata, ctx, [], [], {}, [], missing,
    { season: '2026', rosterRanks: new Map([['2', 2]]) });
  assert.match(partial[0][9], /projection unavailable/);
  assert.match(partial[1][9], /2026 1\.02 projected/);
});

test('dashboard preserves selected manager and writes dropdown-driven lookup formulas', () => {
  const context = createContext();
  const writes = [], validations = [];
  let hidden = false;
  const heights = [], alignments = [];
  const old = { getRange: () => ({ getValue: () => 'Bob' }) };
  const ss = { getSheetByName: name => name === 'Manager Dashboard' ? old : null };
  const dashboard = {
    getRange: (...range) => ({
      setDataValidation(value) { validations.push(value); return this; },
      setBackground() { return this; },
      setFontWeight() { return this; },
      setFontColor() { return this; },
      setFontSize() { return this; },
      setHorizontalAlignment(value) { alignments.push([range, value]); return this; },
      setNote() { return this; },
    }),
    setRowHeight(row, height) { heights.push([row, height]); },
  };
  context.writeTable_ = (spreadsheet, name, headers, rows) => {
    writes.push({ name, headers: Array.from(headers), rows: JSON.parse(JSON.stringify(rows)) });
    return name === '_Manager Dashboard Data' ? { hideSheet() { hidden = true; } } : dashboard;
  };
  context.SpreadsheetApp = { newDataValidation: () => ({
    requireValueInList(names, showDropdown) {
      assert.deepEqual(Array.from(names), ['Alice', 'Bob']);
      assert.equal(showDropdown, true);
      return this;
    },
    setAllowInvalid(value) { assert.equal(value, false); return this; },
    build() { return 'validation'; },
  }) };
  const rows = [['Alice', ...Array(10).fill('a')], ['Bob', ...Array(10).fill('b')]];
  context.writeManagerDashboard_(ss, rows);
  assert.equal(hidden, true);
  assert.deepEqual(validations, ['validation']);
  assert.deepEqual(writes[1].rows[0], ['Manager', 'Bob']);
  assert.deepEqual(writes[1].rows.filter(row => row[1] === '').map(row => row[0]),
    ['RECORD', 'TRADES', 'WAIVERS & FREE AGENTS', 'ROOKIE DRAFT']);
  assert.match(writes[1].rows[2][1], /MATCH\(\$B\$2/);
  assert.match(writes[1].rows.at(-1)[1], /,11\)\)$/);
  assert.ok(heights.some(([row, height]) => row === 15 && height >= 80));
  assert.ok(alignments.some(([range, value]) =>
    JSON.stringify(range) === JSON.stringify([2, 2, 15, 1]) && value === 'left'));
});
