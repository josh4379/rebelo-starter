// Pure portfolio maths for the investments dashboard. No DOM access, so it can
// be loaded by the page (window.RebeloPortfolio) and by Node tests alike.
//
// Accounting rules:
// - Costs and proceeds use Trading 212's GBP `Total` column, which already
//   includes FX conversion fees. Its `Result` column excludes those fees, so it
//   is only kept for reference.
// - Cost basis is a GBP average-cost pool per ticker (the HMRC Section 104 shape).
// - A configured "linked transfer" window (the August 2026 Tesla → SpaceX →
//   Tesla round trip) does not crystallise the Tesla gain: the gain from that
//   sale stays in Tesla's unrealised figure and the recycled proceeds are not
//   counted as new capital. SpaceX's own loss remains realised.
(function (root) {
  "use strict";

  const YEAR_MS = 31557600000;
  const EPSILON_SHARES = 1e-6;
  const SPLITS = {
    TSLA: [["2020-08-31", 5], ["2022-08-25", 3]],
  };

  function num(value) {
    if (value == null || value === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function classify(action) {
    const value = String(action || "").trim().toLowerCase();
    if (value === "deposit") return "deposit";
    if (value === "withdrawal") return "withdrawal";
    if (/\bbuy$/.test(value)) return "buy";
    if (/\bsell$/.test(value)) return "sell";
    if (value.startsWith("dividend")) return "dividend";
    if (value.includes("interest")) return "interest";
    if (value === "result adjustment") return "adjustment";
    return "other";
  }

  function splitFactor(ticker, time) {
    let factor = 1;
    for (const [day, ratio] of SPLITS[ticker] || []) {
      if (time < Date.parse(`${day}T00:00:00Z`)) factor *= ratio;
    }
    return factor;
  }

  // `pieTickers` maps an account to tickers held only in its pies. Those trades
  // are left out of the account: buying into a pie counts as money moved out
  // of the account, selling as money moved back in, and pie dividends (paid
  // into the pie) are dropped. That keeps cash, money paid in and returns right.
  function prepare(transactions, pieTickers = {}) {
    return transactions.flatMap((raw) => {
      const time = Date.parse(raw.time_utc);
      const ticker = String(raw.ticker || "").toUpperCase();
      const account = raw.account || "main";
      let kind = classify(raw.action);
      let action = raw.action;
      let total = num(raw.total) || 0;
      if (ticker && pieTickers[account]?.has(ticker)) {
        if (kind === "dividend") return [];
        if (kind === "buy") { kind = "withdrawal"; action = "Moved into a pie"; total = -total; }
        else if (kind === "sell") { kind = "deposit"; action = "Moved out of a pie"; }
      }
      const factor = splitFactor(ticker, time);
      const shares = num(raw.shares);
      const price = num(raw.price);
      if (kind === "deposit" || kind === "withdrawal") {
        return [{ id: raw.id, account, action, kind, time, ticker: "", name: "", currency: "", shares: 0, price: null, total, result: null, fee: 0, pie: action !== raw.action ? ticker : undefined, synthetic: raw.synthetic || undefined }];
      }
      return [{
        id: raw.id,
        account,
        action,
        kind,
        time,
        ticker,
        name: raw.name || "",
        currency: String(raw.price_currency || "").toUpperCase(),
        shares: shares == null ? 0 : Math.abs(shares) * factor,
        price: price == null ? null : price / factor,
        total,
        result: num(raw.result),
        fee: num(raw.conversion_fee) || 0,
      }];
    }).filter((row) => Number.isFinite(row.time))
      .sort((a, b) => a.time - b.time || String(a.id).localeCompare(String(b.id)));
  }

  function linkedWindow(settings = {}) {
    const start = Date.parse(settings.tesla_transfer_start || "");
    const end = Date.parse(settings.tesla_transfer_end || "");
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return { ticker: (settings.linked_transfer_ticker || "TSLA").toUpperCase(), start, end };
  }

  function inLinkedWindow(row, linked) {
    // The linked transfer is in the main account only.
    return Boolean(linked) && (row.account || "main") === "main" && row.ticker === linked.ticker && row.time >= linked.start && row.time <= linked.end;
  }

  // Linked trades ------------------------------------------------------------
  // A switch is one or more sales and the buys they paid for (one sale can be
  // spread across several buys, and the other way round). Saved switches
  // (`linked_trades`, JSON [["account|id", ...], ...]) come first. Then each sale
  // of a ticker in DEFAULT_SWITCHES, with any other sales of it in the next ten
  // minutes, is linked to buys of the other ticker in the same account, from an
  // hour before to SWITCH_WINDOW_MS after, nearest first, until they use the
  // proceeds. A trade in a switch that was taken apart (`unlinked_trades`) isn't
  // linked again on its own. Each trade sits in one switch at most.
  const DEFAULT_SWITCHES = [{ sell: "SPCX", buy: "TSLA" }, { sell: "TSLA", buy: "SPCX" }];
  const SWITCH_WINDOW_MS = 3 * 86400000;
  const SWITCH_CLUSTER_MS = 10 * 60000;

  const tradeKey = (row) => `${row.account || "main"}|${row.id}`;

  function linkList(text) {
    try {
      const value = JSON.parse(text || "[]");
      return Array.isArray(value) ? value.filter((group) => Array.isArray(group) && group.length >= 2).map((group) => group.map(String)) : [];
    } catch {
      return [];
    }
  }

  function tradeLinks(rows, settings = {}, defaults = DEFAULT_SWITCHES) {
    const trades = new Map(rows.filter((row) => !row.synthetic && (row.kind === "buy" || row.kind === "sell")).map((row) => [tradeKey(row), row]));
    const unlinked = new Set(linkList(settings.unlinked_trades).flat());
    const used = new Set();
    const links = [];
    const add = (members) => {
      const unique = [...new Set(members)].filter((row) => row && !used.has(tradeKey(row)));
      const sells = unique.filter((row) => row.kind === "sell").sort((x, y) => x.time - y.time);
      const buys = unique.filter((row) => row.kind === "buy").sort((x, y) => x.time - y.time);
      if (!sells.length || !buys.length) return;
      const keys = [...sells, ...buys].map(tradeKey);
      keys.forEach((key) => used.add(key));
      links.push({ key: [...keys].sort().join("~"), keys, sells, buys, time: Math.min(sells[0].time, buys[0].time) });
    };
    for (const group of linkList(settings.linked_trades)) add(group.map((key) => trades.get(key)));
    const all = [...trades.values()].sort((x, y) => x.time - y.time);
    const free = (row) => !used.has(tradeKey(row)) && !unlinked.has(tradeKey(row));
    for (const rule of defaults) {
      for (const sell of all.filter((row) => row.kind === "sell" && row.ticker === rule.sell)) {
        if (!free(sell)) continue;
        const account = sell.account || "main";
        const sells = all.filter((row) => row.kind === "sell" && row.ticker === rule.sell && (row.account || "main") === account
          && row.time >= sell.time && row.time <= sell.time + SWITCH_CLUSTER_MS && free(row));
        const proceeds = sells.reduce((total, row) => total + row.total, 0);
        const candidates = all.filter((row) => row.kind === "buy" && row.ticker === rule.buy && (row.account || "main") === account
          && row.time >= sell.time - 3600000 && row.time <= sell.time + SWITCH_WINDOW_MS && free(row))
          .sort((x, y) => Math.abs(x.time - sell.time) - Math.abs(y.time - sell.time));
        const buys = [];
        let spent = 0;
        for (const buy of candidates) {
          if (buys.length && spent >= proceeds * 0.95) break;
          buys.push(buy);
          spent += buy.total;
        }
        if (buys.length) add([...sells, ...buys]);
      }
    }
    return links.sort((x, y) => x.time - y.time);
  }

  // How a switch has done: what the buys have made since, at today's prices,
  // less what the sales would have made had those shares been kept. With equal
  // money in and out this is simply the shares bought now against the shares
  // sold now. `priceNow(ticker)` is today's GBP price per share (the rows' share
  // basis). The percentage is of the money the sales raised.
  function switchResult(link, priceNow) {
    const worth = (rows) => rows.reduce((total, row) => {
      const price = priceNow(row.ticker);
      return total + (Number.isFinite(price) ? row.shares * price : NaN);
    }, 0);
    const boughtNow = worth(link.buys);
    const soldNow = worth(link.sells);
    if (!Number.isFinite(boughtNow) || !Number.isFinite(soldNow)) return null;
    const cost = link.buys.reduce((total, row) => total + row.total, 0);
    const proceeds = link.sells.reduce((total, row) => total + row.total, 0);
    const gain = (boughtNow - cost) - (soldNow - proceeds);
    return {
      gain,
      pct: proceeds > 0 ? gain / proceeds : null,
      cost,
      proceeds,
      boughtNow,
      soldNow,
      boughtPct: cost > 0 ? boughtNow / cost - 1 : null,
      soldPct: proceeds > 0 ? soldNow / proceeds - 1 : null,
    };
  }

  function xirr(flows) {
    const valid = flows.filter((flow) => Number.isFinite(flow.amount) && Math.abs(flow.amount) > 1e-9);
    if (valid.length < 2 || !valid.some((flow) => flow.amount < 0) || !valid.some((flow) => flow.amount > 0)) return null;
    const sorted = [...valid].sort((a, b) => a.time - b.time);
    const start = sorted[0].time;
    const npv = (rate) => sorted.reduce((sum, flow) => sum + flow.amount / ((1 + rate) ** ((flow.time - start) / YEAR_MS)), 0);
    let low = -0.9999;
    let high = 10;
    let lowValue = npv(low);
    let highValue = npv(high);
    for (let tries = 0; lowValue * highValue > 0 && tries < 8; tries += 1) {
      high *= 2;
      highValue = npv(high);
    }
    if (!Number.isFinite(lowValue) || !Number.isFinite(highValue) || lowValue * highValue > 0) return null;
    for (let i = 0; i < 200; i += 1) {
      const mid = (low + high) / 2;
      // No number left between the two: this is as close as it gets.
      if (mid === low || mid === high) break;
      const midValue = npv(mid);
      if (lowValue * midValue <= 0) high = mid;
      else {
        low = mid;
        lowValue = midValue;
      }
    }
    return (low + high) / 2;
  }

  // Market helpers -----------------------------------------------------------

  function seriesFor(market, symbol) {
    return market?.series?.find((item) => item.symbol === symbol) || null;
  }

  function lastPrice(market, symbol) {
    const points = seriesFor(market, symbol)?.points || [];
    return points.length ? points[points.length - 1].price : null;
  }

  function priceOnOrBefore(market, symbol, time) {
    const points = seriesFor(market, symbol)?.points || [];
    const target = new Date(time).toISOString().slice(0, 10);
    let low = 0;
    let high = points.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (points[mid].date <= target) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found >= 0 ? points[found].price : null;
  }

  // Benchmark price for a date, using the earliest known price for dates before the series starts.
  function benchmarkPriceAt(market, symbol, time) {
    return priceOnOrBefore(market, symbol, time) ?? seriesFor(market, symbol)?.points?.[0]?.price ?? null;
  }

  function gbpPerUnit(currency, market) {
    const code = String(currency || "").toUpperCase();
    if (code === "GBP") return 1;
    if (code === "GBX") return 0.01;
    if (code === "USD") {
      const rate = lastPrice(market, "GBPUSD=X");
      return rate ? 1 / rate : null;
    }
    if (code === "EUR") {
      const rate = lastPrice(market, "GBPEUR=X");
      return rate ? 1 / rate : null;
    }
    return null;
  }

  // Positions ----------------------------------------------------------------

  function newPosition(row) {
    return {
      ticker: row.ticker,
      name: row.name || row.ticker,
      currency: row.currency,
      firstBuy: null,
      lastTrade: null,
      shares: 0,
      cost: 0,
      grossBought: 0,
      recycled: 0,
      proceeds: 0,
      realised: 0,
      linkedGain: 0,
      linkedPending: 0,
      linkedSellTime: null,
      dividends: 0,
      fees: 0,
      t212Result: 0,
      missingHistory: false,
      lots: [],
      flows: [],
      benchmarkFlows: [],
      benchmarkUnits: 0,
      localPoolShares: 0,
      localPoolCost: 0,
    };
  }

  function scaleLots(position, ratio) {
    for (const lot of position.lots) {
      lot.amount *= ratio;
      lot.shares *= ratio;
      lot.units *= ratio;
    }
  }

  function buildPositions(rows, { linked, market, benchmarkSymbol, benchmarkTicker }) {
    const map = new Map();
    const benchmarkAt = (time) => benchmarkPriceAt(market, benchmarkSymbol, time);

    for (const row of rows) {
      if (!row.ticker || !["buy", "sell", "dividend"].includes(row.kind)) continue;
      if (!map.has(row.ticker)) map.set(row.ticker, newPosition(row));
      const p = map.get(row.ticker);
      if (row.name) p.name = row.name;
      if (row.currency) p.currency = row.currency;

      if (row.kind === "dividend") {
        p.dividends += row.total;
        p.flows.push({ time: row.time, amount: row.total });
        if (p.ticker === benchmarkTicker) p.benchmarkFlows.push({ time: row.time, amount: row.total });
        continue;
      }

      p.lastTrade = row.time;
      p.fees += row.fee;
      const linkedTrade = inLinkedWindow(row, linked);
      if (!linkedTrade && Number.isFinite(row.price)) {
        if (row.kind === "buy") {
          p.localPoolShares += row.shares;
          p.localPoolCost += row.shares * row.price;
        } else if (p.localPoolShares > 0) {
          const keep = Math.max(0, 1 - row.shares / p.localPoolShares);
          p.localPoolShares *= keep;
          p.localPoolCost *= keep;
        }
      }

      if (row.kind === "buy") {
        if (p.firstBuy == null) p.firstBuy = row.time;
        p.shares += row.shares;
        p.cost += row.total;
        p.grossBought += row.total;
        let fresh = row.total;
        if (linkedTrade && p.linkedPending > 0) {
          const used = Math.min(p.linkedPending, fresh);
          p.linkedPending -= used;
          p.recycled += used;
          fresh -= used;
        }
        if (fresh > 0.004) {
          const benchmarkPrice = p.ticker === benchmarkTicker ? null : benchmarkAt(row.time);
          const units = benchmarkPrice ? fresh / benchmarkPrice : 0;
          p.lots.push({ time: row.time, amount: fresh, shares: row.shares * fresh / row.total, units });
          p.flows.push({ time: row.time, amount: -fresh });
          p.benchmarkFlows.push({ time: row.time, amount: -fresh });
        }
        continue;
      }

      // Sell
      p.proceeds += row.total;
      p.t212Result += row.result || 0;
      if (p.shares <= EPSILON_SHARES) p.missingHistory = true;
      const fraction = p.shares > EPSILON_SHARES ? Math.min(1, row.shares / p.shares) : 0;
      const costSold = p.cost * fraction;
      const gain = row.total - costSold;
      // Kept on the row so the dashboard can show each sale's own result.
      row.saleCost = fraction > 0 ? costSold : null;
      row.saleGain = fraction > 0 ? gain : null;
      row.linked = linkedTrade;
      p.realised += gain;
      p.cost -= costSold;
      p.shares = Math.max(0, p.shares - row.shares);
      if (p.shares < EPSILON_SHARES) {
        p.shares = 0;
        p.cost = 0;
      }
      if (linkedTrade) {
        p.linkedGain += gain;
        p.linkedPending += row.total;
        p.linkedSellTime = row.time;
        continue;
      }
      const unitsSold = p.lots.reduce((sum, lot) => sum + lot.units, 0) * fraction;
      const benchmarkPrice = benchmarkAt(row.time);
      scaleLots(p, 1 - fraction);
      p.flows.push({ time: row.time, amount: row.total });
      if (p.ticker === benchmarkTicker) p.benchmarkFlows.push({ time: row.time, amount: row.total });
      else if (benchmarkPrice) p.benchmarkFlows.push({ time: row.time, amount: unitsSold * benchmarkPrice });
    }
    return [...map.values()];
  }

  function valuePosition(p, { market, live, overrides }) {
    if (!p.shares) return { price: null, priceCurrency: p.currency, value: 0, source: "closed" };
    const liveRow = live?.positions?.find((item) => item.ticker === p.ticker);
    const liveFx = liveRow && liveRow.quantity && liveRow.currentPrice
      ? liveRow.valueGbp / (liveRow.quantity * liveRow.currentPrice)
      : null;
    if (overrides?.has(p.ticker)) {
      const price = overrides.get(p.ticker);
      const fx = liveFx || gbpPerUnit(p.currency, market);
      return { price, priceCurrency: p.currency, value: fx == null ? null : p.shares * price * fx, source: "simulated" };
    }
    if (liveRow && Number.isFinite(liveFx)) {
      return { price: liveRow.currentPrice, priceCurrency: liveRow.currency || p.currency, value: p.shares * liveRow.currentPrice * liveFx, source: "trading212" };
    }
    const symbol = market?.symbols?.[p.ticker] || p.ticker;
    const series = seriesFor(market, symbol);
    const price = lastPrice(market, symbol);
    const currency = String(series?.currency || p.currency || "").replace(/^GBp$/, "GBX").toUpperCase();
    const fx = gbpPerUnit(currency, market);
    if (Number.isFinite(price) && fx != null) return { price, priceCurrency: currency, value: p.shares * price * fx, source: "market" };
    return { price: null, priceCurrency: p.currency, value: null, source: "missing" };
  }

  function finalisePosition(p, context) {
    p.open = p.shares > EPSILON_SHARES;
    if (!p.open) p.shares = 0;
    // Proceeds from a linked sale that were never reinvested become a normal disposal.
    if (p.linkedPending > 0.004) {
      p.flows.push({ time: p.linkedSellTime, amount: p.linkedPending });
      p.benchmarkFlows.push({ time: p.linkedSellTime, amount: p.linkedPending });
      p.linkedPending = 0;
    }
    const linkedHeld = p.open ? p.linkedGain : 0;
    p.continuityCost = p.open ? p.cost - linkedHeld : 0;
    const lotAmount = p.lots.reduce((sum, lot) => sum + lot.amount, 0);
    const lotShares = p.lots.reduce((sum, lot) => sum + lot.shares, 0);
    if (p.open && lotAmount > 0) {
      for (const lot of p.lots) {
        lot.amount *= p.continuityCost / lotAmount;
        lot.units *= p.continuityCost / lotAmount;
        lot.shares = lotShares ? lot.shares / lotShares * p.shares : 0;
      }
    } else if (!p.open) {
      p.lots = [];
    }

    const valuation = valuePosition(p, context);
    p.price = valuation.price;
    p.priceCurrency = valuation.priceCurrency;
    p.priceSource = valuation.source;
    p.marketValue = valuation.value;
    p.unrealised = p.open && Number.isFinite(p.marketValue) ? p.marketValue - p.continuityCost : 0;
    p.realisedNet = p.realised - linkedHeld;
    p.total = p.realisedNet + p.dividends + p.unrealised;
    p.invested = p.grossBought - p.recycled;
    p.returnPct = p.invested > 0 ? p.total / p.invested : null;
    p.unrealisedPct = p.continuityCost > 0 ? p.unrealised / p.continuityCost : null;
    p.averagePrice = p.open && p.localPoolShares > 0 ? p.localPoolCost / p.localPoolShares : null;
    p.averageCostGbp = p.open ? p.continuityCost / p.shares : null;

    const endValue = Number.isFinite(p.marketValue) ? p.marketValue : 0;
    if (p.open) p.flows.push({ time: context.now, amount: endValue });
    if (p.ticker === context.benchmarkTicker) {
      p.benchmarkFlows = p.flows.slice();
      p.benchmarkTotal = p.total;
    } else {
      const remainingUnits = p.lots.reduce((sum, lot) => sum + lot.units, 0);
      const benchmarkEnd = context.benchmarkNow ? remainingUnits * context.benchmarkNow : 0;
      if (p.open) p.benchmarkFlows.push({ time: context.now, amount: benchmarkEnd });
      p.benchmarkTotal = context.benchmarkNow ? p.benchmarkFlows.reduce((sum, flow) => sum + flow.amount, 0) : null;
    }
    p.flowTotal = p.flows.reduce((sum, flow) => sum + flow.amount, 0);
    return p;
  }

  // Crypto realised reports --------------------------------------------------

  function cryptoModel(crypto = {}, { market, benchmarkSymbol }) {
    const reports = crypto.reports || [];
    const reportIds = new Set(reports.map((report) => report.id));
    const reportById = new Map(reports.map((report) => [report.id, report]));
    const items = (crypto.assetResults || []).filter((item) => reportIds.has(item.report_id)).map((item) => {
      const cost = num(item.cost_gbp) || 0;
      const net = num(item.net_gbp) || 0;
      const quantity = num(item.quantity) || 0;
      return {
        ticker: item.symbol,
        symbol: item.symbol,
        reportId: item.report_id,
        taxYear: reportById.get(item.report_id)?.tax_year || "",
        total: net,
        realisedNet: net,
        unrealised: 0,
        invested: cost,
        proceeds: num(item.proceeds_gbp) || 0,
        quantity,
        averageCostGbp: cost && quantity ? cost / quantity : null,
        returnPct: cost ? net / cost : null,
        benchmarkTotal: num(item.benchmark_gain_gbp),
        firstBuy: item.first_acquired ? Date.parse(`${item.first_acquired}T12:00:00Z`) : null,
        lastTrade: item.last_disposed ? Date.parse(`${item.last_disposed}T12:00:00Z`) : null,
        isCrypto: true,
        open: false,
      };
    });
    const flows = [];
    const benchmarkFlows = [];
    for (const item of (crypto.cashFlows || []).filter((flow) => reportIds.has(flow.report_id))) {
      const cost = num(item.cost_gbp) || 0;
      const proceeds = num(item.proceeds_gbp) || 0;
      const acquired = Date.parse(`${item.acquired_on}T12:00:00Z`);
      const disposed = Date.parse(`${item.disposed_on}T12:00:00Z`);
      if (cost) {
        flows.push({ time: acquired, amount: -cost });
        benchmarkFlows.push({ time: acquired, amount: -cost });
      }
      if (proceeds) flows.push({ time: disposed, amount: proceeds });
      const start = benchmarkPriceAt(market, benchmarkSymbol, acquired);
      const end = benchmarkPriceAt(market, benchmarkSymbol, disposed);
      if (cost && start && end) benchmarkFlows.push({ time: disposed, amount: cost * end / start });
    }
    return {
      items,
      realised: items.reduce((sum, item) => sum + item.total, 0),
      benchmark: items.reduce((sum, item) => sum + (item.benchmarkTotal || 0), 0),
      flows,
      benchmarkFlows,
      capital: peakCapital(flows),
      reports,
    };
  }

  function peakCapital(flows) {
    const sorted = [...flows].sort((a, b) => a.time - b.time);
    let running = 0;
    let lowest = 0;
    for (const flow of sorted) {
      running += flow.amount;
      lowest = Math.min(lowest, running);
    }
    return -lowest;
  }

  // Coverage -----------------------------------------------------------------

  function addDays(day, days) {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }

  function coverage(imports, now) {
    if (!imports?.length) return null;
    const ranges = imports.map((item) => ({ start: item.coverage_start, end: item.coverage_end }))
      .sort((a, b) => a.start.localeCompare(b.start));
    const gaps = [];
    let end = ranges[0].end;
    for (const range of ranges.slice(1)) {
      if (range.start > addDays(end, 1)) gaps.push({ start: addDays(end, 1), end: addDays(range.start, -1) });
      if (range.end > end) end = range.end;
    }
    const today = new Date(now).toISOString().slice(0, 10);
    return { start: ranges[0].start, end, today, gaps, staleFrom: end < today ? addDays(end, 1) : null };
  }

  // Cash ---------------------------------------------------------------------

  // How a row moves the uninvested cash balance (GBP).
  function cashEffect(row) {
    if (row.kind === "buy") return -row.total;
    if (["sell", "deposit", "withdrawal", "dividend", "interest", "adjustment"].includes(row.kind)) return row.total;
    return 0;
  }

  // UK tax year start (6 April) for a time.
  function taxYearStart(time) {
    const date = new Date(time);
    const year = date.getUTCFullYear();
    const start = Date.UTC(year, 3, 6);
    return time >= start ? start : Date.UTC(year - 1, 3, 6);
  }

  // Trading 212 pays interest daily (around 02:00 UTC) on the previous day's
  // cash, so the balance just before each payment is what earned it. Its API has
  // no rate, so the rate is worked out from the payments and given as an AER
  // (daily compounding), as Trading 212 quotes it: (1 + interest ÷ balance)^365 − 1.
  const MIN_RATE_BALANCE = 100;
  const RATE_SAMPLE_DAYS = 7;
  const RATE_AGREEMENT = 0.0005;
  const aer = (dailyRate) => Math.pow(1 + dailyRate, 365) - 1;
  const median = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };

  function cashModel(rows, now) {
    const DAY_MS = 86400000;
    let balance = 0;
    const payments = [];
    for (const row of rows) {
      if (row.kind === "interest") {
        // Two accounts are each paid on the same night: treat that as one
        // payment on the combined balance from before the first of them.
        const last = payments.at(-1);
        if (last && isoDay(last.time) === isoDay(row.time)) {
          last.amount += row.total;
          last.time = row.time;
        } else {
          payments.push({ time: row.time, amount: row.total, balance });
        }
      }
      balance += cashEffect(row);
    }
    const sumOf = (items, key) => items.reduce((total, item) => total + item[key], 0);
    const earning = (items) => items.filter((item) => item.balance >= MIN_RATE_BALANCE);
    // A month's rate: its interest over its balance-days, as an AER.
    const rateOf = (items) => {
      const used = earning(items);
      const balanceDays = sumOf(used, "balance");
      return balanceDays > 0 ? aer(sumOf(used, "amount") / balanceDays) : null;
    };

    const months = new Map();
    for (const payment of payments) {
      const key = new Date(payment.time).toISOString().slice(0, 7);
      const month = months.get(key) || { month: key, interest: 0, payments: [] };
      month.interest += payment.amount;
      month.payments.push(payment);
      months.set(key, month);
    }
    const monthly = [...months.values()].map(({ month, interest, payments: items }) => ({
      month,
      interest,
      days: items.length,
      averageBalance: items.length ? sumOf(items, "balance") / items.length : 0,
      rate: rateOf(items),
    }));

    const last = payments.at(-1);
    // The latest days' rates, then the average of those within 0.05% of their
    // median: the median skips odd days, the average evens out penny rounding.
    const latest = earning(payments).slice(-RATE_SAMPLE_DAYS).map((item) => aer(item.amount / item.balance));
    const middle = median(latest);
    const agreeing = latest.filter((rate) => Math.abs(rate - middle) <= RATE_AGREEMENT);
    const currentRate = agreeing.length ? agreeing.reduce((total, rate) => total + rate, 0) / agreeing.length : null;
    const since = (time) => sumOf(payments.filter((item) => item.time >= time), "amount");
    const taxYear = taxYearStart(now);
    return {
      balance,
      interestTotal: sumOf(payments, "amount"),
      interestTaxYear: since(taxYear),
      taxYearStart: new Date(taxYear).toISOString().slice(0, 10),
      interestLast30: since(now - 30 * DAY_MS),
      interestLast12Months: since(now - 365 * DAY_MS),
      firstInterest: payments[0]?.time ?? null,
      lastInterest: last?.time ?? null,
      lastPayment: last?.amount ?? null,
      currentRate,
      dailyRate: currentRate == null ? null : Math.pow(1 + currentRate, 1 / 365) - 1,
      rateSampleDays: agreeing.length,
      monthly,
    };
  }

  // Value history --------------------------------------------------------------

  const isoDay = (time) => new Date(time).toISOString().slice(0, 10);

  // Walks a sorted date/price series forward, returning the last price on or
  // before each (increasing) date asked for.
  function cursor(dates = [], prices = []) {
    let index = -1;
    return (date) => {
      while (index + 1 < dates.length && dates[index + 1] <= date) index += 1;
      return index >= 0 ? prices[index] : null;
    };
  }

  // The Trading 212 account's value (cash + shares at each day's close, in GBP)
  // and the money paid in, for every day from the first transaction to `now`.
  // `history.series` items: { symbol, tickers, currency, splits, dates, prices },
  // with closes split-adjusted. Share counts are put on the same basis using the
  // split dates (tickers in SPLITS are already adjusted by prepare). A ticker
  // with no price for a day uses its latest trade price, and is listed in
  // `approximate`.
  function valueHistory(rows, history = {}, { now = Date.now(), currentValue = null } = {}) {
    if (!rows.length) return { dates: [], values: [], paidIn: [], holdings: [], invested: [], estimated: [], approximate: [] };
    const bySymbol = new Map();
    for (const item of history.series || []) {
      for (const ticker of item.tickers || []) bySymbol.set(ticker, item);
      if (item.symbol === "GBPUSD=X") bySymbol.set("=FX", item);
    }
    const fxItem = bySymbol.get("=FX");
    const fx = cursor(fxItem?.dates, fxItem?.prices);

    const holdings = new Map();
    const holding = (ticker) => {
      if (!holdings.has(ticker)) {
        const item = bySymbol.get(ticker);
        const splits = SPLITS[ticker] ? [] : (item?.splits || []);
        // Yahoo gives pence as "GBp", so check that before upper-casing.
        const raw = String(item?.currency || "");
        const currency = raw.toUpperCase();
        const scale = raw === "GBp" || currency === "GBX" ? 0.01 : currency === "GBP" ? 1 : currency === "USD" ? "fx" : null;
        holdings.set(ticker, {
          ticker,
          shares: 0,
          tradePrice: null,
          price: item && scale != null ? cursor(item.dates, item.prices) : () => null,
          scale,
          factor: (date) => splits.reduce((product, split) => split.date > date ? product * split.ratio : product, 1),
        });
      }
      return holdings.get(ticker);
    };

    const dates = [];
    const values = [];
    const paidIn = [];
    // Shares alone: their value, and the money put into them (buys less sales).
    const holdingsValues = [];
    const invested = [];
    let putIn = 0;
    const estimated = [];
    const approximate = new Set();
    let cash = 0;
    let deposited = 0;
    let index = 0;
    const end = isoDay(now);
    for (let day = isoDay(rows[0].time); day <= end; day = isoDay(Date.parse(`${day}T12:00:00Z`) + 86400000)) {
      while (index < rows.length && isoDay(rows[index].time) <= day) {
        const row = rows[index];
        cash += cashEffect(row);
        if (row.kind === "deposit" || row.kind === "withdrawal") deposited += row.total;
        if (row.kind === "buy") putIn += row.total;
        if (row.kind === "sell") putIn -= row.total;
        if ((row.kind === "buy" || row.kind === "sell") && row.ticker && row.shares > 0) {
          const h = holding(row.ticker);
          const shares = row.shares * h.factor(isoDay(row.time));
          h.shares = Math.max(0, h.shares + (row.kind === "buy" ? shares : -shares));
          if (h.shares < EPSILON_SHARES) h.shares = 0;
          if (shares > 0) h.tradePrice = row.total / shares;
        }
        index += 1;
      }
      const rate = fx(day);
      let value = cash;
      let guessed = false;
      for (const h of holdings.values()) {
        const close = h.price(day);
        if (!h.shares) continue;
        const perPound = h.scale === "fx" ? (rate ? 1 / rate : null) : h.scale;
        if (close != null && perPound != null) {
          value += h.shares * close * perPound;
        } else if (h.tradePrice != null) {
          value += h.shares * h.tradePrice;
          approximate.add(h.ticker);
          guessed = true;
        }
      }
      dates.push(day);
      values.push(value);
      paidIn.push(deposited);
      holdingsValues.push(value - cash);
      invested.push(putIn);
      estimated.push(guessed);
    }
    if (Number.isFinite(currentValue) && values.length) values[values.length - 1] = currentValue;
    return { dates, values, paidIn, holdings: holdingsValues, invested, estimated, approximate: [...approximate].sort() };
  }

  // Gain over a slice of the history: change in value less money paid in, as a
  // percentage of the starting value plus time-weighted new money (Modified Dietz).
  // `history` may be any { dates, values, paidIn } — e.g. shares alone with
  // `paidIn` set to the money put into shares.
  function periodReturn(history, from) {
    const { dates, values, paidIn } = history;
    if (!dates.length) return null;
    let start = dates.findIndex((date) => date >= from);
    if (start < 0) start = dates.length - 1;
    const last = dates.length - 1;
    const flows = paidIn[last] - paidIn[start];
    const gain = values[last] - values[start] - flows;
    const span = Math.max(1, last - start);
    let weighted = 0;
    for (let i = start + 1; i <= last; i += 1) weighted += (paidIn[i] - paidIn[i - 1]) * (last - i) / span;
    const base = values[start] + weighted;
    return { start, gain, pct: base > 1 ? gain / base : null, flows };
  }

  // Model --------------------------------------------------------------------

  function build({ transactions = [], imports = [], settings = {}, crypto = {}, market = null, live = null, overrides = new Map(), pieTickers = {}, now = Date.now() }) {
    const benchmarkTicker = settings.benchmark_ticker || "VUAG";
    const benchmarkSymbol = settings.benchmark_symbol || "VUAG.L";
    const benchmarkNow = lastPrice(market, benchmarkSymbol);
    const linked = linkedWindow(settings);
    const rows = prepare(transactions, pieTickers);
    const context = { market, live, overrides, now, benchmarkTicker, benchmarkSymbol, benchmarkNow };
    const positions = buildPositions(rows, { linked, market, benchmarkSymbol, benchmarkTicker })
      .map((p) => finalisePosition(p, context));
    const open = positions.filter((p) => p.open);
    const cryptoPart = cryptoModel(crypto, { market, benchmarkSymbol });

    const sum = (items, key) => items.reduce((total, item) => total + (Number(item[key]) || 0), 0);
    const ofKind = (kind) => rows.filter((row) => row.kind === kind);
    const interest = sum(ofKind("interest"), "total");
    const adjustments = sum(ofKind("adjustment"), "total");
    const untickeredDividends = sum(ofKind("dividend").filter((row) => !row.ticker), "total");
    const income = interest + adjustments + untickeredDividends;
    const deposits = sum(ofKind("deposit"), "total");
    const withdrawals = sum(ofKind("withdrawal"), "total");
    const netDeposits = deposits + withdrawals;
    const incomeFlows = rows.filter((row) => ["interest", "adjustment"].includes(row.kind) || (row.kind === "dividend" && !row.ticker))
      .map((row) => ({ time: row.time, amount: row.total }));

    const stockRealised = sum(positions, "realisedNet");
    const dividends = sum(positions, "dividends");
    const unrealised = sum(open, "unrealised");
    const realised = stockRealised + dividends + income + cryptoPart.realised;
    const totalGain = realised + unrealised;
    const holdingsValue = sum(open, "marketValue");
    const holdingsCost = sum(open, "continuityCost");

    // Cash in the Trading 212 account implied by the imported history.
    const cashPart = cashModel(rows, now);
    const cash = cashPart.balance;
    const otherCash = sum(ofKind("other"), "total");
    const cashMethodGain = cash + holdingsValue - netDeposits;

    const benchmarkReady = Number.isFinite(benchmarkNow);
    const positionBenchmark = positions.reduce((total, p) => total + (p.benchmarkTotal || 0), 0);
    const allFlows = [...positions.flatMap((p) => p.flows), ...incomeFlows, ...cryptoPart.flows];
    const allBenchmarkFlows = [...positions.flatMap((p) => p.benchmarkFlows), ...incomeFlows, ...cryptoPart.benchmarkFlows];
    const allTimeCapital = netDeposits + cryptoPart.capital;
    const allTimeBenchmarkGain = benchmarkReady ? positionBenchmark + income + cryptoPart.benchmark : null;

    const currentLots = open.flatMap((p) => p.lots);
    const currentFlows = [...currentLots.map((lot) => ({ time: lot.time, amount: -lot.amount })), { time: now, amount: holdingsValue }];
    const currentBenchmarkValue = benchmarkReady
      ? open.reduce((total, p) => total + (p.ticker === benchmarkTicker ? (p.marketValue || 0) : p.lots.reduce((s, lot) => s + lot.units * benchmarkNow, 0)), 0)
      : null;
    const currentBenchmarkFlows = benchmarkReady
      ? [...currentLots.map((lot) => ({ time: lot.time, amount: -lot.amount })), { time: now, amount: currentBenchmarkValue }]
      : [];

    const views = {
      all: {
        gain: totalGain,
        realised,
        unrealised,
        capital: allTimeCapital,
        returnPct: allTimeCapital > 0 ? totalGain / allTimeCapital : null,
        annualised: xirr(allFlows),
        benchmarkGain: allTimeBenchmarkGain,
        benchmarkReturnPct: allTimeCapital > 0 && allTimeBenchmarkGain != null ? allTimeBenchmarkGain / allTimeCapital : null,
        benchmarkAnnualised: benchmarkReady ? xirr(allBenchmarkFlows) : null,
      },
      current: {
        gain: unrealised,
        value: holdingsValue,
        capital: holdingsCost,
        returnPct: holdingsCost > 0 ? unrealised / holdingsCost : null,
        annualised: xirr(currentFlows),
        benchmarkGain: currentBenchmarkValue == null ? null : currentBenchmarkValue - holdingsCost,
        benchmarkReturnPct: currentBenchmarkValue != null && holdingsCost > 0 ? (currentBenchmarkValue - holdingsCost) / holdingsCost : null,
        benchmarkAnnualised: benchmarkReady ? xirr(currentBenchmarkFlows) : null,
      },
    };

    const checks = buildChecks({ positions, open, live, cash, otherCash, cashMethodGain, stockGain: stockRealised + dividends + income + unrealised, imports, now });

    return {
      rows,
      positions,
      open,
      crypto: cryptoPart,
      breakdown: { stockRealised, dividends, interest, adjustments, untickeredDividends, crypto: cryptoPart.realised, unrealised },
      realised,
      unrealised,
      totalGain,
      holdingsValue,
      holdingsCost,
      cash,
      cashDetail: cashPart,
      netDeposits,
      deposits,
      withdrawals,
      fees: sum(positions, "fees"),
      views,
      checks,
      coverage: coverage(imports, now),
      benchmarkNow,
    };
  }

  function buildChecks({ positions, open, live, cash, otherCash, cashMethodGain, stockGain, imports, now }) {
    const checks = [];
    checks.push({
      id: "ledger",
      label: "Profit adds up",
      ok: Math.abs(cashMethodGain - stockGain) < 1,
      detail: Math.abs(cashMethodGain - stockGain) < 1
        ? "Every investment's profit matches the money that moved in and out."
        : `Position results differ from cash movements by £${Math.abs(cashMethodGain - stockGain).toFixed(2)}.`,
    });
    const unsupported = positions.filter((p) => p.missingHistory);
    if (unsupported.length) {
      checks.push({ id: "history", label: "Complete trade history", ok: false, detail: `Sales without matching purchases: ${unsupported.map((p) => p.ticker).join(", ")}.` });
    }
    if (live?.positions) {
      const mismatches = [];
      const liveTickers = new Set(live.positions.map((item) => item.ticker));
      for (const item of live.positions) {
        const ours = open.find((p) => p.ticker === item.ticker)?.shares || 0;
        if (Math.abs(ours - item.quantity) > Math.max(1e-4, item.quantity * 1e-6)) mismatches.push(`${item.ticker} ${ours.toFixed(4)} vs ${item.quantity.toFixed(4)}`);
      }
      for (const p of open) if (!liveTickers.has(p.ticker)) mismatches.push(`${p.ticker} ${p.shares.toFixed(4)} vs 0`);
      checks.push({
        id: "holdings",
        label: "Shares match Trading 212",
        ok: !mismatches.length,
        detail: mismatches.length ? `Share counts differ: ${mismatches.join("; ")}.` : "Share counts match your live account.",
      });
    }
    if (live?.summary && Number.isFinite(live.summary.cash)) {
      const gap = live.summary.cash - cash;
      checks.push({
        id: "cash",
        label: "Cash matches Trading 212",
        ok: Math.abs(gap) < 1,
        detail: Math.abs(gap) < 1
          ? `£${live.summary.cash.toFixed(2)} uninvested cash, matching your history.`
          : `Trading 212 shows £${live.summary.cash.toFixed(2)}; your history adds up to £${cash.toFixed(2)}.`,
      });
    }
    if (Math.abs(otherCash) > 0.004) {
      checks.push({ id: "other", label: "Unclassified activity", ok: false, detail: `£${otherCash.toFixed(2)} of activity has an action type the dashboard does not price.` });
    }
    const info = coverage(imports, now);
    if (info) {
      checks.push({
        id: "coverage",
        label: "History up to date",
        ok: !info.gaps.length && !info.staleFrom,
        detail: info.gaps.length
          ? `Missing history: ${info.gaps.map((gap) => `${gap.start} to ${gap.end}`).join(", ")}.`
          : info.staleFrom ? `History runs to ${info.end}. Sync to pull in newer activity.` : `Complete from ${info.start} to ${info.end}.`,
      });
    }
    return checks;
  }

  const api = { build, cashModel, taxYearStart, valueHistory, periodReturn, classify, prepare, splitFactor, xirr, coverage, priceOnOrBefore, lastPrice, peakCapital, gbpPerUnit, tradeLinks, switchResult, tradeKey };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.RebeloPortfolio = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
