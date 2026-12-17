/*****************************************************************
 * Sleeper Dynasty Trade Tracker  (Google Apps Script)
 *
 * What it does
 *   - Walks your league's full history (every season, via previous_league_id)
 *   - Logs every completed trade, one row per asset (player, pick, FAAB)
 *   - Credits fantasy points (under YOUR league's scoring) to each asset
 *     from the first week after the trade onward, across seasons
 *   - Builds a Team Summary and a Head-to-Head matrix
 *   - Refreshes on a schedule; finished weeks are cached so reruns are fast
 *
 * Files share the Apps Script global scope:
 *   - TradeReportBuilder.js: trade assets and report calculations
 *   - TradeData.js: league, scoring, draft, and player data
 *   - SleeperApi.js: Sleeper API requests
 *   - SheetHelpers.js: spreadsheet reading, writing, and formatting
 *   - WaiverLeaders.js: weekly, season, and all-time pickup leaders
 *   - DraftProjection.js: projected draft order
 *   - ManagerDashboard.js: individual manager summaries
 *****************************************************************/

const CONFIG = {
  // The league ID of your NEWEST season (the number in your Sleeper league URL).
  // Older seasons are found automatically.
  LEAGUE_ID: typeof SLEEPER_LEAGUE_ID === 'undefined' ? '' : SLEEPER_LEAGUE_ID,

  MAX_WEEK: 18,          // weeks scanned per season
  BATCH_SIZE: 20,        // parallel requests per batch
  BATCH_PAUSE_MS: 400,   // pause between batches (Sleeper asks for < 1000 req/min)
  UPDATE_INTERVAL_MINUTES: 30,
};

const WEEK_MS = 7 * 24 * 3600 * 1000;
const VERSION = 'v4 - player names via draft history (2026-12-09)';
const DONE = '__done__';

/* ------------------------------------------------------------------ *
 *  Menu + triggers
 * ------------------------------------------------------------------ */

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Trade Tracker')
    .addItem('Update now', 'updateTradeHistory')
    .addItem('Refresh player names', 'refreshPlayerNames')
    .addItem('Build projected rookie draft order', 'buildProjectedPicks')
    .addItem('Set up mobile updates', 'setupMobileUpdates')
    .addItem('Turn on 30-minute auto-update', 'installAutoUpdateTrigger')
    .addItem('Turn off auto-update', 'removeTriggers')
    .addToUi();
}

// Forces a fresh attempt at the Sleeper player list (normally limited to about once a day), then updates.
function refreshPlayerNames() {
  PropertiesService.getScriptProperties().deleteProperty('PLAYERS_FETCHED_AT');
  updateTradeHistory();
}

function installAutoUpdateTrigger() {
  removeTriggers();
  ScriptApp.newTrigger('updateTradeHistory')
    .timeBased()
    .everyMinutes(CONFIG.UPDATE_INTERVAL_MINUTES)
    .create();
}

function removeTriggers() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'updateTradeHistory')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function setupMobileUpdates() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName('Mobile Updates');
  if (sheet) {
    const values = sheet.getRange(1, 1, 3, 3).getValues();
    const validations = sheet.getRange(2, 2, 2, 1).getDataValidations();
    if (values[0].join('|') !== 'Update|Run|Status' ||
        values[1][0] !== 'Trade tracker and waiver leaders' ||
        values[2][0] !== 'Projected rookie draft order' ||
        validations.some(row => !row[0] || row[0].getCriteriaType() !== SpreadsheetApp.DataValidationCriteria.CHECKBOX)) {
      throw new Error('The existing Mobile Updates sheet does not match the expected controls. Rename it before setup.');
    }
  } else {
    sheet = writeTable_(ss, 'Mobile Updates', ['Update', 'Run', 'Status'], [
      ['Trade tracker and waiver leaders', false, 'Setup required'],
      ['Projected rookie draft order', false, 'Setup required'],
    ], {
      widths: [260, 70, 350], centerCols: [2], boldCols: [1], wrapCols: [1, 3],
      valign: 'middle', tabColor: '#0f766e',
    });
    sheet.getRange(2, 2, 2, 1).insertCheckboxes();
  }
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'handleMobileUpdate')) {
    ScriptApp.newTrigger('handleMobileUpdate').forSpreadsheet(ss).onEdit().create();
  }
  sheet.getRange(2, 3, 2, 1).setValues([['Ready'], ['Ready']]);
  ss.toast('Mobile updates are ready. Check a box in the Mobile Updates tab to run it.', 'Trade Tracker', 8);
}

