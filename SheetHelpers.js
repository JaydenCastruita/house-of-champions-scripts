// textCols: 1-based columns to force as plain text (player IDs like "4046" must stay strings)
function getSheet_(ss, name, header, hidden, textCols) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    (textCols || []).forEach(c => sh.getRange(1, c, sh.getMaxRows(), 1).setNumberFormat('@'));
    sh.getRange(1, 1, 1, header.length).setValues([header]);
    if (hidden) sh.hideSheet();
  }
  return sh;
}

function readRows_(sh, ncols) {
  const n = sh.getLastRow() - 1;
  return n > 0 ? sh.getRange(2, 1, n, ncols).getValues() : [];
}

function appendRows_(sh, rows, ncols) {
  if (!rows.length) return;
  const start = sh.getLastRow() + 1, needed = start + rows.length - 1;
  if (sh.getMaxRows() < needed) sh.insertRowsAfter(sh.getMaxRows(), needed - sh.getMaxRows());
  sh.getRange(start, 1, rows.length, ncols).setValues(rows);
}

// opts: widths[], textCols[], centerCols[], leftCols[], boldCols[], wrapCols[], pointCols[], dateCol,
//       altHeader{from,to}, posNeg[], zebra, matrix(n), filter, freezeCols, valign, tabColor
function writeTable_(ss, name, header, rows, opts) {
  opts = opts || {};
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  const oldFilter = sh.getFilter();
  if (oldFilter) oldFilter.remove();
  sh.clear();
  sh.clearConditionalFormatRules();

  const nCols = header.length, data = [header].concat(rows), nRows = data.length;
  if (sh.getMaxRows() < nRows) sh.insertRowsAfter(sh.getMaxRows(), nRows - sh.getMaxRows());
  if (sh.getMaxColumns() < nCols) sh.insertColumnsAfter(sh.getMaxColumns(), nCols - sh.getMaxColumns());

  // Text columns are formatted BEFORE writing so long IDs don't become 1.05E+18
  (opts.textCols || []).forEach(c => sh.getRange(1, c, nRows, 1).setNumberFormat('@'));
  const all = sh.getRange(1, 1, nRows, nCols);
  all.setValues(data);
  all.setFontFamily('Arial').setFontSize(10).setVerticalAlignment(opts.valign || 'middle');
  all.setBorder(true, true, true, true, true, true, '#e5e7eb', SpreadsheetApp.BorderStyle.SOLID);
  sh.setHiddenGridlines(true);

  // Header row
  sh.getRange(1, 1, 1, nCols).setFontWeight('bold').setFontColor('#ffffff').setBackground('#1f2937')
    .setWrap(true).setHorizontalAlignment('center').setVerticalAlignment('middle');
  if (opts.altHeader) sh.getRange(1, opts.altHeader.from, 1, opts.altHeader.to - opts.altHeader.from + 1).setBackground('#0f766e');
  sh.setRowHeight(1, 42);
  (opts.widths || []).forEach((w, i) => sh.setColumnWidth(i + 1, w));
  sh.setFrozenRows(1);
  sh.setFrozenColumns(opts.freezeCols || 0);

  // Body formatting
  if (rows.length) {
    const col = c => sh.getRange(2, c, rows.length, 1);
    (opts.centerCols || []).forEach(c => col(c).setHorizontalAlignment('center'));
    (opts.leftCols || []).forEach(c => col(c).setHorizontalAlignment('left'));
    (opts.boldCols || []).forEach(c => col(c).setFontWeight('bold'));
    (opts.wrapCols || []).forEach(c => col(c).setWrap(true));
    (opts.pointCols || []).forEach(c => col(c).setNumberFormat('#,##0.00'));
    if (opts.dateCol) col(opts.dateCol).setNumberFormat('yyyy-mm-dd');
  }

  // Conditional formatting
  const rule = () => SpreadsheetApp.newConditionalFormatRule();
  const rules = [];
  if (rows.length) {
    (opts.posNeg || []).forEach(c => {
      const r = sh.getRange(2, c, rows.length, 1);
      rules.push(rule().whenNumberGreaterThan(0).setFontColor('#15803d').setBold(true).setRanges([r]).build());
      rules.push(rule().whenNumberLessThan(0).setFontColor('#b91c1c').setBold(true).setRanges([r]).build());
    });
    if (opts.zebra) {   // shade alternate trades (column A holds the trade number)
      rules.push(rule().whenFormulaSatisfied('=ISEVEN($A2)').setBackground('#f3f4f6')
        .setRanges([sh.getRange(2, 1, rows.length, nCols)]).build());
    }
    if (opts.matrix) {
      const r = sh.getRange(2, 2, opts.matrix, opts.matrix);
      rules.push(rule().whenNumberGreaterThan(0).setBackground('#c6efce').setFontColor('#006100').setRanges([r]).build());
      rules.push(rule().whenNumberLessThan(0).setBackground('#ffc7ce').setFontColor('#9c0006').setRanges([r]).build());
    }
  }
  sh.setConditionalFormatRules(rules);

  if (opts.filter && rows.length) all.createFilter();
  if (opts.tabColor) sh.setTabColor(opts.tabColor);
  return sh;
}

