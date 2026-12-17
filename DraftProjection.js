/*****************************************************************
 * Projected rookie draft order (fixed placements, no lottery)
 *
 * - Picks 1-5: non-playoff teams, lowest max points for first
 * - Picks 6-12: playoff teams, reverse finish order (champion picks 12th)
 * - Output goes to the 'Projected Picks' sheet
 *****************************************************************/

const DRAFT_CONFIG = {
  OUTPUT_SHEET: 'Projected Picks',
  NUM_PLAYOFF_TEAMS: 7,
  LOTTERY_SPOTS: 5,                   // Non-playoff teams holding picks 1-5 (ordered by lowest max PF)
  ROUNDS: 4,                          // TODO: rookie draft rounds
};

/**
 * Builds the rookie draft projection: pick order from standings and playoff
 * brackets, traded-pick owners, and the Projected Picks sheet.
 * Entry point for the Trade Tracker menu.
 */
function buildProjectedPicks() {
  new DraftProjection(SpreadsheetApp.getActiveSpreadsheet()).build();
}

function getProjectedPickSlots_() {
  const projection = new DraftProjection(SpreadsheetApp.getActiveSpreadsheet());
  const ranks = projection.getStandingsRanks_();
  return {
    season: projection.projectedSeason,
    ranks: ranks,
    rosterRanks: projection.rosterRanks,
  };
}

/**
 * Projects the rookie draft order and writes it to the Projected Picks sheet.
 */
class DraftProjection {
  /**
   * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss the bound spreadsheet
   */
  constructor(ss) {
    this.ss = ss;
    this.userLabels = null;
  }

  getUserLabels_(users) {
    if (!this.userLabels) {
      this.userLabels = loadSleeperUserLabels_(users);
      disambiguateLabels_(this.userLabels);
    }
    return this.userLabels;
  }

  /** Runs the full projection and writes the sheet. */
  build() {
    const teamRanks = this.getStandingsRanks_();   // label -> pick number (1 = first pick)
    const tradedPicks = this.getTradedFuturePicks_();   // 'season|round|originalTeam' -> holder
    this.writeProjectedPicks_(teamRanks, tradedPicks);
  }

  /**
   * Reads traded draft picks from the newest league's transactions. Returns a map
   * keyed by 'season|round|originalTeamLabel' -> current holder label, only for
   * picks whose holder differs from the original team.
   * @return {Map<string, string>}
   */
  getTradedFuturePicks_() {
    const newest = loadLeagueChain_(CONFIG.LEAGUE_ID)[0];
    if (!newest) throw new Error('Could not load the newest league from Sleeper.');
    const base = '/league/' + newest.league_id;
    const meta = apiGetMany_([base + '/users', base + '/rosters']);
    const users = meta[0] || [], rosters = meta[1] || [];

    const userLabel = this.getUserLabels_(users);
    const labelByRoster = {};
    rosters.forEach(r => {
      labelByRoster[r.roster_id] = (r.owner_id && userLabel[r.owner_id]) || ('Roster ' + r.roster_id);
    });

    const txPaths = [];
    for (let w = 1; w <= CONFIG.MAX_WEEK; w++) txPaths.push(base + '/transactions/' + w);
    const traded = new Map();
    apiGetMany_(txPaths).forEach(arr => {
      (arr || []).forEach(tx => {
        if (tx.type !== 'trade' || tx.status !== 'complete') return;
        (tx.draft_picks || []).forEach(p => {
          const holder = labelByRoster[p.owner_id];
          const original = labelByRoster[p.roster_id];
          if (!holder || !original || holder === original) return;
          traded.set(p.season + '|' + p.round + '|' + original, holder);
        });
      });
    });
    return traded;
  }

