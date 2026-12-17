const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function createContext() {
  const context = vm.createContext({ SLEEPER_LEAGUE_ID: 'test-league', Logger: { log() {} } });
  for (const file of ['Code.js', 'TradeData.js', 'WaiverLeaders.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  return context;
}

test('transaction loading preserves trades while collecting completed waiver and free-agent pickups', () => {
  const context = createContext();
  context.apiGetMany_ = paths => paths.map((path, i) => {
    if (i === 0) return [
      { transaction_id: '1', type: 'trade', status: 'complete', created: 3 },
      { transaction_id: '2', type: 'waiver', status: 'complete', created: 1 },
      { transaction_id: '3', type: 'free_agent', status: 'complete', created: 2 },
      { transaction_id: '4', type: 'waiver', status: 'pending', created: 4 },
      { transaction_id: '5', type: 'commissioner', status: 'complete', created: 5 },
    ];
    if (i === 1) return [{ transaction_id: '1', type: 'trade', status: 'complete', created: 3 }];
    if (i === 2) return undefined;
    return [];
  });
  const result = vm.runInContext(`(() => {
    const warnings = [];
    return { data: loadTransactions_([{ season: '2025', league_id: 'league' }], warnings), warnings };
  })()`, context);
  const { data, warnings } = JSON.parse(JSON.stringify(result));
  assert.deepEqual(data.trades.map(item => item.tx.transaction_id), ['1']);
  assert.deepEqual(data.pickups.map(item => item.tx.transaction_id), ['2', '3']);
  assert.ok(data.all.some(item => item.tx.type === 'commissioner'));
  assert.equal(data.incomplete, true);
  assert.deepEqual(warnings, ['Could not load /league/league/transactions/3']);
});

test('weekly, newest-season and all-time leaders include ties and correct roster-week points', () => {
  const context = createContext();
  const requests = [];
  context.apiGetMany_ = paths => {
    requests.push([...paths]);
    return paths.map(path => ({
      '/league/old/matchups/1': [
        { roster_id: 1, players_points: { old1: 30.5 } },
        { roster_id: 2, players_points: { old2: 30.5 } },
      ],
      '/league/new/matchups/1': [
        { roster_id: 1, players_points: { zero: 0, negative: -1 } },
        { roster_id: 2, players_points: { wrongRoster: 99 } },
      ],
      '/league/new/matchups/2': [
        { roster_id: 1, players_points: { new1: 10.126 } },
        { roster_id: 2, players_points: { new2: 10.125 } },
      ],
      '/league/new/matchups/3': [
        { roster_id: 1, players_points: { live: 3 } },
      ],
    })[path]);
  };
  const result = vm.runInContext(`(() => {
    const old = { league_id: 'old', season: '2024', status: 'complete' };
    const current = { league_id: 'new', season: '2025', status: 'in_season' };
    const pickup = (lg, week, id, type, adds) => ({
      lg, week, tx: { transaction_id: id, leg: week, type, adds },
    });
    const transactions = [
      pickup(old, 1, '1', 'waiver', { old1: 1, old2: 2 }),
      pickup(current, 1, '2', 'waiver', { zero: 1, negative: 1, wrongRoster: 1 }),
      pickup(current, 1, '3', 'free_agent', { zero: 1 }),
      pickup(current, 2, '4', 'free_agent', { new1: 1, new2: 2 }),
      pickup(current, 3, '5', 'waiver', { live: 1 }),
      pickup(current, 4, '6', 'waiver', { future: 1 }),
    ];
    const warnings = [];
    const scores = loadWaiverScores_(transactions, { season: '2025', season_type: 'regular', week: 3 }, warnings);
    const ctx = {
      rosterOwner: { '2024': { 1: 'a', 2: 'b' }, '2025': { 1: 'a', 2: 'b' } },
      labels: { a: 'Alice', b: 'Bob' },
    };
    const players = {};
    scores.pickups.forEach(p => players[p.pid] = { name: p.pid, pos: 'QB' });
    return { scores, warnings, rows: buildWaiverLeaderRows_(scores.pickups, '2025', ctx, players, false) };
  })()`, context);
  const { scores, warnings, rows } = JSON.parse(JSON.stringify(result));
  assert.deepEqual(warnings, []);
  assert.equal(scores.incomplete, false);
  assert.equal(scores.pickups.length, 7);
  assert.equal(scores.pickups.filter(p => p.pid === 'zero').length, 1);
  assert.ok(!scores.pickups.some(p => ['wrongRoster', 'future'].includes(p.pid)));
  assert.deepEqual(requests[0], [
    '/league/old/matchups/1', '/league/new/matchups/1',
    '/league/new/matchups/2', '/league/new/matchups/3',
  ]);
  assert.deepEqual(rows.map(row => [row[0], row[1], row[3], row[5], row[7]]), [
    ['Newest season best', '2025 / Week 2\n2025 / Week 2', 'new1\nnew2', '10.13\n10.13', 'Provisional\nProvisional'],
    ['All-time best', '2024 / Week 1\n2024 / Week 1', 'old1\nold2', '30.50\n30.50', 'Final\nFinal'],
    ['', '', '', '', ''],
    ['Week 1', '2024\n2024', 'old1\nold2', '30.50\n30.50', 'Final\nFinal'],
    ['Week 1', '2025', 'zero', 0, 'Final'],
    ['Week 2', '2025\n2025', 'new1\nnew2', '10.13\n10.13', 'Provisional\nProvisional'],
    ['Week 3', '2025', 'live', 3, 'Provisional'],
  ]);
  assert.equal(rows[0][2], 'Alice\nBob');
  assert.equal(rows[0][6], 'Free agent\nFree agent');
  assert.equal(rows[1][2], 'Alice\nBob');
});

test('all-time ties across seasons keep details and status aligned in one row', () => {
  const context = createContext();
  const result = vm.runInContext(`(() => {
    const pickups = [
      { season: '2024', week: 1, rosterId: 1, pid: 'p1', points: 15, type: 'waiver', final: true },
      { season: '2025', week: 2, rosterId: 2, pid: 'p2', points: 15, type: 'free_agent', final: false },
    ];
    const ctx = { rosterOwner: { '2024': { 1: 'a' }, '2025': { 2: 'b' } }, labels: { a: 'Alice', b: 'Bob' } };
    const players = { p1: { name: 'First', pos: 'QB' }, p2: { name: 'Second', pos: 'WR' } };
    return buildWaiverLeaderRows_(pickups, '2025', ctx, players, false, pickups, true);
  })()`, context);
  const rows = JSON.parse(JSON.stringify(result));
  const allTime = rows.filter(row => row[0] === 'All-time best');
  assert.equal(allTime.length, 1);
  assert.deepEqual(allTime[0], [
    'All-time best', '2024 / Week 1\n2025 / Week 2', 'Alice\nBob',
    'First\nSecond', 'QB\nWR', '15.00\n15.00',
    'Waiver\nFree agent', 'Final\nProvisional',
  ]);
  const roster = rows.find(row => row[0] === 'All-time roster points');
  assert.equal(roster[7], 'Final - incomplete data\nProvisional - incomplete data');
});

test('incomplete matchup data is reported even when no winners can be scored', () => {
  const context = createContext();
  context.apiGetMany_ = paths => paths.map(() => undefined);
  const result = vm.runInContext(`(() => {
    const warnings = [];
    const scores = loadWaiverScores_([{
      lg: { league_id: 'league', season: '2024', status: 'complete' }, week: 1,
      tx: { transaction_id: '1', type: 'waiver', adds: { p: 1 } },
    }], { season: '2025', season_type: 'regular', week: 1 }, warnings);
    return { scores, warnings, rows: buildWaiverLeaderRows_(scores.pickups, '2024', { rosterOwner: {}, labels: {} }, {}, scores.incomplete) };
  })()`, context);
  const { scores, warnings, rows } = JSON.parse(JSON.stringify(result));
  assert.equal(scores.incomplete, true);
  assert.equal(scores.pickups.length, 0);
  assert.deepEqual(warnings, ['Could not load waiver scoring from /league/league/matchups/1.']);
  assert.equal(rows[0][0], 'Incomplete data');
  assert.match(rows[0][3], /Info tab/);
});

test('update writes waiver leaders using the existing player-name lookup', () => {
  const context = createContext();
  vm.runInContext(fs.readFileSync(path.join(root, 'TradeReportBuilder.js'), 'utf8'), context);
  const tables = {}, nameRequests = [], reordered = [], styled = [];
  context.SpreadsheetApp = { getActiveSpreadsheet: () => ({ toast() {} }) };
  context.Utilities = { formatDate: () => 'fixed date' };
  context.apiGet_ = () => ({ season: '2026', season_type: 'regular', week: 1 });
  const league = { league_id: 'league', season: '2025', status: 'complete' };
  context.loadLeagueChain_ = () => [league];
  context.buildContext_ = () => ({
    rosterOwner: { '2025': { 1: 'a' } }, labels: { a: 'Alice' }, activeOwners: ['a'], drafts: {},
  });
  const pickup = { lg: league, week: 1, tx: { transaction_id: '1', created: Date.UTC(2025, 8, 1), type: 'waiver', adds: { p1: 1 } } };
  context.loadTransactions_ = () => ({ trades: [], incomplete: false, pickups: [pickup], all: [pickup] });
  context.apiGetMany_ = paths => paths.map(path => path.endsWith('/matchups/1')
    ? [{ roster_id: 1, players_points: { p1: 12.5 } }]
    : []);
  context.loadScoring_ = () => new Map([['p1', [[202501, 'a', 12.5]]]]);
  context.loadMatchupRecords_ = () => ({ records: new Map(), blowouts: [], seasonGames: [], incomplete: false });
  context.loadDraftResults_ = () => ({ bySeason: {}, names: {} });
  context.getPlayerMap_ = (ss, ids) => {
    nameRequests.push([...ids]);
    return { p1: { name: 'Pickup Player', pos: 'RB' } };
  };
  context.writeTable_ = (ss, name, headers, rows) => {
    tables[name] = { headers: [...headers], rows: JSON.parse(JSON.stringify(rows)) };
    return { getRange: () => ({ setBackground() {} }), autoResizeRows() {} };
  };
  context.styleInfoSheet_ = () => {};
  context.writeMatchupRecords_ = () => {};
  context.writeBlowoutsSheet_ = () => {};
  context.removeReportLogos_ = () => {};
  context.buildManagerDashboardRows_ = () => [];
  context.writeManagerDashboard_ = () => {};
  context.styleTeamSummaryLegend_ = () => {};
  context.styleTradeLogAssets_ = () => {};
  context.styleWaiverLeaders_ = (sheet, rows) => styled.push(rows.length);
  context.reorderSheets_ = (ss, names) => reordered.push(...names);
  vm.runInContext('runUpdate_()', context);
  assert.deepEqual(nameRequests, [['p1']]);
  assert.deepEqual(tables['Waiver Leaders'].rows, [
    ['Newest season best', '2025 / Week 1', 'Alice', 'Pickup Player', 'RB', 12.5, 'Waiver', 'Final'],
    ['All-time best', '2025 / Week 1', 'Alice', 'Pickup Player', 'RB', 12.5, 'Waiver', 'Final'],
    ['All-time roster points', '2025 / Week 1', 'Alice', 'Pickup Player', 'RB', 12.5, 'Waiver', 'Provisional'],
    ['', '', '', '', '', '', '', ''],
    ['Week 1', '2025', 'Alice', 'Pickup Player', 'RB', 12.5, 'Waiver', 'Final'],
  ]);
  assert.ok(reordered.includes('Waiver Leaders'));
  assert.deepEqual(styled, [5]);
});

test('waiver formatting keeps tied lines aligned and styles the separator', () => {
  const rules = [], ranges = [], resized = [], clipped = [], separators = [];
  const spreadsheetApp = {
    WrapStrategy: { CLIP: 'clip' },
    newConditionalFormatRule() {
      const rule = {};
      return {
        whenFormulaSatisfied(formula) { rule.formula = formula; return this; },
        setBackground(background) { rule.background = background; return this; },
        setRanges(value) { rule.ranges = value; return this; },
        build() { return rule; },
      };
    },
  };
  const sheet = {
    getRange(row, column, height, width) {
      const range = { row, column, height, width };
      ranges.push(range);
      return Object.assign(range, {
        setWrapStrategy(strategy) { clipped.push([row, column, height, width, strategy]); return this; },
        setBorder(...values) { separators.push(['border', row, ...values]); return this; },
        setBackground(color) { separators.push(['background', row, color]); return this; },
      });
    },
    getConditionalFormatRules() { return []; },
    setConditionalFormatRules(value) { rules.push(...value); },
    autoResizeRows(row, count) { resized.push([row, count]); },
    setRowHeight(row, height) { separators.push(['height', row, height]); },
  };
  const context = vm.createContext({ SpreadsheetApp: spreadsheetApp, sheet });
  vm.runInContext(fs.readFileSync(path.join(root, 'SheetHelpers.js'), 'utf8'), context);
  vm.runInContext(`styleWaiverLeaders_(sheet, [
    ['All-time best', '', '', 'First\\nSecond', '', '15.00\\n15.00', '', ''],
    ['', '', '', '', '', '', '', ''],
    ['Week 1', '2025', 'Alice', 'First', 'QB', 15, 'Waiver', 'Final'],
  ])`, context);
  assert.deepEqual(ranges.map(({ row, column, height, width }) => ({ row, column, height, width })), [
    { row: 2, column: 1, height: 3, width: 8 },
    { row: 2, column: 2, height: 1, width: 7 },
    { row: 3, column: 1, height: 1, width: 8 },
  ]);
  assert.deepEqual(clipped, [[2, 2, 1, 7, 'clip']]);
  assert.deepEqual(separators, [
    ['height', 2, 48],
    ['border', 3, false, false, false, false, false, false],
    ['background', 3, '#ffffff'],
    ['height', 3, 12],
  ]);
  assert.deepEqual(rules.map(rule => rule.formula), [
    '=$A2="Newest season best"', '=$A2="All-time best"', '=$A2="All-time roster points"',
    '=$A2="Incomplete data"', '=AND(REGEXMATCH($A2,"^Week [0-9]+$"),ISEVEN(ROW()))',
  ]);
  assert.deepEqual(resized, [[2, 3]]);
});

test('roster pickup totals stop at departure, handle same-week reacquisition and span seasons', () => {
  const context = createContext();
  const result = vm.runInContext(`(() => {
    const old = { league_id: 'old', season: '2025', status: 'complete' };
    const current = { league_id: 'new', season: '2026', status: 'in_season' };
    const ctx = {
      rosterOwner: { '2025': { 1: 'a', 2: 'b' }, '2026': { 7: 'b' } },
      labels: { a: 'Alice', b: 'Bob' },
    };
    const event = (week, id, type, adds, drops) => ({
      lg: old, week, tx: { transaction_id: id, created: Number(id) * 1000, leg: week, type, adds, drops },
    });
    const transactions = [
      event(1, '1', 'waiver', { p: 1 }, null),
      event(3, '2', 'free_agent', null, { p: 1 }),
      event(3, '3', 'free_agent', { p: 1 }, null),
      event(4, '4', 'commissioner', null, { p: 1 }),
      event(4, '5', 'waiver', { p: 2 }, null),
      event(5, '6', 'trade', { p: 1 }, null),
    ];
    const scoring = new Map([['p', [
      [202501, 'a', 10], [202502, 'a', 20], [202503, 'a', 30],
      [202504, 'a', 40], [202505, 'a', 50], [202504, 'b', 11],
      [202601, 'b', 20], [202602, 'b', 30],
    ]]]);
    const warnings = [];
    const result = buildRosterPickupScores_(transactions, [old, current], ctx, scoring,
      { season: '2026', season_type: 'regular', week: 5 }, warnings);
    const rows = buildWaiverLeaderRows_([], '2026', ctx, { p: { name: 'Player', pos: 'RB' } },
      false, result.pickups, result.incomplete);
    return { result, warnings, rows };
  })()`, context);
  const { result: scored, warnings, rows } = JSON.parse(JSON.stringify(result));
  assert.deepEqual(warnings, []);
  assert.equal(scored.incomplete, false);
  assert.deepEqual(scored.pickups.map(p => [p.owner, p.week, p.points, p.final]), [
    ['a', 1, 30, true],
    ['a', 3, 70, true],
    ['b', 4, 61, false],
  ]);
  assert.deepEqual(rows[0], ['All-time roster points', '2025 / Week 3', 'Alice', 'Player', 'RB', 70, 'Free agent', 'Final']);
});

test('missing transaction ordering is reported as incomplete rather than guessed', () => {
  const context = createContext();
  const result = vm.runInContext(`(() => {
    const league = { league_id: 'old', season: '2025', status: 'complete' };
    const warnings = [];
    const result = buildRosterPickupScores_([{
      lg: league, week: 1, tx: { transaction_id: 'bad', type: 'waiver', adds: { p: 1 } },
    }], [league], { rosterOwner: { '2025': { 1: 'a' } } }, new Map(),
    { season: '2026', season_type: 'regular', week: 1 }, warnings);
    return { result, warnings };
  })()`, context);
  const output = JSON.parse(JSON.stringify(result));
  assert.equal(output.result.incomplete, true);
  assert.equal(output.result.pickups.length, 0);
  assert.match(output.warnings[0], /Invalid date or week/);
});