function removeReportLogos_(ss) {
  ['Manager Dashboard', 'Team Summary', 'Trade Log', 'Trade History', 'Top Trades',
    'Waiver Leaders', 'Head-to-Head', 'Info', 'Projected Picks'].forEach(name => {
    const sheet = ss.getSheetByName(name);
    if (sheet) sheet.getImages().forEach(image => {
      if (image.getAltTextTitle() === 'House of Champions report logo') image.remove();
    });
  });
}

function writeMatchupRecords_(sheet, startRow, owners, label, matchupRecords) {
  const count = owners.length;
  const neededRows = startRow + count;
  const neededColumns = count + 1;
  if (sheet.getMaxRows() < neededRows) sheet.insertRowsAfter(sheet.getMaxRows(), neededRows - sheet.getMaxRows());
  if (sheet.getMaxColumns() < neededColumns) {
    const previous = sheet.getMaxColumns();
    sheet.insertColumnsAfter(previous, neededColumns - previous);
    for (let column = previous + 1; column <= neededColumns; column++) sheet.setColumnWidth(column, 100);
  }
  const title = 'Matchup W-L-T: row vs column' + (matchupRecords.incomplete ? ' (incomplete; see Info)' : '');
  const rows = [[title].concat(owners.map(label))].concat(owners.map(owner =>
    [label(owner)].concat(owners.map(opponent => {
      if (owner === opponent) return '';
      const opponents = matchupRecords.records.get(owner);
      return ((opponents && opponents.get(opponent)) || [0, 0, 0]).join('-');
    }))));
  const all = sheet.getRange(startRow, 1, count + 1, neededColumns);
  all.setNumberFormat('@').setValues(rows).setFontFamily('Arial').setFontSize(10)
    .setVerticalAlignment('middle').setHorizontalAlignment('center')
    .setBorder(true, true, true, true, true, true, '#e5e7eb', SpreadsheetApp.BorderStyle.SOLID);
  sheet.getRange(startRow, 1, 1, neededColumns).setFontWeight('bold').setFontColor('#ffffff')
    .setBackground('#1f2937').setWrap(true);
  sheet.getRange(startRow, 1).setNote('Completed regular-season and playoff weekly matchups across linked Sleeper seasons. Each week counts separately; equal scores count as ties, including playoff tiebreaks.');
  sheet.setRowHeight(startRow, 42);
  if (count) sheet.getRange(startRow + 1, 1, count, 1).setFontWeight('bold');
  for (let i = 0; i < count; i++) sheet.getRange(startRow + 1 + i, 2 + i).setBackground('#e5e7eb');
}

