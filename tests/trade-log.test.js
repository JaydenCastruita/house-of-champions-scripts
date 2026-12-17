const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function contextForTests() {
  const context = vm.createContext({
    SLEEPER_LEAGUE_ID: 'test-league',
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ toast() {} }) },
    Utilities: { formatDate: () => 'fixed date' },
    Logger: { log() {} },
  });
  for (const file of ['Code.js', 'TradeData.js', 'TradeReportBuilder.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  return context;
}

test('update cleanup removes only the old report logos, including on Projected Picks', () => {
  const context = contextForTests();
  vm.runInContext(fs.readFileSync(path.join(root, 'SheetHelpers.js'), 'utf8'), context);
  const names = ['Manager Dashboard', 'Team Summary', 'Trade Log', 'Trade History', 'Top Trades',
    'Waiver Leaders', 'Head-to-Head', 'Info', 'Projected Picks'];
  const sheets = new Map(names.filter(name => name !== 'Info').map(name => {
    const images = ['House of Champions report logo', 'Unrelated image', 'House of Champions report logo']
      .map(title => ({
        title, removed: false,
        getAltTextTitle() { return this.title; },
        remove() { this.removed = true; },
      }));
    return [name, { images, getImages() { return images.filter(image => !image.removed); } }];
  }));
  const ss = { getSheetByName: name => sheets.get(name) || null };
  context.removeReportLogos_(ss);
  context.removeReportLogos_(ss);
  for (const sheet of sheets.values()) {
    assert.deepEqual(sheet.images.map(image => image.removed), [true, false, true]);
  }
});

test('matchup records combine completed regular-season and playoff games across roster changes', () => {
  const context = contextForTests();
  const requests = [];
  const games = {
    '/league/old/matchups/1': [
      { matchup_id: 1, roster_id: 1, points: 110 }, { matchup_id: 1, roster_id: 2, points: 100 },
    ],
    '/league/old/matchups/15': [
      { matchup_id: 2, roster_id: 1, points: 95 }, { matchup_id: 2, roster_id: 2, points: 100 },
      { matchup_id: null, roster_id: 3, points: 30 },
    ],
    '/league/new/matchups/1': [
      { matchup_id: 1, roster_id: 7, points: 90, custom_points: 105 },
      { matchup_id: 1, roster_id: 8, points: 102 },
    ],
    '/league/new/matchups/2': [
      { matchup_id: 1, roster_id: 7, points: 100 }, { matchup_id: 1, roster_id: 9, points: 100 },
    ],
  };
  context.apiGetMany_ = paths => {
    requests.push(...paths);
    return paths.map(path => games[path] || []);
  };
  const warnings = [];
  const result = context.loadMatchupRecords_(
    [{ season: '2025', league_id: 'old', status: 'complete' },
      { season: '2026', league_id: 'new', settings: { last_scored_leg: 3 } }],
    { rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' }, '2026': { 7: 'a', 8: 'b', 9: 'c' } } },
    { season: '2026', season_type: 'regular', week: 3 }, warnings);
  assert.deepEqual([...result.records.get('a').get('b')], [2, 1, 0]);
  assert.deepEqual([...result.records.get('b').get('a')], [1, 2, 0]);
  assert.deepEqual([...result.records.get('a').get('c')], [0, 0, 1]);
  assert.equal(result.incomplete, false);
  assert.deepEqual(warnings, []);
  assert.ok(requests.includes('/league/old/matchups/15'));
  assert.ok(requests.includes('/league/new/matchups/2'));
  assert.ok(!requests.includes('/league/new/matchups/3'));
});

test('matchup records flag missing or invalid games rather than guessing results', () => {
  const context = contextForTests();
  context.apiGetMany_ = paths => paths.map(path => path.endsWith('/1') ? [
    { matchup_id: 1, roster_id: 1, points: 100 },
    { matchup_id: 1, roster_id: 2, points: null },
    { matchup_id: 2, roster_id: 1, points: 100 },
    { matchup_id: 2, roster_id: 3, points: 100 },
  ] : undefined);
  const warnings = [];
  const result = context.loadMatchupRecords_(
    [{ season: '2026', league_id: 'new', settings: { last_scored_leg: 2 } }],
    { rosterOwner: { '2026': { 1: 'a', 2: 'b', 3: 'roster-3' } } },
    { season: '2026', season_type: 'regular', week: 3 }, warnings);
  assert.equal(result.records.size, 0);
  assert.equal(result.incomplete, true);
  assert.equal(warnings.length, 3);
  assert.match(warnings[2], /Could not load matchup records/);
});

test('completed playoff weeks are included even when standings stop at the regular season', () => {
  const context = contextForTests();
  const requests = [];
  context.apiGetMany_ = paths => {
    requests.push(...paths);
    return paths.map(path => path.endsWith('/16') ? [
      { matchup_id: 1, roster_id: 1, points: 90 },
      { matchup_id: 1, roster_id: 2, points: 80 },
    ] : []);
  };
  const result = context.loadMatchupRecords_(
    [{ season: '2026', league_id: 'new', status: 'post_season', settings: { last_scored_leg: 14 } }],
    { rosterOwner: { '2026': { 1: 'a', 2: 'b' } } },
    { season: '2026', season_type: 'regular', week: 17 }, []);
  assert.ok(requests.includes('/league/new/matchups/16'));
  assert.ok(!requests.includes('/league/new/matchups/17'));
  assert.deepEqual([...result.records.get('a').get('b')], [1, 0, 0]);
});

test('biggest blowouts keep each manager\'s largest win over each opponent, including tied margins', () => {
  const context = contextForTests();
  const games = {
    '/league/old/matchups/1': [
      { matchup_id: 1, roster_id: 1, points: 120.3 },
      { matchup_id: 1, roster_id: 2, points: 110.2 },
    ],
    '/league/old/matchups/2': [
      { matchup_id: 1, roster_id: 1, points: 120.3 },
      { matchup_id: 1, roster_id: 2, points: 125.3 },
    ],
    '/league/old/matchups/3': [
      { matchup_id: 1, roster_id: 1, points: 135.3 },
      { matchup_id: 1, roster_id: 2, points: 125.2 },
    ],
    '/league/new/matchups/1': [
      { matchup_id: 1, roster_id: 7, points: 150 },
      { matchup_id: 1, roster_id: 8, points: 140 },
      { matchup_id: 2, roster_id: 9, points: 85, custom_points: 135 },
      { matchup_id: 2, roster_id: 10, points: 100 },
    ],
    '/league/new/matchups/2': [
      { matchup_id: 1, roster_id: 7, points: 100 },
      { matchup_id: 1, roster_id: 9, points: 100 },
    ],
  };
  context.apiGetMany_ = paths => paths.map(path => games[path] || []);
  const result = context.loadMatchupRecords_(
    [{ season: '2025', league_id: 'old', status: 'complete' },
      { season: '2026', league_id: 'new', settings: { last_scored_leg: 2 } }],
    { rosterOwner: { '2025': { 1: 'a', 2: 'b' },
      '2026': { 7: 'a', 8: 'b', 9: 'c', 10: 'd' } } },
    { season: '2026', season_type: 'regular', week: 3 }, []);
  assert.deepEqual(JSON.parse(JSON.stringify(result.blowouts)), [
    { winner: 'c', loser: 'd', margin: 35, winnerPoints: 135, loserPoints: 100, season: '2026', week: 1 },
    { winner: 'a', loser: 'b', margin: 10.1, winnerPoints: 135.3, loserPoints: 125.2, season: '2025', week: 3 },
    { winner: 'a', loser: 'b', margin: 10.1, winnerPoints: 120.3, loserPoints: 110.2, season: '2025', week: 1 },
    { winner: 'b', loser: 'a', margin: 5, winnerPoints: 125.3, loserPoints: 120.3, season: '2025', week: 2 },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.seasonGames)), [
    { winner: 'c', loser: 'd', margin: 35, winnerPoints: 135, loserPoints: 100, season: '2026', week: 1 },
    { winner: 'a', loser: 'b', margin: 10, winnerPoints: 150, loserPoints: 140, season: '2026', week: 1 },
  ]);
});

test('matchup record matrix preserves text and identifies incomplete results', () => {
  const context = contextForTests();
  vm.runInContext(fs.readFileSync(path.join(root, 'SheetHelpers.js'), 'utf8'), context);
  context.SpreadsheetApp.BorderStyle = { SOLID: 'solid' };
  let maxRows = 3, maxColumns = 2, written;
  const sheet = {
    getMaxRows: () => maxRows,
    insertRowsAfter: (after, count) => { assert.equal(after, maxRows); maxRows += count; },
    getMaxColumns: () => maxColumns,
    insertColumnsAfter: (after, count) => { assert.equal(after, maxColumns); maxColumns += count; },
    setColumnWidth() {}, setRowHeight() {},
    getRange(row, column, height, width) {
      const range = {};
      for (const method of ['setNumberFormat', 'setFontFamily', 'setFontSize', 'setVerticalAlignment',
        'setHorizontalAlignment', 'setBorder', 'setFontWeight', 'setFontColor', 'setBackground',
        'setWrap', 'setNote']) range[method] = () => range;
      range.setValues = values => { written = { row, column, height, width, values: JSON.parse(JSON.stringify(values)) }; return range; };
      return range;
    },
  };
  const records = new Map([
    ['a', new Map([['b', [2, 1, 0]]])],
    ['b', new Map([['a', [1, 2, 0]]])],
  ]);
  context.writeMatchupRecords_(sheet, 5, ['a', 'b', 'c'], owner => owner.toUpperCase(),
    { records, incomplete: true });
  assert.equal(maxRows, 8);
  assert.equal(maxColumns, 4);
  assert.deepEqual(written, {
    row: 5, column: 1, height: 4, width: 4,
    values: [
      ['Matchup W-L-T: row vs column (incomplete; see Info)', 'A', 'B', 'C'],
      ['A', '', '2-1-0', '0-0-0'],
      ['B', '1-2-0', '', '0-0-0'],
      ['C', '0-0-0', '0-0-0', ''],
    ],
  });
});

test('blowout tab shows ranked season games and directional matchup matrix', () => {
  const context = contextForTests();
  vm.runInContext(fs.readFileSync(path.join(root, 'SheetHelpers.js'), 'utf8'), context);
  context.SpreadsheetApp.BorderStyle = { SOLID: 'solid' };
  const sheet = {
    setRowHeight() {}, autoResizeRows() {},
    getRange() {
      const range = {};
      for (const method of ['setNumberFormat', 'setBorder', 'setFontWeight',
        'setFontColor', 'setBackground', 'setWrap', 'setNote', 'setHorizontalAlignment']) range[method] = () => range;
      return range;
    },
  };
  let written;
  context.writeTable_ = (ss, name, header, rows) => {
    written = JSON.parse(JSON.stringify({ name, header, rows }));
    return sheet;
  };
  const first = { winner: 'a', loser: 'b', margin: 30.25, winnerPoints: 130.5, loserPoints: 100.25,
    season: '2026', week: 4 };
  const tied = { winner: 'c', loser: 'd', margin: 30.25, winnerPoints: 120.5, loserPoints: 90.25,
    season: '2026', week: 3 };
  const third = { winner: 'a', loser: 'b', margin: 10, winnerPoints: 110, loserPoints: 100,
    season: '2026', week: 2 };
  const reverse = { winner: 'b', loser: 'a', margin: 5, winnerPoints: 110, loserPoints: 105,
    season: '2025', week: 3 };
  const same = { winner: 'a', loser: 'b', margin: 30.25, winnerPoints: 140.5, loserPoints: 110.25,
    season: '2025', week: 1 };
  context.writeBlowoutsSheet_({}, '2026', ['a', 'b', 'c', 'd'], owner => owner.toUpperCase(), {
    incomplete: true, seasonGames: [first, tied, third], blowouts: [first, tied, reverse, same],
  });
  const columnHeaders = ['Rank', 'Winner', 'Loser', 'Margin', 'Winner pts', 'Loser pts', 'Season', 'Week'];
  assert.equal(written.name, 'Blowouts');
  assert.deepEqual(written.header, ['SEASON BLOWOUTS', '2026', 'Incomplete; see Info', '', '', '', '', '']);
  assert.deepEqual(written.rows, [
    columnHeaders,
    [1, 'A', 'B', 30.25, 130.5, 100.25, '2026', 4],
    [1, 'C', 'D', 30.25, 120.5, 90.25, '2026', 3],
    [3, 'A', 'B', 10, 110, 100, '2026', 2],
    ['', '', '', '', '', '', '', ''],
    ['MATCHUP BLOWOUTS', 'Row beats column', 'Incomplete; see Info', '', '', '', '', ''],
    ['Winner vs loser', 'A', 'B', 'C', 'D', '', '', ''],
    ['A', '', '30.25 pts\n130.5 - 100.25\n2026 Wk 4\n\n30.25 pts\n140.5 - 110.25\n2025 Wk 1',
      'No recorded win', 'No recorded win', '', '', ''],
    ['B', '5 pts\n110 - 105\n2025 Wk 3', '', 'No recorded win', 'No recorded win', '', '', ''],
    ['C', 'No recorded win', 'No recorded win', '', '30.25 pts\n120.5 - 90.25\n2026 Wk 3', '', '', ''],
    ['D', 'No recorded win', 'No recorded win', 'No recorded win', '', '', '', ''],
  ]);
  const manyOwners = Array.from({ length: 9 }, (_, i) => String(i));
  context.writeBlowoutsSheet_({}, '2027', manyOwners, owner => owner, {
    incomplete: true, seasonGames: [], blowouts: [],
  });
  assert.equal(written.rows[1][1], 'No results available; see Info');
  assert.equal(written.header.length, 10);
  assert.ok(written.rows.every(row => row.length === 10));
  assert.equal(written.rows[5][2], 'No recorded win');
});

test('one row groups each manager’s received assets, including additional managers', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const ctx = {
      rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol' },
      activeOwners: ['a', 'b', 'c'],
    };
    const trades = [
      { lg: { season: '2025' }, tx: {
        transaction_id: '123456789012345678', created: Date.UTC(2025, 8, 1),
        roster_ids: [1, 2, 3], adds: { '11': 2, '12': 3 }, drops: { '11': 1, '12': 2 },
        draft_picks: [{ season: '2027', round: 1, roster_id: 2, previous_owner_id: 2, owner_id: 1 }],
        waiver_budget: [{ sender: 1, receiver: 3, amount: 10 }],
      } },
      { lg: { season: '2025' }, tx: {
        transaction_id: '2', created: Date.UTC(2025, 8, 20), roster_ids: [2, 3],
      } },
    ];
    const builder = new TradeReportBuilder(trades, { bySeason: {} }, ctx);
    const scoring = new Map([['11', [[202501, 'b', 10.1], [202502, 'a', 2.2]]]]);
    return builder.buildReports(builder.collectAssets(), scoring, { '11': { name: 'Player One', pos: 'QB' } });
  })()`, context);
  const { logRows, summaryRows, matrixRows } = JSON.parse(JSON.stringify(result));
  assert.equal(logRows.length, 2);
  assert.equal(logRows[0][0], 2);
  assert.equal(logRows[0][3], 'Bob');
  assert.equal(logRows[0][4], 'No supported assets found');
  assert.equal(logRows[0][5], 'Carol');
  assert.equal(logRows[0][6], 'No supported assets found');
  const row = logRows[1];
  assert.equal(row.length, 9);
  assert.equal(row[0], 1);
  assert.equal(row[2], '2025 Wk 1');
  assert.equal(row[3], 'Alice');
  assert.equal(row[4], [
    'Received: 0.00 since / 0.00 with receiver',
    'Given away: 12.30 since / 10.10 with receiver',
    '',
    '1. Pick: 2027 Rd 1',
    '   0.00 pts since trade / 0.00 with receiver',
    '   Pending: pick not used yet',
  ].join('\n'));
  assert.equal(row[5], 'Bob');
  assert.equal(row[6], [
    'Received: 12.30 since / 10.10 with receiver',
    'Given away: 0.00 since / 0.00 with receiver',
    '',
    '1. Player: Player One (QB)',
    '   12.30 pts since trade / 10.10 with receiver',
  ].join('\n'));
  assert.equal(row[7], [
    'Carol',
    'Received: 0.00 since / 0.00 with receiver',
    'Given away: 0.00 since / 0.00 with receiver',
    '',
    '1. Player: Unknown (ID 12)',
    '   0.00 pts since trade / 0.00 with receiver',
    '   Name not found',
    '',
    '2. FAAB: $10 FAAB',
    '   0.00 pts since trade / 0.00 with receiver',
    '   No points assigned',
  ].join('\n'));
  assert.equal(row[8], '123456789012345678');
  assert.deepEqual(summaryRows.find(row => row[0] === 'Alice'),
    ['Alice', 1, 1, 2, 0, 12.3, -12.3, 0, 10.1, -10.1]);
  assert.deepEqual(matrixRows, [
    ['Alice', '', -12.3, 0], ['Bob', 12.3, '', 0], ['Carol', 0, 0, ''],
  ]);
});

test('Trade Log output uses matching columns and resizes one row per trade', () => {
  const context = contextForTests();
  const tables = {};
  const resized = [];
  const styled = [];
  const matchupWrites = [];
  const blowoutWrites = [];
  let cleanupCalls = 0;
  context.apiGet_ = () => ({ season: '2025', season_type: 'regular', week: 1 });
  context.loadLeagueChain_ = () => [{ league_id: 'league', season: '2025' }];
  context.apiGetMany_ = () => [];
  context.buildContext_ = () => ({
    rosterOwner: { '2025': { 1: 'a' } }, labels: { a: 'Alice' }, activeOwners: ['a'],
  });
  context.loadTransactions_ = () => ({
    trades: [{ lg: { season: '2025' }, tx: { transaction_id: '1', created: Date.UTC(2025, 8, 1), roster_ids: [1] } }],
    pickups: [], incomplete: false,
  });
  context.loadWaiverScores_ = () => ({ pickups: [], incomplete: false });
  context.buildRosterPickupScores_ = () => ({ pickups: [], incomplete: false });
  context.buildWaiverLeaderRows_ = () => [];
  context.loadScoring_ = () => new Map();
  context.loadMatchupRecords_ = () => ({ records: new Map(), blowouts: [], seasonGames: [], incomplete: false });
  context.loadDraftResults_ = () => ({ bySeason: {}, names: {} });
  context.getPlayerMap_ = () => ({});
  context.writeTable_ = (ss, name, headers, rows, options) => {
    tables[name] = { headers: [...headers], rows: JSON.parse(JSON.stringify(rows)), options };
    return {
      name,
      getRange: () => ({ setBackground() {} }),
      autoResizeRows: (start, count) => resized.push([name, start, count]),
    };
  };
  context.styleInfoSheet_ = () => {};
  context.writeMatchupRecords_ = (sheet, start, owners) => matchupWrites.push([sheet.name, start, [...owners]]);
  context.writeBlowoutsSheet_ = (ss, season, owners) => blowoutWrites.push([season, [...owners]]);
  context.removeReportLogos_ = () => { cleanupCalls++; };
  context.buildManagerDashboardRows_ = () => [];
  context.writeManagerDashboard_ = () => ({ name: 'Manager Dashboard' });
  context.styleTeamSummaryLegend_ = () => {};
  context.styleTradeLogAssets_ = (sheet, rows) => styled.push(rows.length);
  context.styleWaiverLeaders_ = () => {};
  context.reorderSheets_ = () => {};
  vm.runInContext('runUpdate_()', context);
  assert.equal(tables['Trade Log'].headers.length, 9);
  assert.equal(tables['Trade Log'].rows.length, 1);
  assert.equal(tables['Trade Log'].rows[0].length, tables['Trade Log'].headers.length);
  assert.equal(tables['Trade Log'].headers[4], 'Manager 1 Received');
  assert.equal(tables['Trade Log'].headers[6], 'Manager 2 Received');
  assert.equal(tables['Trade Log'].headers[7], 'Other Managers');
  assert.deepEqual(tables.Info.rows.map(row => row[0]), [
    'Last updated (Central)', 'Last updated (Eastern)', 'Script version', 'Seasons covered',
    'Trades logged', 'Assets logged', 'Sleeper state', 'Warnings', '',
    'Mobile Updates', 'Automatic updates', 'Force a full rebuild',
  ]);
  assert.deepEqual(styled, [1, 1]);
  assert.deepEqual(resized, [['Trade Log', 2, 1], ['Trade History', 2, 1]]);
  assert.equal(cleanupCalls, 1);
  assert.deepEqual(matchupWrites, [['Head-to-Head', 4, ['a']]]);
  assert.deepEqual(blowoutWrites, [['2025', ['a']]]);
});

test('update writes and styles the ranked trade sheet', () => {
  const context = contextForTests();
  for (const file of ['DraftProjection.js', 'ManagerDashboard.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  const tables = {}, styled = [], legends = [], dashboard = [];
  const draftSeason = String(new Date().getFullYear() + 1);
  const leagueSeason = String(Number(draftSeason) - 1);
  context.apiGet_ = path => path.endsWith('/traded_picks')
    ? [{ season: draftSeason, round: 1, roster_id: 1, owner_id: 2 }]
    : ({ season: '2025', season_type: 'regular', week: 2 });
  context.loadLeagueChain_ = () => [{ league_id: 'league', season: leagueSeason }];
  context.apiGetMany_ = () => [[], [
    { roster_id: 1, settings: { wins: 3, losses: 2, ties: 0 } },
    { roster_id: 2, settings: { wins: 4, losses: 1, ties: 0 } },
  ], []];
  context.buildContext_ = () => ({
    rosterOwner: { '2025': { 1: 'a', 2: 'b' }, [leagueSeason]: { 1: 'a', 2: 'b' } },
    labels: { a: 'Alice', b: 'Bob' }, activeOwners: ['a', 'b'],
  });
  const trade = { lg: { season: '2025' }, week: 1, tx: {
    transaction_id: '1', type: 'trade', created: Date.UTC(2025, 0, 1), roster_ids: [1, 2],
    adds: { p: 2 }, drops: { p: 1 },
    draft_picks: [{ season: draftSeason, round: 1, roster_id: 1, previous_owner_id: 1, owner_id: 2 }],
  } };
  context.loadTransactions_ = () => ({ trades: [trade], all: [trade], pickups: [], incomplete: false });
  context.loadScoring_ = () => new Map([['p', [[202501, 'b', 25]]]]);
  context.loadMatchupRecords_ = () => ({ records: new Map(), blowouts: [], seasonGames: [], incomplete: false });
  context.loadWaiverScores_ = () => ({ pickups: [], incomplete: false });
  context.buildRosterPickupScores_ = () => ({ pickups: [], incomplete: false });
  context.buildWaiverLeaderRows_ = () => [];
  context.loadDraftResults_ = () => ({ bySeason: {}, names: {} });
  context.getProjectedPickSlots_ = () => ({
    season: draftSeason, ranks: new Map([['Alice', 1], ['Bob', 2]]),
    rosterRanks: new Map([['1', 1], ['2', 2]]),
  });
  context.getPlayerMap_ = () => ({ p: { name: 'Player', pos: 'QB' } });
  context.writeTable_ = (ss, name, headers, rows) => {
    tables[name] = { headers: [...headers], rows: JSON.parse(JSON.stringify(rows)) };
    return { name, getRange: () => ({ setBackground() {} }), autoResizeRows() {} };
  };
  context.styleTradeLogAssets_ = (sheet, rows, columns) => styled.push([sheet.name, columns && [...columns]]);
  context.styleInfoSheet_ = () => {};
  context.writeMatchupRecords_ = () => {};
  context.writeBlowoutsSheet_ = () => {};
  context.removeReportLogos_ = () => {};
  context.writeManagerDashboard_ = (ss, rows) => dashboard.push(...JSON.parse(JSON.stringify(rows)));
  context.styleTeamSummaryLegend_ = sheet => legends.push(sheet.name);
  context.styleWaiverLeaders_ = () => {};
  context.reorderSheets_ = () => {};
  vm.runInContext('runUpdate_()', context);
  const top = tables['Top Trades'];
  assert.equal(top.rows.length, 1);
  assert.equal(top.rows[0].length, top.headers.length);
  assert.equal(top.rows[0][3], 25);
  assert.equal(top.headers[4], 'Outcome');
  assert.equal(top.rows[0][4], 'Winner: Bob');
  assert.equal(top.rows[0][10], 'Provisional: unresolved pick');
  assert.match(top.rows[0][8], /Player: Player/);
  assert.match(tables['Trade Log'].rows[0][6], new RegExp(draftSeason + ' Rd 1 \\(projected 1\\.01\\)'));
  assert.match(tables['Trade History'].rows.find(row => row[0] === 'Bob')[1],
    new RegExp(draftSeason + ' Rd 1 \\(projected 1\\.01\\)'));
  assert.match(top.rows[0][8], new RegExp(draftSeason + ' Rd 1 \\(projected 1\\.01\\)'));
  assert.deepEqual(styled, [['Trade Log', undefined], ['Trade History', [2, 3]], ['Top Trades', [7, 9, 10]]]);
  assert.deepEqual(legends, ['Team Summary']);
  const bobDashboard = dashboard.find(row => row[0] === 'Bob');
  assert.equal(bobDashboard[1], '4-1-0');
  assert.equal(bobDashboard[3], 1);
  assert.match(bobDashboard[9], new RegExp(draftSeason + ' 1\\.01 projected - original: Alice'));
  const history = tables['Trade History'];
  assert.deepEqual(history.headers, ['Manager', 'Assets Received', 'Assets Given Away']);
  assert.match(history.rows.find(row => row[0] === 'Alice')[2], /Given away: 2 assets \| 25\.00 since \/ 25\.00 with receiver/);
  assert.match(history.rows.find(row => row[0] === 'Bob')[1], /Player: Player \(QB\) \(Trade #1\)/);
});

test('trade history lists all assets in two cells per manager with trade log scoring', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const ctx = {
      rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol' }, activeOwners: ['a', 'b', 'c'],
    };
    const trades = [
      { lg: { season: '2025' }, tx: {
        transaction_id: '1', created: Date.UTC(2025, 0, 1), roster_ids: [1, 2, 3],
        adds: { p: 2 }, drops: { p: 1 },
        draft_picks: [{ season: '2027', round: 1, roster_id: 2, previous_owner_id: 2, owner_id: 1 }],
        waiver_budget: [{ sender: 1, receiver: 3, amount: 10 }],
      } },
      { lg: { season: '2025' }, tx: {
        transaction_id: '2', created: Date.UTC(2025, 0, 8), roster_ids: [2, 3],
        adds: { p: 3 }, drops: { p: 2 },
      } },
      { lg: { season: '2025' }, tx: {
        transaction_id: '3', created: Date.UTC(2025, 0, 9), roster_ids: [1],
        adds: { missing: null }, drops: { missing: 1 },
      } },
    ];
    const builder = new TradeReportBuilder(trades, { bySeason: {} }, ctx);
    const scores = new Map([
      ['p', [[202501, 'b', 10], [202502, 'c', 20]]],
      ['missing', [[202501, 'b', 5]]],
    ]);
    return builder.buildReports(builder.collectAssets(), scores, {
      p: { name: 'Player', pos: 'QB' }, missing: { name: 'Unknown recipient', pos: 'RB' },
    });
  })()`, context);
  const { historyRows } = JSON.parse(JSON.stringify(result));
  assert.equal(historyRows.length, 3);
  assert.ok(historyRows.every(row => row.length === 3));
  const alice = historyRows.find(row => row[0] === 'Alice');
  assert.match(alice[1], /Received: 1 asset \| 0\.00 since \/ 0\.00 with receiver/);
  assert.match(alice[1], /Pick: 2027 Rd 1 \(Trade #1\)/);
  assert.match(alice[1], /Pending: pick not used yet/);
  assert.match(alice[2], /Given away: 3 assets \| 35\.00 since \/ unavailable with receiver/);
  assert.match(alice[2], /Unknown recipient \(RB\) \(Trade #3\)\n   5\.00 pts since trade \/ receiver unknown/);
  assert.match(alice[2], /Player: Player \(QB\) \(Trade #1\)/);
  assert.match(alice[2], /FAAB: \$10 FAAB \(Trade #1\)/);
  assert.doesNotMatch(alice[1] + alice[2], /From:|To:|Bob|Carol/);
  const bob = historyRows.find(row => row[0] === 'Bob');
  assert.match(bob[1], /Received: 1 asset \| 30\.00 since \/ 10\.00 with receiver/);
  assert.match(bob[2], /Given away: 2 assets \| 30\.00 since \/ 20\.00 with receiver/);
  assert.match(bob[2], /Player: Player \(QB\) \(Trade #2\)/);
  assert.match(bob[2], /Pick: 2027 Rd 1 \(Trade #1\)/);
});

test('team summary legend fits a small sheet without writing over the table', () => {
  const context = contextForTests();
  vm.runInContext(fs.readFileSync(path.join(root, 'SheetHelpers.js'), 'utf8'), context);
  const writes = [], inserted = [];
  const sheet = {
    getMaxRows: () => 3,
    getMaxColumns: () => 10,
    insertRowsAfter: (after, count) => inserted.push(['rows', after, count]),
    insertColumnsAfter: (after, count) => inserted.push(['columns', after, count]),
    setColumnWidth() {},
    autoResizeRows() {},
    getRange(row, column, height, width) {
      const range = { setValues(values) { writes.push({ row, column, height, width, values }); return this; } };
      for (const method of ['setFontFamily', 'setFontSize', 'setFontWeight', 'setFontColor',
        'setBackground', 'setHorizontalAlignment', 'setVerticalAlignment', 'setWrap']) {
        range[method] = function () { return this; };
      }
      return range;
    },
  };
  context.sheet = sheet;
  vm.runInContext('styleTeamSummaryLegend_(sheet)', context);
  assert.deepEqual(inserted, [['rows', 3, 8], ['columns', 10, 3]]);
  assert.ok(writes.every(write => write.column > 10));
  assert.deepEqual(JSON.parse(JSON.stringify(writes[0].values)), [['Team Summary Legend', 'Meaning']]);
  const descriptions = Object.fromEntries(writes[1].values.map(row => [row[0], row[1]]));
  assert.deepEqual(Object.keys(descriptions), ['Team', 'Trades', 'Assets Received', 'Assets Sent',
    'Pts Received', 'Pts Given Away', 'Net Pts', 'On-Roster Received', 'On-Roster Given Away', 'On-Roster Net']);
  assert.match(descriptions['Pts Received'], /any roster.*[Uu]nrostered weeks count as zero/);
  assert.match(descriptions['On-Roster Given Away'], /receiving manager's roster/);
  assert.match(descriptions['Pts Given Away'], /unresolved picks and FAAB count as zero/);
});

test('unknown recipients are displayed without attributing assets to another manager', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const ctx = {
      rosterOwner: { '2025': { 1: 'a', 2: 'b' } },
      labels: { a: 'Alice', b: 'Bob' }, activeOwners: ['a', 'b'],
    };
    const trades = [{ lg: { season: '2025' }, tx: {
      transaction_id: '3', created: Date.UTC(2025, 8, 1), roster_ids: [1, 2],
      adds: { '11': null }, drops: { '11': 1 },
    } }];
    const builder = new TradeReportBuilder(trades, { bySeason: {} }, ctx);
    return builder.buildReports(builder.collectAssets(), new Map(), { '11': { name: 'Player One', pos: 'QB' } }).logRows;
  })()`, context);
  const row = JSON.parse(JSON.stringify(result))[0];
  assert.equal(row[3], 'Alice');
  assert.equal(row[4], 'Received: 0.00 since / 0.00 with receiver\nGiven away: 0.00 since / unavailable with receiver\n\nNothing received');
  assert.equal(row[5], 'Bob');
  assert.equal(row[6], 'Received: 0.00 since / 0.00 with receiver\nGiven away: 0.00 since / 0.00 with receiver\n\nNothing received');
  assert.equal(row[7], '(unknown)\n1. Player: Player One (QB)\n   0.00 pts since trade / receiver unknown');
});

test('per-manager totals sum all received and sent assets in multi-manager trades', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const ctx = {
      rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol' }, activeOwners: ['a', 'b', 'c'],
    };
    const trade = { lg: { season: '2025' }, tx: {
      transaction_id: '4', created: Date.UTC(2025, 8, 1), roster_ids: [1, 2, 3],
    } };
    const assets = [
      { from: 'a', to: 'b', kind: 'Player', name: 'One', ptsAny: 2.33, ptsOn: 1.13 },
      { from: 'a', to: 'b', kind: 'Pick', name: 'Two', ptsAny: -0.12, ptsOn: -0.12 },
      { from: 'b', to: 'a', kind: 'Player', name: 'Three', ptsAny: 4.20, ptsOn: 3.30 },
      { from: 'c', to: 'a', kind: 'Player', name: 'Four', ptsAny: 1.11, ptsOn: 0.11 },
    ];
    return new TradeReportBuilder([trade], { bySeason: {} }, ctx).buildTradeLogRow_(trade, 0, assets);
  })()`, context);
  const row = JSON.parse(JSON.stringify(result));
  assert.ok(row[4].startsWith('Received: 5.31 since / 3.41 with receiver\nGiven away: 2.21 since / 1.01 with receiver'));
  assert.ok(row[6].startsWith('Received: 2.21 since / 1.01 with receiver\nGiven away: 4.20 since / 3.30 with receiver'));
  assert.ok(row[7].startsWith('Carol\nReceived: 0.00 since / 0.00 with receiver\nGiven away: 1.11 since / 0.11 with receiver'));
});

test('top trades rank receiver-roster net, include multi-manager trades and all ties at third', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const ctx = {
      rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol' }, activeOwners: ['a', 'b', 'c'],
    };
    const trade = (id, roster_ids) => ({ lg: { season: '2025' }, tx: {
      transaction_id: String(id), created: Date.UTC(2025, 0, id), roster_ids,
    } });
    const trades = [trade(1, [1, 2]), trade(2, [1, 2, 3]), trade(3, [1, 2]),
      trade(4, [1, 2]), trade(5, [1, 2]), trade(6, [1, 2])];
    const asset = (tradeIdx, pid, from, to, kind = 'Player') => ({
      tradeIdx, txid: String(tradeIdx + 1), startIdx: 202501, pickSeason: 0,
      kind, pid, from, to, text: kind === 'Pick' ? '2027 Rd 1' : '', note: '',
    });
    const assets = [
      asset(0, 'p1', 'a', 'b'), asset(0, 'p2', 'b', 'a'),
      asset(1, 'p3', 'a', 'b'), asset(1, 'p4', 'b', 'c'), asset(1, 'p5', 'c', 'a'),
      asset(2, 'p6', 'a', 'b'), asset(2, 'p7', 'b', 'a'),
      asset(3, 'p8', 'a', 'b'), asset(3, null, 'b', 'a', 'Pick'),
      asset(4, 'p9', 'a', 'b'), asset(5, 'p10', 'a', null),
    ];
    const scoring = new Map([
      ['p1', [[202501, 'b', 100], [202502, 'a', 1000]]], ['p2', [[202501, 'a', 20]]],
      ['p3', [[202501, 'b', 70]]], ['p4', [[202501, 'c', 10]]], ['p5', [[202501, 'a', 5]]],
      ['p6', [[202501, 'b', 50]]], ['p7', [[202501, 'a', 20]]], ['p8', [[202501, 'b', 30]]],
      ['p9', [[202501, 'b', 5]]], ['p10', [[202501, 'b', 1000]]],
    ]);
    return new TradeReportBuilder(trades, { bySeason: {} }, ctx).buildReports(assets, scoring, {});
  })()`, context);
  const { topTradeRows: rows, topTradesExcluded } = JSON.parse(JSON.stringify(result));
  assert.equal(topTradesExcluded, 1);
  assert.deepEqual(rows.map(row => [row[0], row[1], row[3]]), [
    [1, 1, 80], [2, 2, 65], [3, 3, 30], [3, 4, 30],
  ]);
  assert.equal(rows[0][4], 'Winner: Bob');
  assert.equal(rows[1][4], 'Bob: +60.00\nCarol: +5.00\nAlice: -65.00');
  assert.match(rows[1][9], /Carol/);
  assert.equal(rows[0][10], 'Incomplete data; Ongoing');
  assert.equal(rows[3][10], 'Incomplete data; Provisional: unresolved pick');
  assert.equal(rows[0][11], '1');
});

test('top trades flag missing source data and keep provisional picks visible', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const ctx = { rosterOwner: { '2025': { 1: 'a', 2: 'b' } },
      labels: { a: 'Alice', b: 'Bob' }, activeOwners: ['a', 'b'] };
    const trade = { lg: { season: '2025' }, tx: {
      transaction_id: '1', created: Date.UTC(2025, 0, 1), roster_ids: [1, 2],
      draft_picks: [{ season: '2027', round: 1, roster_id: 1, previous_owner_id: 1, owner_id: 2 }],
    } };
    const builder = new TradeReportBuilder([trade], { bySeason: {} }, ctx);
    return builder.buildReports(builder.collectAssets(), new Map(), {}, true);
  })()`, context);
  const { topTradeRows, topTradesExcluded } = JSON.parse(JSON.stringify(result));
  assert.equal(topTradesExcluded, 0);
  assert.equal(topTradeRows.length, 1);
  assert.equal(topTradeRows[0][3], 0);
  assert.equal(topTradeRows[0][4], 'Even trade');
  assert.equal(topTradeRows[0][10], 'Incomplete data; Provisional: unresolved pick');
});

test('top trades follow a startup pick through later picks and further player trades', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const lg = { season: '2025' };
    const ctx = { rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol' }, activeOwners: ['a', 'b', 'c'] };
    const pick = (round, slot, from, to) => ({
      season: '2025', round, roster_id: slot, previous_owner_id: from, owner_id: to,
    });
    const original = { lg, week: 1, tx: { transaction_id: '1', type: 'trade',
      created: Date.UTC(2025, 0, 1), roster_ids: [1, 2],
      adds: { other: 1 }, drops: { other: 2 }, draft_picks: [pick(1, 1, 1, 2)] } };
    const second = { lg, week: 1, tx: { transaction_id: '2', type: 'trade',
      created: Date.UTC(2025, 0, 2), roster_ids: [2, 3],
      draft_picks: [pick(1, 1, 2, 3), pick(1, 2, 3, 2), pick(1, 3, 3, 2)] } };
    const third = { lg, week: 3, tx: { transaction_id: '3', type: 'trade',
      created: Date.UTC(2025, 8, 19), roster_ids: [1, 2],
      adds: { rich: 1, replacement: 2 }, drops: { rich: 2, replacement: 1 } } };
    const draft = { bySeason: { '2025': { slotToRoster: { 1: 1, 2: 2, 3: 3 }, picks: [
      { round: 1, draft_slot: 1, player_id: 'love' },
      { round: 1, draft_slot: 2, player_id: 'rich' },
      { round: 1, draft_slot: 3, player_id: 'tuten' },
    ] } } };
    const scoring = new Map([
      ['love', [[202501, 'c', 90]]], ['other', [[202501, 'a', 110]]],
      ['rich', [[202501, 'b', 10], [202502, 'b', 20], [202503, 'b', 30], [202504, 'a', 50]]],
      ['tuten', [[202501, 'b', 40]]], ['replacement', [[202504, 'b', 60]]],
    ]);
    const players = {};
    ['love', 'other', 'rich', 'tuten', 'replacement'].forEach(id => players[id] = { name: id, pos: 'QB' });
    const trades = [original, second, third], builder = new TradeReportBuilder(trades, draft, ctx);
    return builder.buildReports(builder.collectAssets(), scoring, players, false, trades);
  })()`, context);
  const report = JSON.parse(JSON.stringify(result));
  const original = report.topTradeRows.find(row => row[1] === 1);
  assert.ok(original);
  assert.equal(report.topTradeChainsIncomplete, false);
  assert.equal(original[3], 50);
  assert.equal(original[4], 'Winner: Bob');
  assert.match(original[8], /Received: 160\.00 on roster incl\. later trades/);
  assert.match(original[8], /Pick: 2025 Rd 1 → love[\s\S]*0\.00 pts on roster \(traded away\)/);
  assert.match(original[8], /Pick: 2025 Rd 1[\s\S]*rich[\s\S]*60\.00 pts on roster \(later trade\)/);
  assert.match(original[8], /tuten[\s\S]*40\.00 pts on roster \(later trade\)/);
  assert.match(original[8], /replacement[\s\S]*60\.00 pts on roster \(later trade\)/);
  const log = report.logRows.find(row => row[0] === 1);
  assert.match(log[6], /0\.00 with receiver/);
});

test('a bundled later trade credits all returns once, without double-counting them', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const lg = { season: '2025' };
    const ctx = { rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol' }, activeOwners: ['a', 'b', 'c'] };
    const first = { lg, week: 1, tx: { transaction_id: '1', type: 'trade',
      created: Date.UTC(2025, 0, 1), roster_ids: [1, 2],
      adds: { p: 2, q: 2 }, drops: { p: 1, q: 1 } } };
    const later = { lg, week: 3, tx: { transaction_id: '2', type: 'trade',
      created: Date.UTC(2025, 8, 19), roster_ids: [2, 3],
      adds: { p: 3, q: 3, r: 2 }, drops: { p: 2, q: 2, r: 3 } } };
    const scoring = new Map([
      ['p', [[202501, 'b', 10]]], ['q', [[202502, 'b', 20]]], ['r', [[202504, 'b', 50]]],
    ]);
    const players = { p: { name: 'P' }, q: { name: 'Q' }, r: { name: 'R' } };
    const builder = new TradeReportBuilder([first, later], { bySeason: {} }, ctx);
    return builder.buildReports(builder.collectAssets(), scoring, players, false, [first, later]);
  })()`, context);
  const report = JSON.parse(JSON.stringify(result));
  assert.equal(report.topTradesAmbiguous, 0);
  const original = report.topTradeRows.find(row => row[1] === 1);
  assert.equal(original[3], 80);
  assert.match(original[8], /Received: 80\.00 on roster incl\. later trades/);
  assert.equal((original[8].match(/Player: R/g) || []).length, 1);
  assert.match(original[6], /Given away: 80\.00 on roster incl\. later trades/);
});

