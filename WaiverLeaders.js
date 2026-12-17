function loadWaiverScores_(transactions, state, warnings) {
  const candidates = [], weeks = new Map(), seen = new Set();
  let incomplete = false;
  transactions.forEach(item => {
    const tx = item.tx;
    const week = tx.leg == null ? item.week : Number(tx.leg);
    if (!Number.isInteger(week) || week < 1 || week > CONFIG.MAX_WEEK) {
      warnings.push('Invalid transaction week for pickup ' + tx.transaction_id + '.');
      incomplete = true;
      return;
    }
    const window = weekWindow_(item.lg, state);
    if (week > window.playable) return;
    Object.keys(tx.adds || {}).forEach(pid => {
      const rosterId = tx.adds[pid];
      if (rosterId == null) {
        warnings.push('Missing roster for pickup ' + tx.transaction_id + ', player ' + pid + '.');
        incomplete = true;
        return;
      }
      const weekKey = item.lg.league_id + '|' + week;
      const pickupKey = weekKey + '|' + rosterId + '|' + pid;
      if (seen.has(pickupKey)) return;
      seen.add(pickupKey);
      if (!weeks.has(weekKey)) {
        weeks.set(weekKey, '/league/' + item.lg.league_id + '/matchups/' + week);
      }
      candidates.push({
        weekKey: weekKey, season: String(item.lg.season), week: week,
        rosterId: rosterId, pid: pid, type: tx.type, final: week <= window.final,
      });
    });
  });

  const paths = Array.from(weeks.values());
  const responses = apiGetMany_(paths);
  const matchups = new Map();
  Array.from(weeks.keys()).forEach((key, i) => {
    if (responses[i] === undefined || responses[i] === null) {
      warnings.push('Could not load waiver scoring from ' + paths[i] + '.');
      incomplete = true;
      return;
    }
    matchups.set(key, responses[i]);
  });

  const scored = [];
  candidates.forEach(candidate => {
    const entries = matchups.get(candidate.weekKey);
    if (!entries) return;
    const roster = entries.find(entry => String(entry.roster_id) === String(candidate.rosterId));
    if (!roster || !roster.players_points ||
        !Object.prototype.hasOwnProperty.call(roster.players_points, candidate.pid)) return;
    const points = roster.players_points[candidate.pid];
    if (typeof points !== 'number' || !Number.isFinite(points)) {
      warnings.push('Invalid waiver score for player ' + candidate.pid + ', ' + candidate.season + ' week ' + candidate.week + '.');
      incomplete = true;
      return;
    }
    candidate.points = Math.round(points * 100) / 100;
    scored.push(candidate);
  });
  return { pickups: scored, incomplete: incomplete };
}

function buildRosterPickupScores_(transactions, seasons, ctx, scoring, state, warnings) {
  const active = new Map(), lastClosed = new Map(), pickups = [];
  let incomplete = false;
  const latestFinal = seasons.reduce((latest, league) => {
    const final = weekWindow_(league, state).final;
    return final > 0 ? Math.max(latest, Number(league.season) * 100 + final) : latest;
  }, 0);
  const events = transactions.slice().sort((a, b) => {
    const first = when_(a.tx), second = when_(b.tx);
    return (Number.isFinite(first) ? first : Infinity) - (Number.isFinite(second) ? second : Infinity);
  });
  events.forEach(item => {
    const tx = item.tx;
    if (!Object.keys(tx.adds || {}).length && !Object.keys(tx.drops || {}).length) return;
    const week = tx.leg == null ? item.week : Number(tx.leg);
    if (!Number.isInteger(week) || week < 1 || week > CONFIG.MAX_WEEK || !Number.isFinite(when_(tx)) || when_(tx) <= 0) {
      warnings.push('Invalid date or week for roster transaction ' + tx.transaction_id + '.');
      incomplete = true;
      return;
    }
    if (week > weekWindow_(item.lg, state).playable) return;
    const season = String(item.lg.season), index = Number(season) * 100 + week;
    const ownerOf = rosterId => (ctx.rosterOwner[season] || {})[rosterId] || 'roster-' + rosterId;
    const keyOf = (pid, owner) => pid + '|' + owner;

    Object.keys(tx.drops || {}).forEach(pid => {
      const rosterId = tx.drops[pid];
      if (rosterId == null) {
        warnings.push('Missing roster for drop ' + tx.transaction_id + ', player ' + pid + '.');
        incomplete = true;
        return;
      }
      const key = keyOf(pid, ownerOf(rosterId));
      const pickup = active.get(key);
      if (pickup) {
        pickup.endIndex = index;
        active.delete(key);
        lastClosed.set(key, pickup);
      }
    });

    Object.keys(tx.adds || {}).forEach(pid => {
      const rosterId = tx.adds[pid];
      if (rosterId == null) {
        warnings.push('Missing roster for add ' + tx.transaction_id + ', player ' + pid + '.');
        incomplete = true;
        return;
      }
      const owner = ownerOf(rosterId), key = keyOf(pid, owner);
      const previous = lastClosed.get(key);
      if (previous && previous.endIndex === index) previous.excludeEndWeek = true;
      if (tx.type !== 'waiver' && tx.type !== 'free_agent') return;
      if (active.has(key)) {
        warnings.push('Repeated pickup without a recorded departure for player ' + pid + ', ' + season + ' week ' + week + '.');
        incomplete = true;
        return;
      }
      const pickup = { season: season, week: week, rosterId: rosterId, owner: owner, pid: pid,
        type: tx.type, startIndex: index, endIndex: null, excludeEndWeek: false };
      active.set(key, pickup);
      pickups.push(pickup);
    });
  });

  pickups.forEach(pickup => {
    const entries = scoring.get(pickup.pid) || [];
    const points = entries.reduce((sum, entry) => {
      if (entry[1] !== pickup.owner || entry[0] < pickup.startIndex) return sum;
      if (pickup.endIndex != null &&
          (entry[0] > pickup.endIndex || (entry[0] === pickup.endIndex && pickup.excludeEndWeek))) return sum;
      return sum + entry[2];
    }, 0);
    pickup.points = Math.round(points * 100) / 100;
    pickup.final = pickup.endIndex != null && pickup.endIndex <= latestFinal;
  });
  return { pickups: pickups, incomplete: incomplete };
}