function handleMobileUpdate(e) {
  const range = e.range;
  const sheet = range.getSheet();
  const row = range.getRow();
  if (sheet.getName() !== 'Mobile Updates' || range.getColumn() !== 2 ||
      range.getNumRows() !== 1 || range.getNumColumns() !== 1 ||
      (row !== 2 && row !== 3) || e.value !== 'TRUE') return;

  range.setValue(false);
  const status = sheet.getRange(row, 3);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    status.setValue('Another mobile update is running. Please try again.');
    return;
  }
  try {
    const now = () => Utilities.formatDate(new Date(), e.source.getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm:ss');
    status.setValue('Running since ' + now());
    SpreadsheetApp.flush();
    if (row === 2) updateTradeHistory();
    else buildProjectedPicks();
    status.setValue('Completed at ' + now());
  } catch (error) {
    status.setValue('Failed: ' + (error && error.message ? error.message : String(error)));
    throw error;
  } finally {
    try {
      SpreadsheetApp.flush();
    } finally {
      lock.releaseLock();
    }
  }
}

/* ------------------------------------------------------------------ *
 *  Main entry point
 * ------------------------------------------------------------------ */

// Wrapper: if anything fails, the error is written into the Info tab (red banner) so a failed run
// can never be mistaken for a successful one that left old data on the sheet.
function updateTradeHistory() {
  try {
    runUpdate_();
  } catch (e) {
    reportError_(e);
    throw e;
  }
}

function reportError_(e) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sh = ss.getSheetByName('Info') || ss.insertSheet('Info');
    const msg = new Date().toISOString() + '  ' + (e && e.message ? e.message : e) + '   (script ' + VERSION + ')';
    sh.getRange(1, 1, 1, 2).setValues([['LAST RUN FAILED', msg]])
      .setBackground('#b91c1c').setFontColor('#ffffff').setFontWeight('bold').setWrap(true);
    ss.toast(msg, 'Trade Tracker: update failed', 30);
  } catch (e2) { /* nothing more we can do */ }
}

