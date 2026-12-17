const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function createContext() {
  const context = vm.createContext({ Logger: { log() {} } });
  for (const file of ['Code.js', 'TradeData.js', 'TradeReportBuilder.js', 'DraftProjection.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  return context;
}

test('trade reports use current usernames across seasons, including missing and duplicate names', () => {
  const context = createContext();
  const requests = [];
  context.apiGetMany_ = paths => {
    requests.push([...paths]);
    return paths.map(path => ({
      '/user/1': { username: 'current_one' },
      '/user/2': { username: 'same_name' },
      '/user/3': { username: 'same_name' },
      '/user/4': null,
    })[path]);
  };
  const result = vm.runInContext(`(() => {
    const seasons = [{ season: '2024' }, { season: '2025' }];
    const metadata = [
      [{ user_id: '1', username: 'old_one', display_name: 'Old', metadata: { team_name: 'Old Team' } }],
      [{ roster_id: 1, owner_id: '1' }], [],
      [
        { user_id: '1', display_name: 'One', metadata: { team_name: 'Team One' } },
        { user_id: '2', display_name: 'Two' },
        { user_id: '3', display_name: 'Three' },
        { user_id: '4', display_name: 'Four' },
      ],
      [
        { roster_id: 1, owner_id: '1' }, { roster_id: 2, owner_id: '2' },
        { roster_id: 3, owner_id: '3' }, { roster_id: 4, owner_id: '4' },
        { roster_id: 5, owner_id: null },
      ], [],
    ];
    const ctx = buildContext_(seasons, metadata);
    const builder = new TradeReportBuilder([], { bySeason: {} }, ctx);
    return { labels: ctx.labels, owners: ctx.rosterOwner, summary: builder.buildReports([], new Map(), {}).summaryRows };
  })()`, context);
  const output = JSON.parse(JSON.stringify(result));
  assert.deepEqual(requests, [['/user/1', '/user/2', '/user/3', '/user/4']]);
  assert.deepEqual(output.labels, {
    1: 'current_one', 2: 'same_name (ID 2)', 3: 'same_name (ID 3)',
    4: 'Unknown username (ID 4)', 'roster-5': 'Roster 5',
  });
  assert.equal(output.owners['2024']['1'], '1');
  assert.equal(output.owners['2025']['1'], '1');
  assert.deepEqual(output.summary.map(row => row[0]), [
    'current_one', 'same_name (ID 2)', 'same_name (ID 3)', 'Unknown username (ID 4)', 'Roster 5',
  ]);
});

test('draft standings and traded picks use the same looked-up usernames', () => {
  const context = createContext();
  let profileLookups = 0;
  context.loadLeagueChain_ = () => [{ league_id: 'league', season: '2025' }];
  context.apiGetMany_ = paths => {
    if (paths[0] === '/user/1') {
      profileLookups++;
      return [{ username: 'alpha_user' }, { username: 'beta_user' }];
    }
    return paths.map(path => {
      if (path.endsWith('/users')) return [
        { user_id: '1', display_name: 'Alpha', metadata: { team_name: 'Team A' } },
        { user_id: '2', display_name: 'Beta', metadata: { team_name: 'Team B' } },
      ];
      if (path.endsWith('/rosters')) return [
        { roster_id: 1, owner_id: '1', settings: { fpts: 100, ppts: 150 } },
        { roster_id: 2, owner_id: '2', settings: { fpts: 120, ppts: 170 } },
      ];
      if (path.endsWith('/transactions/1')) return [{
        type: 'trade', status: 'complete',
        draft_picks: [{ season: '2027', round: 1, roster_id: 1, owner_id: 2 }],
      }];
      return [];
    });
  };
  const result = vm.runInContext(`(() => {
    const projection = new DraftProjection({});
    return {
      standings: [...projection.getStandingsRanks_()],
      trades: [...projection.getTradedFuturePicks_()],
    };
  })()`, context);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    standings: [['alpha_user', 1], ['beta_user', 2]],
    trades: [['2027|1|alpha_user', 'beta_user']],
  });
  assert.equal(profileLookups, 1);
});