function writeBlowoutsSheet_(ss, season, owners, label, matchupRecords) {
  const status = matchupRecords.incomplete ? 'Incomplete; see Info' : '';
  const header = ['Rank', 'Winner', 'Loser', 'Margin', 'Winner pts', 'Loser pts', 'Season', 'Week'];
  const games = matchupRecords.seasonGames;
  const seasonRows = () => {
    if (!games.length) return [['', matchupRecords.incomplete ? 'No results available; see Info' :
      'No completed decisive matchups yet', '', '', '', '', '', '']];
    let rank = 0;
    return games.map((game, i) => {
      if (i === 0 || game.margin !== games[i - 1].margin) rank = i + 1;
      return [rank, label(game.winner), label(game.loser), game.margin, game.winnerPoints,
        game.loserPoints, game.season, game.week];
    });
  };
  const currentRows = seasonRows(), columns = Math.max(8, owners.length + 1);
  const pad = values => values.concat(Array(columns - values.length).fill(''));
  const best = new Map();
  matchupRecords.blowouts.forEach(game => {
    if (!best.has(game.winner)) best.set(game.winner, new Map());
    const opponents = best.get(game.winner);
    if (!opponents.has(game.loser)) opponents.set(game.loser, []);
    opponents.get(game.loser).push(game);
  });
  const matrix = owners.map(owner => pad([label(owner)].concat(owners.map(opponent => {
    if (owner === opponent) return '';
    const wins = best.get(owner) && best.get(owner).get(opponent);
    if (!wins) return 'No recorded win';
    return wins.map(game => game.margin + ' pts\n' + game.winnerPoints + ' - ' + game.loserPoints +
      '\n' + game.season + ' Wk ' + game.week).join('\n\n');
  }))));
  const sectionRow = currentRows.length + 4;
  const rows = [pad(header)].concat(currentRows.map(pad), [
    pad([]), pad(['MATCHUP BLOWOUTS', 'Row beats column', status]),
    pad(['Winner vs loser'].concat(owners.map(label))),
  ], matrix);
  const widths = [145, 190, 190, 145, 145, 145, 145, 145];
  while (widths.length < columns) widths.push(145);
  const sheet = writeTable_(ss, 'Blowouts', pad(['SEASON BLOWOUTS', String(season), status]),
    rows, { widths: widths, centerCols: [1, 4, 5, 6, 7, 8],
      boldCols: [1], valign: 'middle', tabColor: '#9333ea' });
  [2, sectionRow + 1].forEach(row => sheet.getRange(row, 1, 1, columns)
    .setFontWeight('bold').setFontColor('#ffffff').setBackground('#1f2937').setWrap(true));
  sheet.getRange(sectionRow, 1, 1, columns).setFontWeight('bold').setFontColor('#ffffff')
    .setBackground('#9333ea').setWrap(true);
  sheet.getRange(sectionRow - 1, 1, 1, columns).setBorder(false, false, false, false, false, false).setBackground('#ffffff');
  sheet.getRange(1, 1).setNote('All completed decisive matchups in the latest linked season, ranked by winning margin. Includes regular-season and playoff weeks.');
  sheet.getRange(sectionRow, 1).setNote('Each cell shows the row manager\'s largest win over the column manager across linked seasons. Equal largest margins are all shown; tied games are excluded.');
  sheet.getRange(3, 4, currentRows.length, 3).setNumberFormat('#,##0.00######');
  sheet.getRange(3, 2, currentRows.length, 1).setFontWeight('bold');
  if (owners.length) {
    sheet.getRange(sectionRow + 2, 2, owners.length, owners.length)
      .setWrap(true).setHorizontalAlignment('center');
    for (let i = 0; i < owners.length; i++) {
      sheet.getRange(sectionRow + 2 + i, 2 + i).setBackground('#e5e7eb');
    }
    sheet.autoResizeRows(sectionRow + 2, owners.length);
  }
  sheet.setRowHeight(sectionRow, 42);
}

function styleTeamSummaryLegend_(sheet) {
  const legend = [
    ['Team', 'Manager identified by Sleeper username.'],
    ['Trades', 'Unique trades involving at least one supported asset sent or received.'],
    ['Assets Received', 'Number of players, draft picks, and FAAB transfers received.'],
    ['Assets Sent', 'Number of players, draft picks, and FAAB transfers given away.'],
    ['Pts Received', 'Points scored by received players on any roster from the first eligible week after each trade. Unrostered weeks count as zero.'],
    ['Pts Given Away', 'Points scored by sent players on any roster from the first eligible week after each trade. Resolved picks use the drafted player; unresolved picks and FAAB count as zero.'],
    ['Net Pts', 'Points received minus points given away. Green is positive; red is negative.'],
    ['On-Roster Received', 'Points scored by received players while on your roster.'],
    ['On-Roster Given Away', 'Points scored by sent players while on the receiving manager\'s roster.'],
    ['On-Roster Net', 'On-Roster Received minus On-Roster Given Away; green is positive and red is negative.'],
  ];
  const neededRows = legend.length + 1;
  if (sheet.getMaxRows() < neededRows) sheet.insertRowsAfter(sheet.getMaxRows(), neededRows - sheet.getMaxRows());
  if (sheet.getMaxColumns() < 13) sheet.insertColumnsAfter(sheet.getMaxColumns(), 13 - sheet.getMaxColumns());
  sheet.setColumnWidth(11, 24);
  sheet.setColumnWidth(12, 210);
  sheet.setColumnWidth(13, 460);
  sheet.getRange(1, 12, 1, 2).setValues([['Team Summary Legend', 'Meaning']])
    .setFontFamily('Arial').setFontSize(10).setFontWeight('bold').setFontColor('#ffffff')
    .setBackground('#1f2937').setHorizontalAlignment('center').setVerticalAlignment('middle').setWrap(true);
  sheet.getRange(2, 12, legend.length, 2).setValues(legend)
    .setFontFamily('Arial').setFontSize(10).setBackground('#f8fafc')
    .setVerticalAlignment('middle').setWrap(true);
  sheet.getRange(2, 12, legend.length, 1).setFontWeight('bold');
  sheet.autoResizeRows(2, legend.length);
}