  /**
   * Reads current standings from the newest season's rosters and the playoff
   * brackets. Returns a pick-order rank (1 = first pick) per team label.
   *  - Picks 1..LOTTERY_SPOTS: non-playoff teams, lowest max points for first
   *  - Next: remaining non-playoff teams by record, worst first
   *  - Last: playoff teams, worst finish first
   * @return {Map<string, number>} team label -> pick number
   */
  getStandingsRanks_() {
    const newest = loadLeagueChain_(CONFIG.LEAGUE_ID)[0];
    if (!newest) throw new Error('Could not load the newest league from Sleeper.');
    const leagueSeason = Number(newest.season);
    if (!Number.isInteger(leagueSeason) || leagueSeason < 2000) throw new Error('Sleeper returned an invalid league season.');
    this.projectedSeason = String(leagueSeason + 1);
    const base = '/league/' + newest.league_id;
    const meta = apiGetMany_([base + '/users', base + '/rosters', base + '/winners_bracket', base + '/losers_bracket']);
    const users = meta[0] || [], rosters = meta[1] || [];
    const winners = meta[2] || [], losers = meta[3] || [];
    if (!rosters.length) throw new Error('Sleeper returned no rosters for the current league.');

    const userLabel = this.getUserLabels_(users);

    const placement = this.getPlayoffPlacements_(winners, losers);   // roster_id -> finish (1 = champ)

    const teams = rosters.map(r => {
      const s = r.settings || {};
      return {
        label: (r.owner_id && userLabel[r.owner_id]) || ('Roster ' + r.roster_id),
        rosterId: r.roster_id,
        wins: Number(s.wins || 0),
        mpf: this.getMaxPointsFor_(s, r.roster_id),
        finish: placement.has(r.roster_id) ? placement.get(r.roster_id) : null,
      };
    });

    const playoff = teams.filter(t => t.finish !== null);
    const nonPlayoff = teams.filter(t => t.finish === null);

    const byMpf = nonPlayoff.slice().sort((a, b) => a.mpf - b.mpf);
    const lottery = byMpf.slice(0, DRAFT_CONFIG.LOTTERY_SPOTS);
    const restNonPlayoff = byMpf.slice(DRAFT_CONFIG.LOTTERY_SPOTS).sort((a, b) => a.wins - b.wins || a.mpf - b.mpf);
    const playoffWorstFirst = playoff.slice().sort((a, b) => b.finish - a.finish);

    const ordered = [...lottery, ...restNonPlayoff, ...playoffWorstFirst];
    const map = new Map();
    this.rosterRanks = new Map();
    ordered.forEach((t, i) => this.rosterRanks.set(String(t.rosterId), i + 1));
    ordered.forEach((t, i) => map.set(t.label, i + 1));
    return map;
  }

  getMaxPointsFor_(settings, rosterId) {
    if (settings.ppts == null || !Number.isFinite(Number(settings.ppts))) {
      throw new Error('Sleeper did not provide max points for for roster ' + rosterId + '.');
    }
    const decimal = settings.ppts_decimal == null ? 0 : Number(settings.ppts_decimal);
    if (!Number.isFinite(decimal)) {
      throw new Error('Sleeper provided an invalid max points for value for roster ' + rosterId + '.');
    }
    return Number(settings.ppts) + decimal / 100;
  }

  /**
   * Derives playoff finishes from the championship, 3rd/4th, and 5th/6th games.
   * Uses only w/l results, so it does not depend on the unverified 'p' field.
   * Finish 1 = champion.
   * @param {Object[]} winners winners_bracket matches
   * @param {Object[]} losers losers_bracket matches
   * @return {Map<number, number>} roster_id -> finish
   */
  getPlayoffPlacements_(winners, losers) {
    const finish = new Map();
    const maxRound = (arr) => arr.reduce((m, x) => Math.max(m, x.r || 0), 0);

    // Winners bracket: final match decides 1st/2nd; semis losers take 3rd/4th, etc.
    const wRound = maxRound(winners);
    const wFinal = winners.find(m => m.r === wRound);
    if (wFinal && wFinal.w != null) {
      finish.set(wFinal.w, 1);
      if (wFinal.l != null) finish.set(wFinal.l, 2);
    }
    winners.forEach(m => {
      if (m.r < wRound && m.l != null && !finish.has(m.l)) {
        finish.set(m.l, null);   // eliminated earlier; placed below
      }
    });

    // The championship final decides 1st/2nd; the losers bracket final decides 3rd/4th.
    const lRound = maxRound(losers);
    const lFinalMatch = losers.find(m => m.r === lRound);
    if (lFinalMatch && lFinalMatch.w != null) {
      finish.set(lFinalMatch.w, 3);
      if (lFinalMatch.l != null) finish.set(lFinalMatch.l, 4);
    }

    // The round immediately before the 3rd/4th-place final contains the 5th/6th-place game.
    const fifthSixthMatch = losers.find(m => m.r === lRound - 1);
    if (fifthSixthMatch && fifthSixthMatch.w != null) {
      finish.set(fifthSixthMatch.w, 5);
      if (fifthSixthMatch.l != null) finish.set(fifthSixthMatch.l, 6);
    }

    let next = 7;
    losers.slice().sort((a, b) => b.r - a.r || a.m - b.m).forEach(m => {
      if (m === lFinalMatch || m === fifthSixthMatch) return;
      if (m.l != null && !finish.has(m.l)) finish.set(m.l, next++);
    });

    // Drop unresolved placeholder entries so only confirmed finishes remain.
    [...finish.entries()].forEach(([id, f]) => { if (f === null) finish.delete(id); });
    return finish;
  }

