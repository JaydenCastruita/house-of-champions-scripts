function buildManagerDashboardRows_(seasons, metadata, ctx, summaryRows, pickups, players, tradedPicks, incomplete, projection) {
  const newest = seasons[seasons.length - 1];
  const season = String(Number(newest.season) +
    (newest.status === 'pre_draft' || newest.status === 'drafting' ? 0 : 1));
  const currentRosters = metadata[(seasons.length - 1) * 3 + 1];
  const owners = new Set(ctx.activeOwners);
  Object.keys(ctx.labels).forEach(owner => {
    if (seasons.some(lg => Object.values(ctx.rosterOwner[lg.season] || {}).includes(owner))) owners.add(owner);
  });
  const stats = new Map(summaryRows.map(row => [row[0], row]));
  const records = new Map();
  seasons.forEach((league, i) => {
    (metadata[i * 3 + 1] || []).forEach(roster => {
      const owner = (ctx.rosterOwner[league.season] || {})[roster.roster_id];
      if (!owner) return;
      const record = records.get(owner) || { all: [0, 0, 0], valid: true, current: null };
      const settings = roster.settings || {};
      const values = ['wins', 'losses', 'ties'].map(key => settings[key]);
      if (values.some(value => value == null || !Number.isInteger(Number(value)) || Number(value) < 0)) {
        record.valid = false;
        if (i === seasons.length - 1) record.current = 'Unavailable';
      } else {
        const numbers = values.map(Number);
        numbers.forEach((value, j) => { record.all[j] += value; });
        if (i === seasons.length - 1) record.current = numbers.join('-');
      }
      records.set(owner, record);
    });
  });

  const pickOwners = new Map(), validRosters = new Set(currentRosters.map(roster => String(roster.roster_id)));
  let picksValid = Array.isArray(tradedPicks);
  if (picksValid) tradedPicks.forEach(pick => {
    if (String(pick.season) !== season) return;
    const round = Number(pick.round), original = String(pick.roster_id), holder = String(pick.owner_id);
    if (Number.isInteger(round) && round > DRAFT_CONFIG.ROUNDS) return;
    if (!Number.isInteger(round) || round < 1 ||
        !validRosters.has(original) || !validRosters.has(holder)) {
      picksValid = false;
      return;
    }
    const key = round + '|' + original;
    if (pickOwners.has(key)) picksValid = false;
    pickOwners.set(key, holder);
  });
  const owned = new Map();
  const projectionAvailable = projection && projection.season === season && projection.rosterRanks;
  let projectionIncomplete = !projectionAvailable;
  if (picksValid) currentRosters.forEach(roster => {
    for (let round = 1; round <= DRAFT_CONFIG.ROUNDS; round++) {
      const original = String(roster.roster_id);
      const holder = pickOwners.get(round + '|' + original) || original;
      const owner = (ctx.rosterOwner[newest.season] || {})[holder];
      const originalOwner = (ctx.rosterOwner[newest.season] || {})[original];
      if (!owner || !originalOwner) { picksValid = false; continue; }
      if (!owned.has(owner)) owned.set(owner, []);
      const slot = projectionAvailable ? projection.rosterRanks.get(original) : null;
      const validSlot = Number.isInteger(slot) && slot >= 1 && slot <= currentRosters.length;
      if (!validSlot) projectionIncomplete = true;
      const pick = validSlot ? round + '.' + String(slot).padStart(2, '0') + ' projected' : 'Rd ' + round + ' (projection unavailable)';
      owned.get(owner).push({ round: round, slot: validSlot ? slot : Infinity,
        text: season + ' ' + pick + ' - original: ' + (ctx.labels[originalOwner] || originalOwner) });
    }
  });
  if (!picksValid) incomplete.warnings.push('Manager Dashboard: current draft pick ownership is unavailable or invalid.');
  else if (projectionIncomplete) incomplete.warnings.push('Manager Dashboard: projected draft slots are unavailable or incomplete for ' + season + '.');

  return Array.from(owners).sort((a, b) => (ctx.labels[a] || a).localeCompare(ctx.labels[b] || b)).map(owner => {
    const name = ctx.labels[owner] || owner;
    const record = records.get(owner);
    const summary = stats.get(name);
    const managerPickups = pickups.filter(pickup => pickup.owner === owner);
    const pickupPoints = Math.round(managerPickups.reduce((sum, pickup) => sum + pickup.points, 0) * 100) / 100;
    const bestPoints = managerPickups.length ? managerPickups.reduce((best, pickup) => Math.max(best, pickup.points), -Infinity) : null;
    const best = bestPoints === null ? 'No pickups' : managerPickups.filter(pickup => pickup.points === bestPoints)
      .map(pickup => {
        const player = players[pickup.pid];
        return (player && !player.unknown ? player.name : 'Unknown (ID ' + pickup.pid + ')') +
          ' (' + pickup.season + ' Wk ' + pickup.week + '): ' + pickup.points.toFixed(2);
      }).join('\n');
    const status = [];
    if (incomplete.transactions || incomplete.scoring || incomplete.pickups || incomplete.drafts) {
      status.push('Trade or pickup data incomplete; see Info.');
    }
    if (!picksValid) status.push('Draft pick ownership unavailable; see Info.');
    else if (projectionIncomplete) status.push('Some projected draft slots unavailable; see Info.');
    return [name, record && record.current !== null ? record.current : 'Not in current season',
      record && record.valid ? record.all.join('-') : 'Unavailable',
      summary ? summary[1] : 0, summary ? summary[2] + ' received / ' + summary[3] + ' sent' : '0 received / 0 sent',
      summary ? summary[6] : 0, managerPickups.length, pickupPoints, best,
      picksValid ? (owned.get(owner) || []).sort((a, b) => a.round - b.round || a.slot - b.slot)
        .map(pick => pick.text).join('\n') || 'No picks' : 'Unavailable',
      status.length ? status.join('\n') : 'Current; pickup totals may be provisional.'];
  });
}

