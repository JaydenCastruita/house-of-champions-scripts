function loadTransactions_(seasons, warnings) {
  const paths = [], metadata = [];
  seasons.forEach(lg => {
    for (let w = 1; w <= CONFIG.MAX_WEEK; w++) {
      paths.push('/league/' + lg.league_id + '/transactions/' + w);
      metadata.push({ lg: lg, week: w });
    }
  });
  const transactions = {};
  let incomplete = false;
  apiGetMany_(paths).forEach((arr, i) => {
    if (arr === undefined) { warnings.push('Could not load ' + paths[i]); incomplete = true; return; }
    (arr || []).forEach(tx => {
      if (tx.status === 'complete') {
        transactions[tx.transaction_id] = { tx: tx, lg: metadata[i].lg, week: metadata[i].week };
      }
    });
  });
  const all = Object.keys(transactions).map(k => transactions[k]).sort((a, b) => when_(a.tx) - when_(b.tx));
  return {
    all: all,
    trades: all.filter(item => item.tx.type === 'trade'),
    pickups: all.filter(item => item.tx.type === 'waiver' || item.tx.type === 'free_agent'),
    incomplete: incomplete,
  };
}

function loadLeagueChain_(startId) {
  const chain = [], seen = {};
  let id = startId;
  while (id && id !== '0' && !seen[id]) {
    seen[id] = true;
    const lg = apiGet_('/league/' + id);
    if (!lg) throw new Error('Could not load league ' + id + '. Check the league ID and try again.');
    chain.push(lg);
    id = lg.previous_league_id;
  }
  return chain;
}

function loadSleeperUserLabels_(users) {
  const usersById = {};
  users.forEach(u => {
    usersById[u.user_id] = u;
  });
  const ids = Object.keys(usersById);
  const profiles = apiGetMany_(ids.map(id => '/user/' + encodeURIComponent(id)));
  const labels = {};
  ids.forEach((id, i) => {
    const username = (profiles[i] && profiles[i].username) || usersById[id].username;
    labels[id] = username || 'Unknown username (ID ' + id + ')';
    if (!username) Logger.log('Could not load Sleeper username for user ' + id);
  });
  return labels;
}

function disambiguateLabels_(labels) {
  const counts = {};
  Object.keys(labels).forEach(k => counts[labels[k]] = (counts[labels[k]] || 0) + 1);
  Object.keys(labels).forEach(k => {
    if (counts[labels[k]] > 1) labels[k] += ' (ID ' + k + ')';
  });
}

// Identifies teams by owner (user_id) so a manager is tracked across seasons.
function buildContext_(seasons, meta) {
  const rosterOwner = {}, drafts = {}, allUsers = [];
  seasons.forEach((lg, i) => {
    const users = meta[i * 3], rosters = meta[i * 3 + 1];
    if (!users || !rosters) throw new Error('Sleeper did not return users/rosters for season ' + lg.season + '. Try again.');
    users.forEach(u => allUsers.push(u));
  });
  const labels = loadSleeperUserLabels_(allUsers);
  seasons.forEach((lg, i) => {
    const rosters = meta[i * 3 + 1];
    drafts[lg.season] = meta[i * 3 + 2] || [];
    rosterOwner[lg.season] = {};
    rosters.forEach(r => {
      const key = r.owner_id ? String(r.owner_id) : 'roster-' + r.roster_id;
      rosterOwner[lg.season][r.roster_id] = key;
      if (!labels[key]) labels[key] = 'Roster ' + r.roster_id;
    });
  });
  disambiguateLabels_(labels);

  const newest = rosterOwner[seasons[seasons.length - 1].season] || {};
  return { rosterOwner: rosterOwner, labels: labels, drafts: drafts,
    activeOwners: Object.keys(newest).map(r => newest[r]) };
}

function weekWindow_(lg, state) {
  const ls = Number(lg.season), cs = Number(state.season), M = CONFIG.MAX_WEEK;
  if (lg.status === 'complete' || ls < cs) return { playable: M, final: M };
  if (ls > cs) return { playable: 0, final: 0 };
  if (state.season_type === 'pre') return { playable: 0, final: 0 };
  if (state.season_type === 'regular') {
    return { playable: Math.min(M, Number(state.week)), final: Math.max(0, Number(state.week) - 2) };
  }
  return { playable: M, final: M };
}