  /**
   * Writes the Projected Picks sheet. Each round lists picks in the same team
   * order, with the Note column showing the owner when a pick was traded.
   * @param {Map<string, number>} teamRanks team label -> pick number
   * @param {Map<string, string>} tradedPicks 'season|round|originalTeam' -> holder
   */
  writeProjectedPicks_(teamRanks, tradedPicks) {
    const order = [...teamRanks.entries()].sort((a, b) => a[1] - b[1]).map(e => e[0]);
    const season = this.projectedSeason;

    const rows = [['Round', 'Pick In Round', 'Overall (projected)', 'Team', 'Note']];
    for (let round = 1; round <= DRAFT_CONFIG.ROUNDS; round++) {
      order.forEach((team, i) => {
        const overall = (round - 1) * order.length + i + 1;
        const key = season + '|' + round + '|' + team;
        const holder = tradedPicks.get(key) || team;
        const note = holder !== team ? 'Owner: ' + holder : '';
        rows.push([round, i + 1, overall, team, note]);
      });
    }

    let out = this.ss.getSheetByName(DRAFT_CONFIG.OUTPUT_SHEET);
    if (!out) out = this.ss.insertSheet(DRAFT_CONFIG.OUTPUT_SHEET);
    out.clear();
    out.clearConditionalFormatRules();
    const numCols = rows[0].length;
    const numRows = rows.length;
    out.getRange(1, 1, numRows, numCols)
      .setValues(rows)
      .setFontFamily('Roboto')
      .setFontSize(10)
      .setVerticalAlignment('middle');

    // Header
    out.getRange(1, 1, 1, numCols)
      .setFontWeight('bold')
      .setBackground('#1f2937')
      .setFontColor('#ffffff')
      .setHorizontalAlignment('center');
    out.setRowHeight(1, 30);
    out.setFrozenRows(1);

    // Column alignment: round, pick, overall centered; team bold and centered; note italic and muted
    out.getRange(2, 1, numRows - 1, 3).setHorizontalAlignment('center');
    out.getRange(2, 4, numRows - 1, 1).setFontWeight('bold').setHorizontalAlignment('center');
    out.getRange(2, 5, numRows - 1, 1).setFontStyle('italic').setFontColor('#6b7280');

    // Light banding per round, with a heavier border between rounds
    for (let r = 2; r <= numRows; r++) {
      const roundNum = rows[r - 1][0];
      out.getRange(r, 1, 1, numCols).setBackground(roundNum % 2 === 1 ? '#f3f4f6' : '#ffffff');
    }
    for (let round = 1; round <= DRAFT_CONFIG.ROUNDS; round++) {
      const start = 2 + (round - 1) * order.length;
      out.getRange(start, 1, 1, numCols).setBorder(true, null, null, null, null, null, '#9ca3af', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
    }

    // Full grid border and widths
    out.getRange(1, 1, numRows, numCols).setBorder(true, true, true, true, true, true, '#d1d5db', SpreadsheetApp.BorderStyle.SOLID);
    out.setColumnWidths(1, numCols, 150);
    out.setColumnWidth(4, 200);
    out.setColumnWidth(5, 220);
    try { this.ss.toast('Projected order written for ' + order.length + ' teams.', 'Projected Picks', 6); } catch (e) { /* no UI */ }
  }
}

