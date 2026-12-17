class TradeReportBuilder {
  constructor(tradeList, draftData, context) {
    this.tradeList = tradeList;
    this.draftData = draftData;
    this.context = context;
  }

  ownerOf(season, rosterId) {
    return rosterId == null ? null : ((this.context.rosterOwner[season] || {})[rosterId] || 'roster-' + rosterId);
  }

  label(key) {
    return key ? (this.context.labels[key] || key) : '(unknown)';
  }

  collectAssets(projectedPickSlots) {
    const tradeList = this.tradeList, draftData = this.draftData;
    const ownerOf = (season, rid) => this.ownerOf(season, rid);
    const label = key => this.label(key);
    const assets = [];
    tradeList.forEach((t, tradeIdx) => {
      const tx = t.tx, season = t.lg.season;
      const eff = effectiveWeek_(when_(tx));
      const base = { tradeIdx: tradeIdx, txid: tx.transaction_id, startIdx: eff.season * 100 + eff.week, pickSeason: 0 };
      const adds = tx.adds || {}, drops = tx.drops || {};

      Object.keys(adds).forEach(pid => assets.push(Object.assign({}, base, {
        kind: 'Player', pid: pid, from: ownerOf(season, drops[pid]), to: ownerOf(season, adds[pid]), text: '', note: '',
      })));

      (tx.draft_picks || []).forEach(p => {
        const pid = resolvePick_(draftData.bySeason, p);
        const origOwner = ownerOf(season, p.roster_id);
        const projectedSlot = projectedPickSlots && String(p.season) === projectedPickSlots.season
          ? projectedPickSlots.ranks.get(label(origOwner)) : null;
        const projectedLabel = projectedSlot
          ? ' (projected ' + p.round + '.' + String(projectedSlot).padStart(2, '0') + ')' : '';
        assets.push(Object.assign({}, base, {
          kind: 'Pick', pid: pid, pickSeason: Number(p.season),
          pickKey: p.season != null && p.round != null && p.roster_id != null
            ? [p.season, p.round, p.roster_id].join('|') : null,
          from: ownerOf(season, p.previous_owner_id), to: ownerOf(season, p.owner_id),
          text: p.season + ' Rd ' + p.round + projectedLabel +
            (Number(p.roster_id) !== Number(p.previous_owner_id) ? ' (orig. ' + label(origOwner) + ')' : ''),
          note: pid ? 'Pick used' : (draftData.bySeason[String(p.season)] ? 'Draft complete, pick not matched' : 'Pending: pick not used yet'),
        }));
      });

      (tx.waiver_budget || []).forEach(b => assets.push(Object.assign({}, base, {
        kind: 'FAAB', pid: null, from: ownerOf(season, b.sender), to: ownerOf(season, b.receiver),
        text: '$' + b.amount + ' FAAB', note: 'No points assigned',
      })));
    });
    return assets;
  }

  buildReports(assets, scoring, players, rankingIncomplete, transactions) {
    const tradeList = this.tradeList, activeOwners = this.context.activeOwners;
    const label = key => this.label(key);
    const rowsByTrade = tradeList.map(() => []);
    const stats = {}, h2h = {};
    const st = k => stats[k] || (stats[k] = { trades: {}, nRecv: 0, nSent: 0, recv: 0, sent: 0, recvOn: 0, sentOn: 0 });
    const r2 = n => Math.round(n * 100) / 100;

    assets.forEach(a => {
      const fromIdx = Math.max(a.startIdx, a.pickSeason * 100);
      const ptsAny = a.pid ? r2(sumPoints_(scoring, a.pid, fromIdx, null)) : 0;
      const ptsOn = a.pid ? r2(sumPoints_(scoring, a.pid, fromIdx, a.to)) : 0;
      const pl = a.pid ? players[a.pid] : null;
      const known = !!(pl && !pl.unknown);
      const name = a.kind === 'Player'
        ? (known ? pl.name : 'Unknown (ID ' + a.pid + ')')
        : a.text + (a.pid ? ' \u2192 ' + (known ? pl.name : 'ID ' + a.pid) : '');
      const note = a.pid && !known ? (a.note ? a.note + '; ' : '') + 'Name not found' : a.note;

      rowsByTrade[a.tradeIdx].push({
        from: a.from, to: a.to, kind: a.kind, name: name, pos: known ? pl.pos : '', tradeIdx: a.tradeIdx,
        pid: a.pid, pickKey: a.pickKey, startIdx: fromIdx,
        ptsAny: ptsAny, ptsOn: ptsOn, note: note, unresolvedPick: a.kind === 'Pick' && !a.pid,
      });

      if (a.from) { const s = st(a.from); s.trades[a.txid] = 1; s.nSent++; s.sent += ptsAny; s.sentOn += ptsOn; }
      if (a.to) { const s = st(a.to); s.trades[a.txid] = 1; s.nRecv++; s.recv += ptsAny; s.recvOn += ptsOn; }
      if (a.from && a.to) {
        h2h[a.to] = h2h[a.to] || {};
        h2h[a.to][a.from] = (h2h[a.to][a.from] || 0) + ptsAny;
      }
    });

    const logRows = tradeList.map((trade, i) => this.buildTradeLogRow_(trade, i, rowsByTrade[i])).reverse();
    const owners = {};
    activeOwners.forEach(k => owners[k] = 1);
    Object.keys(stats).forEach(k => owners[k] = 1);
    const ownerKeys = Object.keys(owners);
    const summaryRows = ownerKeys.map(k => {
      const s = st(k);
      return [label(k), Object.keys(s.trades).length, s.nRecv, s.nSent,
        r2(s.recv), r2(s.sent), r2(s.recv - s.sent),
        r2(s.recvOn), r2(s.sentOn), r2(s.recvOn - s.sentOn)];
    }).sort((a, b) => b[6] - a[6]);

    const sorted = ownerKeys.slice().sort((a, b) => label(a).localeCompare(label(b)));
    const historyOwners = new Set(sorted);
    tradeList.forEach(trade => {
      (trade.tx.roster_ids || []).forEach(id => {
        const owner = this.ownerOf(trade.lg.season, id);
        if (owner) historyOwners.add(owner);
      });
    });
    const historyAssets = rowsByTrade.slice().reverse().reduce((all, items) => all.concat(items), []);
    const historyRows = Array.from(historyOwners).sort((a, b) => label(a).localeCompare(label(b))).map(owner => {
      const received = historyAssets.filter(asset => asset.to === owner);
      const sent = historyAssets.filter(asset => asset.from === owner);
      const details = (title, items, emptyText) => title + ': ' + items.length + (items.length === 1 ? ' asset | ' : ' assets | ') +
        this.tradePointsTotal_(items) + '\n\n' + this.formatTradeAssets_(items, emptyText, true);
      return [label(owner), details('Received', received, 'Nothing received'),
        details('Given away', sent, 'Nothing given away')];
    });
    const matrixRows = sorted.map(a => [label(a)].concat(sorted.map(b => {
      if (a === b) return '';
      const got = (h2h[a] && h2h[a][b]) || 0, gave = (h2h[b] && h2h[b][a]) || 0;
      return r2(got - gave);
    })));
    const topTrades = this.buildTopTradeRows_(rowsByTrade, scoring, rankingIncomplete, transactions);
    return { logRows: logRows, summaryRows: summaryRows, historyRows: historyRows, matrixRows: matrixRows, sorted: sorted,
      topTradeRows: topTrades.rows, topTradesExcluded: topTrades.excluded,
      topTradesAmbiguous: topTrades.ambiguous, topTradeChainsIncomplete: topTrades.incomplete };
  }

  buildTopTradeRows_(rowsByTrade, scoring, rankingIncomplete, transactions) {
    const candidates = [];
    let excluded = 0, ambiguous = 0;
    let incomplete = !Array.isArray(transactions);
    const tradeIndices = new Map(this.tradeList.map((trade, i) => [String(trade.tx.transaction_id), i]));
    const events = (transactions || []).filter(item => {
      const tx = item.tx;
      if (!Object.keys(tx.adds || {}).length && !Object.keys(tx.drops || {}).length && !(tx.draft_picks || []).length) return false;
      if (!Number.isFinite(when_(tx)) || when_(tx) <= 0) { incomplete = true; return false; }
      return true;
    }).slice().sort((a, b) => when_(a.tx) - when_(b.tx));

    const trace = (trade, owner, initial, checkAmbiguity) => {
      const active = initial.filter(asset => asset.kind !== 'FAAB').map(asset => ({ asset: asset, later: false }));
      const completed = initial.filter(asset => asset.kind === 'FAAB')
        .map(asset => ({ asset: asset, later: false, endIdx: Infinity }));
      const startTime = when_(trade.tx);
      let lastRelevantTime = startTime;
      let unresolved = initial.some(asset => asset.unresolvedPick);
      let hasAmbiguousBundle = false;
      if (initial.some(asset => asset.kind === 'Pick' && !asset.pickKey)) incomplete = true;
      events.forEach(item => {
        if (hasAmbiguousBundle) return;
        const tx = item.tx, time = when_(tx);
        if (String(tx.transaction_id) === String(trade.tx.transaction_id) || time < startTime) return;
        const season = String(item.lg.season);
        const drops = Object.keys(tx.drops || {}).filter(pid => this.ownerOf(season, tx.drops[pid]) === owner);
        const picks = [];
        (tx.draft_picks || []).forEach(pick => {
          if (this.ownerOf(season, pick.previous_owner_id) !== owner) return;
          if (pick.owner_id == null || pick.season == null || pick.round == null || pick.roster_id == null) {
            incomplete = true;
            return;
          }
          if (this.ownerOf(season, pick.owner_id) !== owner) picks.push([pick.season, pick.round, pick.roster_id].join('|'));
        });
        const departing = active.filter(entry =>
          (entry.asset.pid && drops.includes(String(entry.asset.pid))) ||
          (entry.asset.pickKey && picks.includes(entry.asset.pickKey)));
        if (!departing.length) return;
        if (tx.type === 'trade' && checkAmbiguity) {
          const unrelatedPlayers = drops.some(pid => !departing.some(entry => String(entry.asset.pid) === pid));
          const unrelatedPicks = picks.some(key => !departing.some(entry => entry.asset.pickKey === key));
          const sentFaab = (tx.waiver_budget || []).some(budget => this.ownerOf(season, budget.sender) === owner &&
            Number(budget.amount) > 0);
          if (unrelatedPlayers || unrelatedPicks || sentFaab) {
            hasAmbiguousBundle = true;
            return;
          }
        }
        if (time === lastRelevantTime) { incomplete = true; return; }
        lastRelevantTime = time;
        const end = effectiveWeek_(time), endIdx = end.season * 100 + end.week;
        departing.forEach(entry => {
          completed.push(Object.assign({}, entry, {
            endIdx: endIdx, departure: tx.type === 'trade' ? 'traded away' : 'left roster',
          }));
          active.splice(active.indexOf(entry), 1);
        });
        if (tx.type !== 'trade') return;
        const index = tradeIndices.get(String(tx.transaction_id));
        if (index == null) { incomplete = true; return; }
        if (rowsByTrade[index].some(asset => !asset.from || !asset.to)) incomplete = true;
        rowsByTrade[index].filter(asset => asset.to === owner).forEach(asset => {
          if (asset.kind === 'FAAB') completed.push({ asset: asset, later: true, endIdx: Infinity });
          else active.push({ asset: asset, later: true });
          if (asset.kind === 'Pick' && !asset.pickKey) incomplete = true;
          if (asset.unresolvedPick) unresolved = true;
        });
      });
      active.forEach(entry => completed.push(Object.assign({}, entry, { endIdx: Infinity })));

      const counted = new Set(), details = [];
      let total = 0;
      completed.forEach(entry => {
        const asset = entry.asset;
        let value = 0;
        (scoring.get(asset.pid) || []).forEach(score => {
          if (score[1] !== owner || score[0] < asset.startIdx || score[0] >= entry.endIdx) return;
          const key = asset.pid + '|' + score[0] + '|' + owner;
          if (counted.has(key)) return;
          counted.add(key);
          value += score[2];
        });
        value = Math.round(value * 100) / 100;
        total += value;
        details.push({ asset: asset, later: entry.later, points: value, departure: entry.departure });
      });
      return { total: Math.round(total * 100) / 100, details: details,
        unresolved: unresolved, ambiguous: hasAmbiguousBundle };
    };

    this.tradeList.forEach((trade, i) => {
      const assets = rowsByTrade[i];
      if (!assets.length || assets.some(asset => !asset.from || !asset.to)) {
        excluded++;
        return;
      }
      const owners = new Set();
      (trade.tx.roster_ids || []).forEach(id => {
        const owner = this.ownerOf(trade.lg.season, id);
        if (owner) owners.add(owner);
      });
      assets.forEach(asset => { owners.add(asset.from); owners.add(asset.to); });
      if (owners.size < 2) {
        excluded++;
        return;
      }
      const received = new Map(), sent = new Map();
      owners.forEach(owner => {
        received.set(owner, trace(trade, owner, assets.filter(asset => asset.to === owner), true));
        sent.set(owner, 0);
      });
      if (Array.from(received.values()).some(result => result.ambiguous)) {
        ambiguous++;
        return;
      }
      owners.forEach(receiver => {
        owners.forEach(sender => {
          const originals = assets.filter(asset => asset.to === receiver && asset.from === sender);
          if (originals.length) sent.set(sender, sent.get(sender) + trace(trade, receiver, originals, false).total);
        });
      });
      const entries = Array.from(owners, owner => ({
        owner: owner, points: Math.round((received.get(owner).total - sent.get(owner)) * 100) / 100,
      })).sort((a, b) => b.points - a.points || this.label(a.owner).localeCompare(this.label(b.owner)));
      const margin = Math.max(...entries.map(entry => Math.abs(entry.points)));
      candidates.push({ index: i, trade: trade, assets: assets, entries: entries, margin: margin,
        received: received, sent: sent });
    });
    candidates.sort((a, b) => b.margin - a.margin || a.index - b.index);
    const cutoff = candidates.length > 3 ? candidates[2].margin : -Infinity;
    let rank = 0;
    const rows = candidates.filter(candidate => candidate.margin >= cutoff).map((candidate, i) => {
      if (i === 0 || candidate.margin !== candidates[i - 1].margin) rank = i + 1;
      const scoreLines = candidate.entries.length === 2
        ? (candidate.margin === 0 ? 'Even trade' : 'Winner: ' + this.label(candidate.entries[0].owner))
        : candidate.entries.map(entry =>
          this.label(entry.owner) + ': ' + (entry.points > 0 ? '+' : '') + entry.points.toFixed(2)).join('\n');
      const log = this.buildTradeLogRow_(candidate.trade, candidate.index, candidate.assets);
      const owners = [];
      (candidate.trade.tx.roster_ids || []).forEach(id => {
        const owner = this.ownerOf(candidate.trade.lg.season, id);
        if (owner && !owners.includes(owner)) owners.push(owner);
      });
      candidate.assets.forEach(asset => {
        if (!owners.includes(asset.from)) owners.push(asset.from);
        if (!owners.includes(asset.to)) owners.push(asset.to);
      });
      const details = owner => {
        const result = candidate.received.get(owner);
        const lines = result.details.map((entry, n) =>
          (n + 1) + '. ' + entry.asset.kind + ': ' + entry.asset.name +
          (entry.asset.pos ? ' (' + entry.asset.pos + ')' : '') +
          '\n   ' + entry.points.toFixed(2) + ' pts on roster' + (entry.later ? ' (later trade)' : '') +
          (entry.departure ? ' (' + entry.departure + ')' : '') +
          (entry.asset.note ? '\n   ' + entry.asset.note : ''));
        return 'Received: ' + result.total.toFixed(2) + ' on roster incl. later trades\n' +
          'Given away: ' + candidate.sent.get(owner).toFixed(2) + ' on roster incl. later trades\n\n' +
          (lines.join('\n\n') || 'Nothing received');
      };
      const others = owners.slice(2).map(owner => this.label(owner) + '\n' + details(owner)).join('\n\n');
      const progress = Array.from(candidate.received.values()).some(result => result.unresolved)
        ? 'Provisional: unresolved pick' : 'Ongoing';
      const status = (rankingIncomplete || incomplete || excluded ? 'Incomplete data; ' : '') + progress;
      return [rank, log[0], log[1], candidate.margin, scoreLines,
        this.label(owners[0]), details(owners[0]), this.label(owners[1]), details(owners[1]), others, status, log[8]];
    });
    return { rows: rows, excluded: excluded, ambiguous: ambiguous, incomplete: incomplete };
  }

  tradePointsTotal_(assets) {
    const sum = field => (Math.round(assets.reduce((total, asset) => total + asset[field], 0) * 100) / 100).toFixed(2);
    return sum('ptsAny') + ' since / ' +
      (assets.some(asset => !asset.to) ? 'unavailable' : sum('ptsOn')) + ' with receiver';
  }

  formatTradeAssets_(assets, emptyText, includeTradeNumber) {
    return assets.map((asset, i) => {
      const description = (i + 1) + '. ' + asset.kind + ': ' + asset.name +
        (asset.pos ? ' (' + asset.pos + ')' : '') +
        (includeTradeNumber ? ' (Trade #' + (asset.tradeIdx + 1) + ')' : '');
      const points = asset.ptsAny.toFixed(2) + ' pts since trade' +
        (asset.to ? ' / ' + asset.ptsOn.toFixed(2) + ' with receiver' : ' / receiver unknown');
      return description + '\n   ' + points + (asset.note ? '\n   ' + asset.note : '');
    }).join('\n\n') || emptyText;
  }

  buildTradeLogRow_(trade, tradeIdx, assets) {
    const tx = trade.tx;
    const participants = new Set();
    (tx.roster_ids || []).forEach(id => {
      const owner = this.ownerOf(trade.lg.season, id);
      if (owner) participants.add(owner);
    });
    assets.forEach(asset => {
      if (asset.from) participants.add(asset.from);
      if (asset.to) participants.add(asset.to);
    });

    const owners = Array.from(participants);
    const received = owner => {
      const items = assets.filter(asset => asset.to === owner);
      if (!assets.length) return 'No supported assets found';
      const details = this.formatTradeAssets_(items, 'Nothing received');
      if (!owner) return details;

      const sent = assets.filter(asset => asset.from === owner);
      return 'Received: ' + this.tradePointsTotal_(items) + '\nGiven away: ' +
        this.tradePointsTotal_(sent) + '\n\n' + details;
    };
    const unknownReceiver = assets.some(asset => !asset.to);
    if (unknownReceiver && owners.length < 2) owners.push(null);
    const otherOwners = owners.slice(2);
    if (unknownReceiver && !owners.includes(null)) otherOwners.push(null);
    const others = otherOwners.map(owner => this.label(owner) + '\n' + received(owner)).join('\n\n');
    const eff = effectiveWeek_(when_(tx));
    return [
      tradeIdx + 1, new Date(when_(tx)), eff.season + ' Wk ' + eff.week,
      owners.length ? this.label(owners[0]) : '(unknown)',
      owners.length ? received(owners[0]) : (assets.length ? '' : 'No supported assets found'),
      owners.length > 1 ? this.label(owners[1]) : '',
      owners.length > 1 ? received(owners[1]) : '',
      others,
      String(tx.transaction_id),
    ];
  }
}