function loadMatchupRecords_(seasons, ctx, state, warnings) {
  const paths = [], metadata = [], records = new Map(), biggestByPair = new Map(), seasonGames = [];
  const latestSeason = String(seasons[seasons.length - 1].season);
  let incomplete = false;
  seasons.forEach(lg => {
    const window = weekWindow_(lg, state);
    let lastWeek = window.final;
    const scored = lg.settings && lg.settings.last_scored_leg;
    if (Number(lg.season) === Number(state.season) && state.season_type === 'regular') {
      const previousWeek = Math.max(0, window.playable - 1);
      if (lg.status === 'post_season') lastWeek = previousWeek;
      else if (scored != null && Number.isInteger(Number(scored)) && Number(scored) >= 0) {
        lastWeek = Math.min(previousWeek, Number(scored), CONFIG.MAX_WEEK);
      }
    }
    for (let week = 1; week <= lastWeek; week++) {
      paths.push('/league/' + lg.league_id + '/matchups/' + week);
      metadata.push({ season: String(lg.season), week: week });
    }
  });
  const add = (owner, opponent, result) => {
    if (!records.has(owner)) records.set(owner, new Map());
    const opponents = records.get(owner);
    if (!opponents.has(opponent)) opponents.set(opponent, [0, 0, 0]);
    opponents.get(opponent)[result]++;
  };
  const responses = apiGetMany_(paths);
  paths.forEach((path, i) => {
    const entries = responses[i], meta = metadata[i];
    if (!Array.isArray(entries)) {
      incomplete = true;
      warnings.push('Could not load matchup records from ' + path + '.');
      return;
    }
    const groups = new Map();
    entries.forEach(entry => {
      if (!entry || typeof entry !== 'object') {
        incomplete = true;
        warnings.push('Invalid matchup record in ' + meta.season + ' week ' + meta.week + '.');
        return;
      }
      if (entry.matchup_id == null) return;
      const key = String(entry.matchup_id);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    });
    groups.forEach(group => {
      const owners = group.map(entry => (ctx.rosterOwner[meta.season] || {})[entry.roster_id]);
      const points = group.map(entry => {
        const score = entry.custom_points == null ? entry.points : entry.custom_points;
        return score == null || score === '' ? NaN : Number(score);
      });
      if (group.length !== 2 || owners.some(owner => !owner || String(owner).startsWith('roster-')) ||
          owners[0] === owners[1] || points.some(score => !Number.isFinite(score))) {
        incomplete = true;
        warnings.push('Invalid matchup record in ' + meta.season + ' week ' + meta.week + '.');
        return;
      }
      const result = points[0] > points[1] ? 0 : points[0] < points[1] ? 1 : 2;
      add(owners[0], owners[1], result);
      add(owners[1], owners[0], result === 2 ? 2 : 1 - result);
      if (result !== 2) {
        const winner = result === 0 ? 0 : 1, loser = 1 - winner;
        const margin = Number((points[winner] - points[loser]).toFixed(8));
        const key = JSON.stringify([owners[winner], owners[loser]]);
        const game = { winner: owners[winner], loser: owners[loser], margin: margin,
          winnerPoints: points[winner], loserPoints: points[loser], season: meta.season, week: meta.week };
        if (meta.season === latestSeason) seasonGames.push(game);
        const best = biggestByPair.get(key);
        if (!best || margin > best[0].margin) biggestByPair.set(key, [game]);
        else if (margin === best[0].margin) best.push(game);
      }
    });
  });
  const blowouts = Array.from(biggestByPair.values()).reduce((all, games) => all.concat(games), []);
  const byMargin = (a, b) => b.margin - a.margin || Number(b.season) - Number(a.season) ||
    b.week - a.week || a.winner.localeCompare(b.winner) || a.loser.localeCompare(b.loser);
  blowouts.sort(byMargin);
  seasonGames.sort(byMargin);
  return { records: records, blowouts: blowouts, seasonGames: seasonGames, incomplete: incomplete };
}