function runUpdate_() {
  if (!CONFIG.LEAGUE_ID || /PASTE/.test(CONFIG.LEAGUE_ID)) {
    throw new Error('Set SLEEPER_LEAGUE_ID in SleeperLeagueConfig.js before running the script.');
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  removeReportLogos_(ss);
  const warnings = [];

  const state = apiGet_('/state/nfl');
  if (!state) throw new Error('Could not reach Sleeper (state endpoint). Try again in a few minutes.');

  // 1. Season chain (newest -> oldest), then flip to oldest -> newest
  const seasons = loadLeagueChain_(CONFIG.LEAGUE_ID).reverse();

  // 2. Users, rosters, drafts for every season
  const metaPaths = [];
  seasons.forEach(lg => ['users', 'rosters', 'drafts'].forEach(k => metaPaths.push('/league/' + lg.league_id + '/' + k)));
  const metadata = apiGetMany_(metaPaths);
  const ctx = buildContext_(seasons, metadata);

  // 3. Trades and waiver/free-agent pickups
  const transactions = loadTransactions_(seasons, warnings);
  const tradeList = transactions.trades;

  // 4. Weekly scoring (finished weeks come from the _Scores cache sheet)
  const scoringWarnings = warnings.length;
  const scoring = loadScoring_(ss, seasons, ctx, state, warnings);
  const scoringIncomplete = warnings.length > scoringWarnings;
  const matchupRecords = loadMatchupRecords_(seasons, ctx, state, warnings);
  const waiverScores = loadWaiverScores_(transactions.pickups, state, warnings);
  const rosterPickupScores = buildRosterPickupScores_(transactions.all, seasons, ctx, scoring, state, warnings);

  // 5. Draft results, so traded picks can be traced to the player drafted
  const draftWarnings = warnings.length;
  const draftData = loadDraftResults_(tradeList, ctx, warnings);
  const draftIncomplete = warnings.length > draftWarnings;

  // 6. Turn trades into assets
  const reportBuilder = new TradeReportBuilder(tradeList, draftData, ctx);
  const label = k => reportBuilder.label(k);
  let projectedPickSlots = null;
  try {
    projectedPickSlots = getProjectedPickSlots_();
  } catch (error) {
    warnings.push('Could not load projected rookie pick slots: ' +
      (error && error.message ? error.message : String(error)));
  }
  const assets = reportBuilder.collectAssets(projectedPickSlots);

  // 7. Player names (cached; the big Sleeper player file is only fetched when needed)
  const needed = {};
  assets.forEach(a => { if (a.pid) needed[a.pid] = true; });
  waiverScores.pickups.forEach(p => needed[p.pid] = true);
  rosterPickupScores.pickups.forEach(p => needed[p.pid] = true);
  const players = getPlayerMap_(ss, Object.keys(needed), draftData.names, warnings);

  // 8. Rows + roll-ups
  const { logRows, summaryRows, historyRows, matrixRows, sorted, topTradeRows, topTradesExcluded, topTradesAmbiguous, topTradeChainsIncomplete } =
    reportBuilder.buildReports(assets, scoring, players, transactions.incomplete || scoringIncomplete || draftIncomplete,
      transactions.all);
  if (topTradesExcluded) warnings.push(topTradesExcluded + ' trade(s) omitted from Top Trades due to missing assets or manager attribution.');
  if (topTradesAmbiguous) warnings.push(topTradesAmbiguous + ' trade(s) omitted from Top Trades because a later trade bundled an unrelated asset.');
  if (topTradeChainsIncomplete) warnings.push('Top Trades has incomplete transaction history or ambiguous trade ordering.');
  const waiverRows = buildWaiverLeaderRows_(waiverScores.pickups, seasons[seasons.length - 1].season,
    ctx, players, transactions.incomplete || waiverScores.incomplete, rosterPickupScores.pickups,
    transactions.incomplete || scoringIncomplete || rosterPickupScores.incomplete);
  const newest = seasons[seasons.length - 1];
  const tradedPicks = apiGet_('/league/' + newest.league_id + '/traded_picks');
  const dashboardRows = buildManagerDashboardRows_(seasons, metadata, ctx, summaryRows,
    rosterPickupScores.pickups, players, tradedPicks, {
      transactions: transactions.incomplete, scoring: scoringIncomplete, drafts: draftIncomplete,
      pickups: rosterPickupScores.incomplete, warnings: warnings,
    }, projectedPickSlots);

  // 9. Write sheets
  writeManagerDashboard_(ss, dashboardRows);
  const teamSummary = writeTable_(ss, 'Team Summary',
    ['Team', 'Trades', 'Assets Received', 'Assets Sent', 'Pts Received', 'Pts Given Away', 'Net Pts',
      'On-Roster Received', 'On-Roster Given Away', 'On-Roster Net'],
    summaryRows, {
      widths: [190, 70, 95, 95, 105, 105, 95, 115, 125, 105],
      centerCols: [2, 3, 4], pointCols: [5, 6, 7, 8, 9, 10], boldCols: [1],
      altHeader: { from: 8, to: 10 }, posNeg: [7, 10], freezeCols: 1, tabColor: '#16a34a',
    });
  styleTeamSummaryLegend_(teamSummary);

  const tradeLog = writeTable_(ss, 'Trade Log',
    ['Trade #', 'Date', 'Points Counted From', 'Manager 1', 'Manager 1 Received',
      'Manager 2', 'Manager 2 Received', 'Other Managers', 'Sleeper Transaction ID'],
    logRows, {
      widths: [65, 90, 110, 150, 360, 150, 360, 360, 170],
      textCols: [9], centerCols: [1, 2, 3], wrapCols: [4, 5, 6, 7, 8], dateCol: 2,
      boldCols: [4, 6], valign: 'top', zebra: true, filter: true, tabColor: '#2563eb',
    });
  if (logRows.length) {
    styleTradeLogAssets_(tradeLog, logRows);
    tradeLog.autoResizeRows(2, logRows.length);
  }

  const historySheet = writeTable_(ss, 'Trade History',
    ['Manager', 'Assets Received', 'Assets Given Away'],
    historyRows, {
      widths: [160, 420, 420], boldCols: [1], wrapCols: [2, 3],
      valign: 'top', freezeCols: 1, filter: true, tabColor: '#0d9488',
    });
  if (historyRows.length) {
    styleTradeLogAssets_(historySheet, historyRows, [2, 3]);
    historySheet.autoResizeRows(2, historyRows.length);
  }

  const topTradesSheet = writeTable_(ss, 'Top Trades',
    ['Rank', 'Trade #', 'Date', 'Largest Net', 'Outcome', 'Manager 1', 'Manager 1 Received',
      'Manager 2', 'Manager 2 Received', 'Other Managers', 'Status', 'Sleeper Transaction ID'],
    topTradeRows, {
      widths: [60, 65, 90, 100, 220, 150, 360, 150, 360, 360, 190, 170],
      textCols: [12], centerCols: [1, 2, 3, 4], pointCols: [4], dateCol: 3,
      boldCols: [1, 4, 6, 8], wrapCols: [5, 6, 7, 8, 9, 10, 11],
      valign: 'top', freezeCols: 1, filter: true, tabColor: '#dc2626',
    });
  if (topTradeRows.length) {
    styleTradeLogAssets_(topTradesSheet, topTradeRows, [7, 9, 10]);
    topTradesSheet.autoResizeRows(2, topTradeRows.length);
  }

  const waiverSheet = writeTable_(ss, 'Waiver Leaders',
    ['Category', 'Season / Week', 'Manager', 'Player', 'Pos', 'Points', 'Pickup Type', 'Status'],
    waiverRows, {
      widths: [165, 135, 200, 230, 75, 85, 120, 225],
      centerCols: [2, 5, 6, 7, 8], pointCols: [6], boldCols: [1, 3, 4],
      wrapCols: [2, 3, 4, 5, 6, 7, 8], valign: 'top', freezeCols: 1, filter: true,
      tabColor: '#ea580c',
    });
  if (waiverRows.length) styleWaiverLeaders_(waiverSheet, waiverRows);

  const n = sorted.length;
  const h = writeTable_(ss, 'Head-to-Head',
    ['Row team vs column team (net pts)'].concat(sorted.map(label)), matrixRows, {
      widths: [190].concat(sorted.map(() => 100)),
      centerCols: sorted.map((x, i) => i + 2), pointCols: sorted.map((x, i) => i + 2), boldCols: [1],
      matrix: n, freezeCols: 1, tabColor: '#9333ea',
    });
  for (let i = 0; i < n; i++) h.getRange(i + 2, i + 2).setBackground('#e5e7eb');   // grey out the diagonal
  const recordOwners = new Set(ctx.activeOwners);
  Object.keys(ctx.rosterOwner).forEach(season => {
    Object.values(ctx.rosterOwner[season]).forEach(owner => recordOwners.add(owner));
  });
  const recordSorted = Array.from(recordOwners).sort((a, b) => label(a).localeCompare(label(b)));
  writeMatchupRecords_(h, n + 3, recordSorted, label, matchupRecords);
  writeBlowoutsSheet_(ss, newest.season, recordSorted, label, matchupRecords);

  const info = writeTable_(ss, 'Info', ['Item', 'Value'], [
    ['Last updated (Central)', Utilities.formatDate(new Date(), 'America/Chicago', 'yyyy-MM-dd HH:mm z')],
    ['Last updated (Eastern)', Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd HH:mm z')],
    ['Script version', VERSION],
    ['Seasons covered', seasons.map(s => s.season).join(', ')],
    ['Trades logged', tradeList.length],
    ['Assets logged', assets.length],
    ['Sleeper state', state.season + ' / ' + state.season_type + ' / week ' + state.week],
    ['Warnings', warnings.length ? warnings.join(' | ') : 'None'],
    ['', ''],
    ['Mobile Updates', 'A spreadsheet editor can check a box on the Mobile Updates tab to run an update from a phone. An authorized account must first select Set up mobile updates from the desktop Trade Tracker menu. Set this up using only one account: updates run with that account\'s permissions. The status column reports progress or errors.'],
    ['Automatic updates', 'Use Turn on 30-minute auto-update in the Trade Tracker menu to replace your existing tracker schedule. This refreshes trade and waiver reports, not the Projected Picks sheet. Set it up using one account. Actual timing and execution are subject to Google Apps Script scheduling and quotas.'],
    ['Force a full rebuild', 'Delete the hidden _Scores sheet (View > Hidden sheets) and run Update now.'],
  ], { widths: [200, 760], boldCols: [1], wrapCols: [2], leftCols: [1, 2], valign: 'middle', tabColor: '#6b7280' });
  styleInfoSheet_(info);

  reorderSheets_(ss, ['Manager Dashboard', 'Team Summary', 'Trade Log', 'Trade History', 'Top Trades', 'Waiver Leaders', 'Head-to-Head', 'Blowouts', 'Info']);
  try { ss.toast(tradeList.length + ' trades, ' + warnings.length + ' warning(s). See Info tab.', 'Trade Tracker updated', 8); } catch (e) { /* UI not available */ }
  Logger.log('Done: ' + tradeList.length + ' trades, ' + assets.length + ' assets, ' + warnings.length + ' warnings.');
}