test('a later bundle containing an unrelated asset excludes each affected original trade', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const lg = { season: '2025' };
    const ctx = { rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol' }, activeOwners: ['a', 'b', 'c'] };
    const first = { lg, week: 1, tx: { transaction_id: '1', type: 'trade',
      created: Date.UTC(2025, 0, 1), roster_ids: [1, 2], adds: { p: 2 }, drops: { p: 1 } } };
    const second = { lg, week: 1, tx: { transaction_id: '2', type: 'trade',
      created: Date.UTC(2025, 0, 2), roster_ids: [2, 3],
      adds: { p: 3, r: 2 }, drops: { p: 2, r: 3 } } };
    const third = { lg, week: 2, tx: { transaction_id: '3', type: 'trade',
      created: Date.UTC(2025, 8, 12), roster_ids: [1, 2],
      adds: { r: 1, unrelated: 1, replacement: 2 },
      drops: { r: 2, unrelated: 2, replacement: 1 } } };
    const trades = [first, second, third], builder = new TradeReportBuilder(trades, { bySeason: {} }, ctx);
    const players = { p: { name: 'P' }, r: { name: 'R' }, unrelated: { name: 'Unrelated' },
      replacement: { name: 'Replacement' } };
    return builder.buildReports(builder.collectAssets(), new Map([['replacement', [[202503, 'b', 50]]]]),
      players, false, trades);
  })()`, context);
  const report = JSON.parse(JSON.stringify(result));
  assert.equal(report.topTradesAmbiguous, 2);
  assert.equal(report.topTradesExcluded, 0);
  assert.equal(report.topTradeChainsIncomplete, false);
  assert.deepEqual(report.topTradeRows.map(row => row[1]), [3]);
  assert.equal(report.topTradeRows[0][10], 'Ongoing');
  assert.equal(report.logRows.length, 3);
});

test('bundling a linked asset with an unrelated pick or outgoing FAAB is ambiguous', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const lg = { season: '2025' };
    const ctx = { rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol' }, activeOwners: ['a', 'b', 'c'] };
    const first = { lg, week: 1, tx: { transaction_id: '1', type: 'trade',
      created: Date.UTC(2025, 0, 1), roster_ids: [1, 2], adds: { p: 2 }, drops: { p: 1 } } };
    return ['pick', 'faab'].map(kind => {
      const later = { lg, week: 1, tx: { transaction_id: '2', type: 'trade',
        created: Date.UTC(2025, 0, 2), roster_ids: [2, 3],
        adds: { p: 3, r: 2 }, drops: { p: 2, r: 3 } } };
      if (kind === 'pick') later.tx.draft_picks = [
        { season: '2026', round: 1, roster_id: 2, previous_owner_id: 2, owner_id: 3 },
      ];
      else later.tx.waiver_budget = [{ sender: 2, receiver: 3, amount: 10 }];
      const builder = new TradeReportBuilder([first, later], { bySeason: {} }, ctx);
      return builder.buildReports(builder.collectAssets(), new Map(),
        { p: { name: 'P' }, r: { name: 'R' } }, false, [first, later]);
    });
  })()`, context);
  for (const report of JSON.parse(JSON.stringify(result))) {
    assert.equal(report.topTradesAmbiguous, 1);
    assert.deepEqual(report.topTradeRows.map(row => row[1]), [2]);
  }
});