// Returns Map: playerId -> [[seasonWeekIndex, ownerKey, points], ...]
function loadScoring_(ss, seasons, ctx, state, warnings) {
  const sheet = getSheet_(ss, '_Scores', ['season', 'week', 'roster_id', 'player_id', 'points'], true, [4]);
  const scoring = new Map(), done = {};
  const ownerOf = (season, rid) => ((ctx.rosterOwner[season] || {})[rid]) || 'roster-' + rid;

  readRows_(sheet, 5).forEach(r => {
    const season = String(r[0]), week = Number(r[1]);
    if (String(r[3]) === DONE) { done[season + '|' + week] = true; return; }
    addScore_(scoring, String(r[3]), Number(season) * 100 + week, ownerOf(season, r[2]), Number(r[4]));
  });

  const paths = [], metaList = [];
  seasons.forEach(lg => {
    const win = weekWindow_(lg, state);
    for (let w = 1; w <= win.playable; w++) {
      const final = w <= win.final;
      if (final && done[lg.season + '|' + w]) continue;
      paths.push('/league/' + lg.league_id + '/matchups/' + w);
      metaList.push({ lg: lg, w: w, final: final });
    }
  });

  const newRows = [];
  apiGetMany_(paths).forEach((arr, i) => {
    const m = metaList[i], season = Number(m.lg.season);
    if (arr === undefined) { warnings.push('Could not load ' + paths[i]); return; }
    (arr || []).forEach(entry => {
      const owner = ownerOf(m.lg.season, entry.roster_id), pp = entry.players_points || {};
      Object.keys(pp).forEach(pid => {
        const pts = Number(pp[pid]);
        if (!pts) return;
        addScore_(scoring, pid, season * 100 + m.w, owner, pts);
        if (m.final) newRows.push([season, m.w, entry.roster_id, pid, pts]);
      });
    });
    if (m.final) newRows.push([season, m.w, 0, DONE, 0]);
  });
  appendRows_(sheet, newRows, 5);
  return scoring;
}

function addScore_(scoring, pid, idx, owner, pts) {
  if (!scoring.has(pid)) scoring.set(pid, []);
  scoring.get(pid).push([idx, owner, pts]);
}

function sumPoints_(scoring, pid, fromIdx, owner) {
  const arr = scoring.get(pid);
  if (!arr) return 0;
  let s = 0;
  arr.forEach(e => { if (e[0] >= fromIdx && (owner == null || e[1] === owner)) s += e[2]; });
  return s;
}

function draftSlotToRoster_(draft, rosterOwner) {
  const slots = Object.assign({}, draft.slot_to_roster_id || {});
  const rosterByOwner = {};
  Object.keys(rosterOwner || {}).forEach(rosterId => {
    const owner = rosterOwner[rosterId];
    if (owner in rosterByOwner) rosterByOwner[owner] = null;
    else rosterByOwner[owner] = rosterId;
  });
  Object.keys(draft.draft_order || {}).forEach(owner => {
    const slot = draft.draft_order[owner];
    const rosterId = rosterByOwner[owner];
    if (slot == null || rosterId == null || slots[slot] != null) return;
    if (Object.keys(slots).some(key => String(slots[key]) === String(rosterId))) return;
    slots[slot] = rosterId;
  });
  return slots;
}

// Loads every completed draft. Used two ways: (1) tracing traded picks to the player drafted,
// (2) harvesting player names, since each draft pick carries the player's name.
function loadDraftResults_(tradeList, ctx, warnings) {
  const pickSeasons = {};
  tradeList.forEach(t => (t.tx.draft_picks || []).forEach(p => pickSeasons[String(p.season)] = 1));
  const paths = [], info = [];
  Object.keys(ctx.drafts).forEach(season => {
    (ctx.drafts[season] || []).filter(d => d.status === 'complete').forEach((d, n) => {
      paths.push('/draft/' + d.draft_id + '/picks');
      info.push({ season: season, draft: d, first: n === 0 });
    });
  });
  const bySeason = {}, names = {};
  apiGetMany_(paths).forEach((picks, i) => {
    if (!picks) { warnings.push('Could not load ' + paths[i]); return; }
    const m = info[i];
    if (m.first && pickSeasons[m.season]) {
      bySeason[m.season] = {
        slotToRoster: draftSlotToRoster_(m.draft, ctx.rosterOwner[m.season]),
        picks: picks,
      };
    }
    picks.forEach(pk => {
      const md = pk.metadata || {};
      const nm = ((md.first_name || '') + ' ' + (md.last_name || '')).trim();
      if (pk.player_id && nm) names[String(pk.player_id)] = { name: nm, pos: md.position || '' };
    });
  });
  return { bySeason: bySeason, names: names };
}

// Match a traded pick (season, round, ORIGINAL owner's roster) to the player drafted with it.
function resolvePick_(draftData, p) {
  const d = draftData[String(p.season)];
  if (!d) return null;
  const hit = d.picks.filter(pk =>
    Number(pk.round) === Number(p.round) &&
    String(d.slotToRoster[pk.draft_slot]) === String(p.roster_id))[0];
  return hit && hit.player_id ? String(hit.player_id) : null;
}

