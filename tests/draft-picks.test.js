const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function createContext() {
  const context = vm.createContext({ Logger: { log() {} } });
  for (const file of ['Code.js', 'TradeData.js', 'TradeReportBuilder.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  return context;
}

test('startup picks resolve through draft order and appear with the selected player and points', () => {
  const context = createContext();
  context.apiGetMany_ = paths => paths.map(path => path === '/draft/startup/picks' ? [
    { round: 2, draft_slot: 1, player_id: 'p1', metadata: { first_name: 'Drafted', last_name: 'Player', position: 'QB' } },
    { round: 2, draft_slot: 2, player_id: 'p2', metadata: { first_name: 'Other', last_name: 'Player', position: 'RB' } },
  ] : undefined);
  const result = vm.runInContext(`(() => {
    const ctx = {
      drafts: { '2026': [{ draft_id: 'startup', status: 'complete', draft_order: { a: 1, b: 2 } }] },
      rosterOwner: { '2026': { 1: 'a', 2: 'b' } },
      labels: { a: 'Alice', b: 'Bob' }, activeOwners: ['a', 'b'],
    };
    const trade = { lg: { season: '2026' }, tx: {
      transaction_id: '1', created: Date.UTC(2026, 3, 1), roster_ids: [1, 2],
      draft_picks: [{ season: '2026', round: 2, roster_id: 1, previous_owner_id: 1, owner_id: 2 }],
    } };
    const warnings = [];
    const draft = loadDraftResults_([trade], ctx, warnings);
    const builder = new TradeReportBuilder([trade], draft, ctx);
    const assets = builder.collectAssets();
    const scores = new Map([['p1', [[202601, 'b', 15], [202602, 'a', 5]]]]);
    return { warnings, assets, reports: builder.buildReports(assets, scores, draft.names) };
  })()`, context);
  const output = JSON.parse(JSON.stringify(result));
  assert.deepEqual(output.warnings, []);
  assert.equal(output.assets[0].pid, 'p1');
  assert.equal(output.assets[0].note, 'Pick used');
  assert.match(output.reports.logRows[0][6], /Pick: 2026 Rd 2 → Drafted Player \(QB\)/);
  assert.match(output.reports.logRows[0][6], /20\.00 pts since trade \/ 15\.00 with receiver/);
  assert.match(output.reports.logRows[0][6], /Received: 20\.00 since \/ 15\.00 with receiver/);
  const history = output.reports.historyRows.find(row => row[0] === 'Bob');
  assert.match(history[1], /Pick: 2026 Rd 2 → Drafted Player \(QB\)/);
  assert.match(history[1], /20\.00 pts since trade \/ 15\.00 with receiver/);
  assert.match(history[1], /Pick used/);
});

test('explicit draft slots are preserved and ambiguous or conflicting owner mappings are not guessed', () => {
  const context = createContext();
  const result = vm.runInContext(`(() => {
    const slots = draftSlotToRoster_({
      slot_to_roster_id: { 1: 9 },
      draft_order: { a: 1, b: 2, c: 3, d: 4 },
    }, { 1: 'a', 2: 'b', 3: 'c', 4: 'c', 9: 'd' });
    const noMapping = draftSlotToRoster_({ draft_order: { a: 1 } }, {});
    return {
      slots, noMapping,
      resolved: resolvePick_({ '2026': { slotToRoster: slots, picks: [
        { round: 1, draft_slot: 1, player_id: 'p1' },
        { round: 1, draft_slot: 2, player_id: 'p2' },
        { round: 1, draft_slot: 3, player_id: 'p3' },
      ] } }, { season: '2026', round: 1, roster_id: 2 }),
      missing: resolvePick_({ '2026': { slotToRoster: slots, picks: [
        { round: 1, draft_slot: 3, player_id: 'p3' },
      ] } }, { season: '2026', round: 1, roster_id: 3 }),
    };
  })()`, context);
  const output = JSON.parse(JSON.stringify(result));
  assert.deepEqual(output.slots, { 1: 9, 2: '2' });
  assert.deepEqual(output.noMapping, {});
  assert.equal(output.resolved, 'p2');
  assert.equal(output.missing, null);
});