function writeManagerDashboard_(ss, rows) {
  if (!rows.length) throw new Error('Cannot create Manager Dashboard without any managers.');
  const old = ss.getSheetByName('Manager Dashboard');
  const selected = old ? old.getRange('B2').getValue() : '';
  const data = writeTable_(ss, '_Manager Dashboard Data',
    ['Manager', 'Current record', 'All-time record', 'Trades', 'Assets', 'Net points',
      'Pickups', 'Pickup roster points', 'Best pickup', 'Upcoming picks', 'Status'], rows, { textCols: [1, 2, 3] });
  data.hideSheet();

  const names = rows.map(row => row[0]);
  const metric = (name, column) => [name,
    '=IF($B$2="","Select a manager",INDEX(\'_Manager Dashboard Data\'!$A$2:$K$' + (rows.length + 1) +
      ',MATCH($B$2,\'_Manager Dashboard Data\'!$A$2:$A$' + (rows.length + 1) + ',0),' + column + '))'];
  const dashboardRows = [
    ['Manager', names.includes(selected) ? selected : names[0]],
    ['RECORD', ''],
    metric('Current season (W-L-T)', 2),
    metric('All-time (W-L-T)', 3),
    ['TRADES', ''],
    metric('Trades', 4),
    metric('Assets traded', 5),
    metric('Trade net points', 6),
    ['WAIVERS & FREE AGENTS', ''],
    metric('Pickups', 7),
    metric('Pickup roster points', 8),
    metric('Best pickup by roster points', 9),
    ['ROOKIE DRAFT', ''],
    metric('Upcoming picks owned', 10),
    metric('Data status', 11),
  ];
  const sheet = writeTable_(ss, 'Manager Dashboard', ['MANAGER DASHBOARD', 'Choose a manager below'],
    dashboardRows, { widths: [255, 430], boldCols: [1], wrapCols: [2], valign: 'middle', tabColor: '#0f766e' });
  const validation = SpreadsheetApp.newDataValidation().requireValueInList(names, true).setAllowInvalid(false).build();
  sheet.getRange(1, 1, 1, 2).setBackground('#0f172a').setFontSize(12).setHorizontalAlignment('left');
  sheet.getRange(2, 1, dashboardRows.length, 2).setBackground('#f8fafc').setFontColor('#334155');
  sheet.getRange(2, 2, dashboardRows.length, 1).setHorizontalAlignment('left');
  sheet.getRange(2, 1, 1, 2).setBackground('#e0f2f1').setFontWeight('bold');
  sheet.getRange('B2').setDataValidation(validation).setBackground('#ccfbf1')
    .setFontColor('#115e59').setFontWeight('bold');
  [3, 6, 10, 14].forEach(row => {
    sheet.getRange(row, 1, 1, 2).setBackground('#0f766e').setFontColor('#ffffff').setFontWeight('bold');
    sheet.setRowHeight(row, 28);
  });
  [4, 5, 7, 8, 9, 11, 12].forEach(row => sheet.setRowHeight(row, 34));
  sheet.setRowHeight(2, 40);
  const maxBestLines = rows.reduce((max, row) => Math.max(max, String(row[8]).split('\n').length), 1);
  sheet.setRowHeight(13, Math.min(200, Math.max(34, maxBestLines * 20 + 14)));
  const maxPickLines = rows.reduce((max, row) => Math.max(max, String(row[9]).split('\n').length), 1);
  sheet.setRowHeight(15, Math.min(400, Math.max(80, maxPickLines * 20 + 14)));
  sheet.setRowHeight(16, 70);
  sheet.getRange('B15').setNote('Projected slots may change. Select the cell to see a list that is longer than the row.');
}