function buildWaiverLeaderRows_(pickups, newestSeason, ctx, players, incomplete, rosterPickups, rosterIncomplete) {
  const winners = list => {
    if (!list.length) return [];
    const best = list.reduce((max, pickup) => Math.max(max, pickup.points), -Infinity);
    return list.filter(pickup => pickup.points === best);
  };
  const weeks = new Map();
  pickups.forEach(pickup => {
    const key = pickup.season + '|' + pickup.week;
    if (!weeks.has(key)) weeks.set(key, []);
    weeks.get(key).push(pickup);
  });
  const orderedWeeks = Array.from(weeks.values()).sort((a, b) =>
    Number(a[0].season) - Number(b[0].season) || a[0].week - b[0].week);
  const row = (category, tied, isIncomplete, weekly) => {
    const each = values => values.length === 1 ? values[0] : values.join('\n');
    const owners = tied.map(pickup => {
      const owner = (ctx.rosterOwner[pickup.season] || {})[pickup.rosterId] || 'roster-' + pickup.rosterId;
      return ctx.labels[owner] || owner;
    });
    const playerNames = tied.map(pickup => {
      const player = players[pickup.pid];
      return player && !player.unknown ? player.name : 'Unknown (ID ' + pickup.pid + ')';
    });
    const positions = tied.map(pickup => {
      const player = players[pickup.pid];
      return player && !player.unknown && player.pos ? player.pos : '-';
    });
    return [
      category, each(tied.map(p => weekly ? p.season : p.season + ' / Week ' + p.week)),
      each(owners), each(playerNames), each(positions),
      tied.length === 1 ? tied[0].points : each(tied.map(p => p.points.toFixed(2))),
      each(tied.map(p => p.type === 'waiver' ? 'Waiver' : 'Free agent')),
      each(tied.map(p => (p.final ? 'Final' : 'Provisional') + (isIncomplete ? ' - incomplete data' : ''))),
    ];
  };
  const rows = [];
  if (incomplete || rosterIncomplete) rows.push(['Incomplete data', '', '', 'See Info tab for missing Sleeper data', '', '', '', 'Incomplete']);
  const seasonBest = winners(pickups.filter(pickup => pickup.season === String(newestSeason)));
  const allTimeBest = winners(pickups);
  const rosterBest = winners(rosterPickups || []);
  if (seasonBest.length) rows.push(row('Newest season best', seasonBest, incomplete));
  if (allTimeBest.length) rows.push(row('All-time best', allTimeBest, incomplete));
  if (rosterBest.length) rows.push(row('All-time roster points', rosterBest, rosterIncomplete));
  if (rows.length && orderedWeeks.length) rows.push(['', '', '', '', '', '', '', '']);
  orderedWeeks.forEach(week => rows.push(row('Week ' + week[0].week, winners(week), incomplete, true)));
  return rows;
}