test('bundled returns are credited in full to each original sender in a multi-manager trade', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const lg = { season: '2025' };
    const ctx = { rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c', 4: 'd' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol', d: 'Dan' }, activeOwners: ['a', 'b', 'c', 'd'] };
    const first = { lg, week: 1, tx: { transaction_id: '1', type: 'trade',
      created: Date.UTC(2025, 0, 1), roster_ids: [1, 2, 3],
      adds: { p: 2, q: 2 }, drops: { p: 1, q: 3 } } };
    const later = { lg, week: 1, tx: { transaction_id: '2', type: 'trade',
      created: Date.UTC(2025, 0, 2), roster_ids: [2, 4],
      adds: { p: 4, q: 4, r: 2 }, drops: { p: 2, q: 2, r: 4 } } };
    const builder = new TradeReportBuilder([first, later], { bySeason: {} }, ctx);
    return builder.buildReports(builder.collectAssets(), new Map([['r', [[202501, 'b', 50]]]]),
      { p: { name: 'P' }, q: { name: 'Q' }, r: { name: 'R' } }, false, [first, later]);
  })()`, context);
  const row = JSON.parse(JSON.stringify(result)).topTradeRows.find(row => row[1] === 1);
  assert.equal(row[3], 50);
  assert.equal(row[4], 'Bob: +50.00\nAlice: -50.00\nCarol: -50.00');
  assert.match(row[8], /Received: 50\.00 on roster incl\. later trades/);
});

test('a dropped asset does not link an unrelated later reacquisition and trade', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const lg = { season: '2025' };
    const ctx = { rosterOwner: { '2025': { 1: 'a', 2: 'b', 3: 'c' } },
      labels: { a: 'Alice', b: 'Bob', c: 'Carol' }, activeOwners: ['a', 'b', 'c'] };
    const first = { lg, week: 1, tx: { transaction_id: '1', type: 'trade',
      created: Date.UTC(2025, 0, 1), roster_ids: [1, 2], adds: { p: 2 }, drops: { p: 1 } } };
    const drop = { lg, week: 3, tx: { transaction_id: '2', type: 'free_agent',
      created: Date.UTC(2025, 8, 19), drops: { p: 2 } } };
    const reacquire = { lg, week: 4, tx: { transaction_id: '3', type: 'waiver',
      created: Date.UTC(2025, 8, 23), adds: { p: 2 } } };
    const later = { lg, week: 5, tx: { transaction_id: '4', type: 'trade',
      created: Date.UTC(2025, 9, 3), roster_ids: [2, 3],
      adds: { p: 3, r: 2 }, drops: { p: 2, r: 3 } } };
    const scoring = new Map([['p', [[202501, 'b', 5], [202504, 'b', 100]]],
      ['r', [[202506, 'b', 200]]]]);
    const builder = new TradeReportBuilder([first, later], { bySeason: {} }, ctx);
    return builder.buildReports(builder.collectAssets(), scoring,
      { p: { name: 'P' }, r: { name: 'R' } }, false, [first, drop, reacquire, later]);
  })()`, context);
  const report = JSON.parse(JSON.stringify(result));
  const original = report.topTradeRows.find(row => row[1] === 1);
  assert.equal(original[3], 5);
  assert.doesNotMatch(original[8], /Player: R/);
  assert.match(report.logRows.find(row => row[0] === 1)[6], /105\.00 with receiver/);
});

