const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function createContext() {
  const context = vm.createContext({ Logger: { log() {} } });
  for (const file of ['Code.js', 'DraftProjection.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  return context;
}

test('rookie order uses non-playoff max points for and reverses playoff placements', () => {
  const context = createContext();
  context.loadLeagueChain_ = () => [{ league_id: 'league', season: '2025' }];
  const rosters = [
    { roster_id: 1, owner_id: '1', settings: { fpts: 100, ppts: 500 } },
    { roster_id: 2, owner_id: '2', settings: { fpts: 500, ppts: 100.25, ppts_decimal: 50 } },
    { roster_id: 3, owner_id: '3', settings: { fpts: 200, ppts: 300 } },
    { roster_id: 4, owner_id: '4', settings: { fpts: 400, ppts: 200 } },
    { roster_id: 5, owner_id: '5', settings: { fpts: 300, ppts: 400 } },
    ...Array.from({ length: 7 }, (_, index) => ({
      roster_id: index + 6, owner_id: String(index + 6), settings: { fpts: 0, ppts: 0 },
    })),
  ];
  const winners = [
    { r: 3, m: 1, t1: 6, t2: 7, w: 6, l: 7 },
    { r: 2, m: 1, t1: 6, t2: 8, w: 6, l: 8 },
    { r: 2, m: 2, t1: 7, t2: 9, w: 7, l: 9 },
  ];
  const losers = [
    { r: 3, m: 1, t1: 8, t2: 9, w: 8, l: 9 },
    { r: 2, m: 1, t1: 10, t2: 11, w: 10, l: 11 },
    { r: 1, m: 1, t1: 11, t2: 12, w: 11, l: 12 },
  ];
  context.apiGetMany_ = () => [
    Array.from({ length: 12 }, (_, index) => ({ user_id: String(index + 1) })),
    rosters,
    winners,
    losers,
  ];
  const projection = vm.runInContext('new DraftProjection({})', context);
  projection.getUserLabels_ = users => Object.fromEntries(users.map(user => [user.user_id, 'manager' + user.user_id]));
  const ranks = JSON.parse(JSON.stringify([...projection.getStandingsRanks_()]));
  assert.equal(projection.projectedSeason, '2026');
  assert.equal(projection.rosterRanks.get('6'), 12);
  assert.deepEqual(ranks, [
    ['manager2', 1], ['manager4', 2], ['manager3', 3], ['manager5', 4], ['manager1', 5],
    ['manager12', 6], ['manager11', 7], ['manager10', 8], ['manager9', 9],
    ['manager8', 10], ['manager7', 11], ['manager6', 12],
  ]);
});

test('rookie order reports when Sleeper max points for is unavailable', () => {
  const context = createContext();
  const projection = vm.runInContext('new DraftProjection({})', context);
  assert.throws(() => projection.getMaxPointsFor_({ fpts: 100 }, 4), /did not provide max points for/);
});