function getPlayerMap_(ss, neededPids, draftNames, warnings) {
  const sheet = getSheet_(ss, '_Players', ['player_id', 'name', 'pos'], true, [1]);
  const map = {};
  readRows_(sheet, 3).forEach(r => map[String(r[0])] = { name: String(r[1]), pos: String(r[2]) });
  const isMissing = p => !map[p] || map[p].pos === '?';
  let dirty = false;

  // 1) Names from this league's own draft results (cheap, no big download)
  neededPids.filter(isMissing).forEach(pid => {
    if (draftNames && draftNames[pid]) { map[pid] = draftNames[pid]; dirty = true; }
  });

  // 2) Sleeper's full player list, only for names still missing (Sleeper asks for ~1 fetch/day)
  const missing = neededPids.filter(isMissing);
  const props = PropertiesService.getScriptProperties();
  const last = Number(props.getProperty('PLAYERS_FETCHED_AT') || 0);
  if (missing.length && Date.now() - last > 24 * 3600 * 1000) {
    const text = apiFetch_('/players/nfl', true);
    let found = text ? extractJsonObjects_(text, missing) : null;
    if (text && !Object.keys(found).length) {          // extractor found nothing: fall back to a full parse
      try { found = JSON.parse(text); } catch (e) { found = null; lastApiError_ = 'player list was not valid JSON'; }
    }
    if (found) {
      missing.forEach(pid => {
        const p = found[pid];
        map[pid] = p
          ? { name: p.full_name || ((p.first_name || '') + ' ' + (p.last_name || '')).trim() || pid, pos: p.position || '' }
          : { name: pid, pos: '?' };
      });
      dirty = true;
      props.setProperty('PLAYERS_FETCHED_AT', String(Date.now()));
    } else {
      warnings.push('Could not load the Sleeper player list (' + (lastApiError_ || 'no response') + ').');
    }
  }

  if (dirty) {
    const rows = Object.keys(map).map(k => [k, map[k].name, map[k].pos]);
    sheet.getRange(2, 1, Math.max(sheet.getMaxRows() - 1, 1), 3).clearContent();
    appendRows_(sheet, rows, 3);
  }

  const out = {};
  Object.keys(map).forEach(k => {
    out[k] = map[k].pos === '?' ? { name: k, pos: '', unknown: true } : map[k];
  });
  const unresolved = neededPids.filter(pid => !out[pid] || out[pid].unknown);
  if (unresolved.length) {
    warnings.push(unresolved.length + ' player name(s) not found, e.g. IDs ' + unresolved.slice(0, 5).join(', ') +
      '. Use Trade Tracker > Refresh player names to retry.');
  }
  return out;
}

// Pulls individual player objects out of Sleeper's huge /players/nfl JSON without parsing all of it.
function extractJsonObjects_(text, keys) {
  const out = {};
  keys.forEach(k => {
    const needle = '"' + k + '":';
    let i = text.indexOf(needle);
    while (i !== -1 && !(i > 0 && (text.charAt(i - 1) === '{' || text.charAt(i - 1) === ','))) {
      i = text.indexOf(needle, i + 1);                   // skip matches that are not top-level keys
    }
    if (i === -1) return;
    let j = i + needle.length;
    while (text.charAt(j) === ' ' || text.charAt(j) === '\n') j++;
    if (text.charAt(j) !== '{') return;
    let depth = 0, inStr = false;
    for (let q = j; q < text.length; q++) {
      const c = text.charAt(q);
      if (inStr) { if (c === '\\') q++; else if (c === '"') inStr = false; }
      else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try { out[k] = JSON.parse(text.substring(j, q + 1)); } catch (e) { /* skip */ }
        break;
      }
    }
  });
  return out;
}

function when_(tx) { return Number(tx.status_updated || tx.created); }

// First kickoff of an NFL season: the Thursday after Labor Day (approx. 4pm ET).
function kickoff1_(year) {
  const day = new Date(Date.UTC(year, 8, 1)).getUTCDay();
  const labor = 1 + ((8 - day) % 7);                       // first Monday of September
  return Date.UTC(year, 8, labor + 3, 20, 0, 0);
}

// The first NFL week whose Thursday kickoff is still ahead of this timestamp.
// Offseason trades (before kickoff) count from Week 1 of the upcoming season.
function effectiveWeek_(ts) {
  const y = new Date(ts).getUTCFullYear();
  const k1 = kickoff1_(y);
  if (ts < k1) return { season: y, week: 1 };
  const w = Math.floor((ts - k1) / WEEK_MS) + 2;
  return w > CONFIG.MAX_WEEK ? { season: y + 1, week: 1 } : { season: y, week: w };
}