function styleTradeLogAssets_(sheet, rows, columns) {
  const styles = {
    Player: SpreadsheetApp.newTextStyle().setBold(true).setForegroundColor('#1d4ed8').build(),
    Pick: SpreadsheetApp.newTextStyle().setBold(true).setForegroundColor('#7e22ce').build(),
    FAAB: SpreadsheetApp.newTextStyle().setBold(true).setForegroundColor('#15803d').build(),
  };
  const totalStyle = SpreadsheetApp.newTextStyle().setBold(true).setForegroundColor('#0f766e').build();
  (columns || [5, 7, 8]).forEach(column => {
    const values = rows.map(row => {
      const text = row[column - 1];
      const rich = SpreadsheetApp.newRichTextValue().setText(text);
      const pattern = /(^|\n)\d+\. (Player|Pick|FAAB):[^\n]*/g;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        const start = match.index + match[1].length;
        rich.setTextStyle(start, match.index + match[0].length, styles[match[2]]);
      }
      const totals = /(^|\n)(?:Received|Given away): [^\n]*/g;
      while ((match = totals.exec(text)) !== null) {
        const start = match.index + match[1].length;
        rich.setTextStyle(start, match.index + match[0].length, totalStyle);
      }
      return [rich.build()];
    });
    sheet.getRange(2, column, rows.length, 1).setRichTextValues(values);
  });
}

function styleWaiverLeaders_(sheet, rows) {
  const range = sheet.getRange(2, 1, rows.length, 8);
  const rule = (formula, background) => SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied(formula).setBackground(background).setRanges([range]).build();
  sheet.setConditionalFormatRules(sheet.getConditionalFormatRules().concat([
    rule('=$A2="Newest season best"', '#ffedd5'),
    rule('=$A2="All-time best"', '#dcfce7'),
    rule('=$A2="All-time roster points"', '#dbeafe'),
    rule('=$A2="Incomplete data"', '#fee2e2'),
    rule('=AND(REGEXMATCH($A2,"^Week [0-9]+$"),ISEVEN(ROW()))', '#f3f4f6'),
  ]));
  rows.forEach((row, i) => {
    if (typeof row[5] === 'string' && row[5].includes('\n')) {
      sheet.getRange(i + 2, 2, 1, 7).setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
    }
  });
  sheet.autoResizeRows(2, rows.length);
  rows.forEach((row, i) => {
    if (row.every(value => value === '')) {
      sheet.getRange(i + 2, 1, 1, 8).setBorder(false, false, false, false, false, false)
        .setBackground('#ffffff');
      sheet.setRowHeight(i + 2, 12);
    } else if (typeof row[5] === 'string' && row[5].includes('\n')) {
      sheet.setRowHeight(i + 2, 20 * row[5].split('\n').length + 8);
    }
  });
}

/**
 * Styles the Info tab: section headers, zebra rows, label/value contrast,
 * and a blank separator row. Row 1 is the table header written by writeTable_.
 * @param {GoogleAppsScript.Spreadsheet.Sheet} info
 */
function styleInfoSheet_(info) {
  const lastRow = info.getLastRow();
  const body = lastRow - 1;
  if (body < 1) return;

  // Header band: accent bar under the table header
  info.getRange(1, 1, 1, 2).setBorder(false, false, true, false, false, false, '#2563eb', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);

  // Timestamp value, left aligned with a readable format
  info.getRange(2, 2).setNumberFormat('yyyy-mm-dd hh:mm').setHorizontalAlignment('left');
  info.getRange(3, 2).setNumberFormat('@').setHorizontalAlignment('left');

  // Body: labels bold and dark, values softer gray, comfortable row height
  info.getRange(2, 1, body, 2).setVerticalAlignment('middle').setBackground('#ffffff');
  info.getRange(2, 1, body, 1).setFontColor('#111827').setFontWeight('bold');
  info.getRange(2, 2, body, 1).setFontColor('#374151');
  info.setRowHeightsForced(2, body, 36);

  // Zebra striping on content rows (skip the blank separator at row 10)
  for (let r = 2; r <= lastRow; r++) {
    if (r === 10) continue;
    if (r % 2 === 0) info.getRange(r, 1, 1, 2).setBackground('#f8fafc');
  }

  // Accent the label column with a subtle left bar
  info.getRange(2, 1, body, 1).setBorder(false, true, false, false, false, false, '#2563eb', SpreadsheetApp.BorderStyle.SOLID_THICK);

  // Blank separator row: keep it white with no border
  info.getRange(10, 1, 1, 2).setBackground('#ffffff').setBorder(false, false, false, false, false, false);
  info.setRowHeight(10, 12);
}

function reorderSheets_(ss, names) {
  try {
    names.forEach((n, i) => {
      const s = ss.getSheetByName(n);
      if (s) { ss.setActiveSheet(s); ss.moveActiveSheet(i + 1); }
    });
  } catch (e) { /* cosmetic only */ }
}