test('top trade chains flag unavailable transaction history', () => {
  const context = contextForTests();
  const result = vm.runInContext(`(() => {
    const ctx = { rosterOwner: { '2025': { 1: 'a', 2: 'b' } },
      labels: { a: 'Alice', b: 'Bob' }, activeOwners: ['a', 'b'] };
    const trade = { lg: { season: '2025' }, tx: { transaction_id: '1', created: Date.UTC(2025, 0, 1),
      roster_ids: [1, 2], adds: { p: 2 }, drops: { p: 1 } } };
    const builder = new TradeReportBuilder([trade], { bySeason: {} }, ctx);
    return builder.buildReports(builder.collectAssets(), new Map([['p', [[202501, 'b', 15]]]]),
      { p: { name: 'P' } }, false);
  })()`, context);
  const report = JSON.parse(JSON.stringify(result));
  assert.equal(report.topTradeChainsIncomplete, true);
  assert.match(report.topTradeRows[0][10], /^Incomplete data/);
});

test('highlighting distinguishes totals and asset types without styling manager names', () => {
  const calls = [];
  const spreadsheetApp = {
    newTextStyle() {
      const style = {};
      return {
        setBold(value) { style.bold = value; return this; },
        setForegroundColor(value) { style.color = value; return this; },
        build() { return style; },
      };
    },
    newRichTextValue() {
      const value = { text: '', styles: [] };
      return {
        setText(text) { value.text = text; return this; },
        setTextStyle(start, end, style) { value.styles.push({ start, end, style }); return this; },
        build() { return value; },
      };
    },
  };
  const sheet = {
    getRange(row, column, height, width) {
      return { setRichTextValues(values) { calls.push({ row, column, height, width, values }); } };
    },
  };
  const context = vm.createContext({ SpreadsheetApp: spreadsheetApp, sheet });
  vm.runInContext(fs.readFileSync(path.join(root, 'SheetHelpers.js'), 'utf8'), context);
  vm.runInContext(`styleTradeLogAssets_(sheet, [
    [1, '', '', 'Alice', 'Received: 0.00 since / 0.00 with receiver\\nGiven away: 5.00 since / 2.00 with receiver\\n\\n1. Pick: 2027 Rd 1\\n   0.00 pts', 'Bob',
      '1. Player: Player One (QB)\\n   12.30 pts',
      'Carol\\nReceived: 5.00 since / 2.00 with receiver\\nGiven away: 0.00 since / 0.00 with receiver\\n\\n1. Player: Player Two\\n   0.00 pts\\n\\n2. FAAB: $10 FAAB\\n   0.00 pts', '1'],
    [2, '', '', 'Alice', 'Nothing received', '', '', '', '2']
  ])`, context);
  assert.deepEqual(calls.map(call => call.column), [5, 7, 8]);
  function styledLines(value) {
    return value.styles.map(style => ({
      text: value.text.slice(style.start, style.end),
      color: style.style.color,
      bold: style.style.bold,
    }));
  }
  assert.deepEqual(styledLines(calls[0].values[0][0]), [
    { text: '1. Pick: 2027 Rd 1', color: '#7e22ce', bold: true },
    { text: 'Received: 0.00 since / 0.00 with receiver', color: '#0f766e', bold: true },
    { text: 'Given away: 5.00 since / 2.00 with receiver', color: '#0f766e', bold: true },
  ]);
  assert.deepEqual(styledLines(calls[1].values[0][0]), [
    { text: '1. Player: Player One (QB)', color: '#1d4ed8', bold: true },
  ]);
  assert.deepEqual(styledLines(calls[2].values[0][0]), [
    { text: '1. Player: Player Two', color: '#1d4ed8', bold: true },
    { text: '2. FAAB: $10 FAAB', color: '#15803d', bold: true },
    { text: 'Received: 5.00 since / 2.00 with receiver', color: '#0f766e', bold: true },
    { text: 'Given away: 0.00 since / 0.00 with receiver', color: '#0f766e', bold: true },
  ]);
  assert.deepEqual(styledLines(calls[0].values[1][0]), []);
});
