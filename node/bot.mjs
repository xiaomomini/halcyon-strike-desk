import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import process from 'node:process';

const env = process.env;
const boolEnv = (v) => v === '1' || String(v ?? '').toLowerCase() === 'true';
const numEnv = (v, d) => {
  if (v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

const CT_API_KEY = env.CT_API_KEY || '';
const PREDICTED_API_URL = (env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const RACE_COMMIT8 = String(env.RACE_COMMIT8 || '').trim().toLowerCase();
const STATE_DIR = env.STATE_DIR || './state';
const TICK_SEC = numEnv(env.TICK_SEC, 30);
const ONCE = boolEnv(env.ONCE);
const DRY_RUN = boolEnv(env.DRY_RUN);
const SELF_TEST = boolEnv(env.SELF_TEST);
const RACE_END = env.RACE_END || '2027-01-04T21:30:00Z';
const raceEnd = Date.parse(RACE_END);
const TARGET_MULT = numEnv(env.TARGET_MULT, 2.0);
const STOP_LOSS = numEnv(env.STOP_LOSS, 0.45);
const MAX_EQUITY_FRAC = numEnv(env.MAX_EQUITY_FRAC, 0.90);
const FIRST_SLICE = numEnv(env.FIRST_SLICE, 0.12);
const ADD_SLICE = numEnv(env.ADD_SLICE, 0.20);
const MAX_ADDS = numEnv(env.MAX_ADDS, 4);
const MIN_PREM = numEnv(env.MIN_PREM, 0.15);
const MAX_PREM = numEnv(env.MAX_PREM, 0.80);
const NO_NEW_AFTER_UTC = env.NO_NEW_AFTER_UTC || '20:45';
const FLATTEN_AT_UTC = env.FLATTEN_AT_UTC || '20:55';
const WATCH = (env.WATCH || 'SPY,QQQ').split(',').map((s) => s.trim()).filter(Boolean);

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function log(line) {
  process.stdout.write(`[${new Date().toISOString()}] ${line}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function num(x) {
  if (x === null || x === undefined) return null;
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  const s = String(x).trim();
  if (s === '' || s === '--') return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function occSym(und, yymmdd, type, strikeNum) {
  return `${und}${yymmdd}${type}${String(Math.round(strikeNum * 1000)).padStart(8, '0')}`;
}

const nyDateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
function nyDate(nowMs) {
  return nyDateFormatter.format(new Date(nowMs));
}

const nyMdFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  month: 'short',
  day: 'numeric',
});
function nyMonthDay(nowMs) {
  const parts = nyMdFormatter.formatToParts(new Date(nowMs));
  const mon = parts.find((p) => p.type === 'month')?.value || '';
  const day = Number(parts.find((p) => p.type === 'day')?.value);
  return { mon, day };
}

function utcHHMM(nowMs) {
  return new Date(nowMs).toISOString().slice(11, 16);
}

const nyWeekdayFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
});
function isWeekdayNY(nowMs) {
  const wd = nyWeekdayFormatter.format(new Date(nowMs));
  return wd !== 'Sat' && wd !== 'Sun';
}

const stateFile = path.join(STATE_DIR, 'state.json');
let state = defaultState();

function defaultState() {
  return {
    seq: 0,
    day: '',
    doneDay: '',
    adds: 0,
    lastBuyAsk: null,
    dayStartEquity: null,
    spotHistory: [],
  };
}

function loadState() {
  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    const obj = JSON.parse(raw);
    const d = defaultState();
    const seq = Number(obj?.seq);
    const adds = Number(obj?.adds);
    const lastBuyAsk = obj?.lastBuyAsk == null ? null : Number(obj.lastBuyAsk);
    const dayStartEquity = obj?.dayStartEquity == null ? null : Number(obj.dayStartEquity);
    return {
      seq: Number.isFinite(seq) ? seq : d.seq,
      day: typeof obj?.day === 'string' ? obj.day : d.day,
      doneDay: typeof obj?.doneDay === 'string' ? obj.doneDay : d.doneDay,
      adds: Number.isFinite(adds) ? adds : d.adds,
      lastBuyAsk: lastBuyAsk !== null && Number.isFinite(lastBuyAsk) ? lastBuyAsk : null,
      dayStartEquity: dayStartEquity !== null && Number.isFinite(dayStartEquity) ? dayStartEquity : null,
      spotHistory: Array.isArray(obj?.spotHistory) ? obj.spotHistory : [],
    };
  } catch {
    return defaultState();
  }
}

function saveState() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}

async function apiGet(apiPath) {
  const url = `${PREDICTED_API_URL}${apiPath}`;
  for (let attempt = 0; attempt <= 2; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${CT_API_KEY}`,
        },
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      if (attempt < 2) {
        await sleep(500);
        continue;
      }
      throw e;
    }

    if (res.status === 429 || res.status >= 500) {
      if (attempt < 2) {
        await sleep(500);
        continue;
      }
      throw new Error(`GET ${apiPath} HTTP ${res.status}`);
    }
    if (!res.ok) throw new Error(`GET ${apiPath} HTTP ${res.status}`);

    const text = await res.text();
    return JSON.parse(text);
  }
  throw new Error(`GET ${apiPath} failed`);
}

async function apiPost(apiPath, bodyObj) {
  const url = `${PREDICTED_API_URL}${apiPath}`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${CT_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let body = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    return { ok: false, status: 0, body: String(e?.message ?? e) };
  }
}

async function placeOrder({ symbol, side, qty, position_effect }) {
  state.seq = (Number(state.seq) || 0) + 1;
  const coid = `mf1.${RACE_COMMIT8}.${state.seq}`;
  saveState();

  if (DRY_RUN) {
    log(`WOULD ${side} ${qty} ${symbol} ${coid}`);
    return { ok: true, status: 0, body: null, dryRun: true };
  }

  const payload = {
    client_order_id: coid,
    symbol,
    asset_class: 'option',
    side,
    type: 'market',
    time_in_force: 'day',
    qty: String(qty),
    ...(side === 'sell' ? { position_effect: position_effect || 'close' } : {}),
  };
  const result = await apiPost('/v1/orders', payload);
  const bodyString = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
  log(`ORDER ${side} qty=${qty} ${symbol} coid=${coid} status=${result.status} ${bodyString}`);
  return result;
}

function parseOcc(sym) {
  const m = /^([A-Z]+)(\d{6})([CP])(\d{8})$/.exec(String(sym || ''));
  if (!m) return null;
  return {
    und: m[1],
    yymmdd: m[2],
    type: m[3],
    strike: Number(m[4]) / 1000,
  };
}

function htmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function chromeDump(url) {
  return new Promise((resolve, reject) => {
    execFile(
      env.CHROME_BIN || 'google-chrome',
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--dump-dom',
        '--virtual-time-budget=8000',
        `--user-agent=${UA}`,
        url,
      ],
      { timeout: 70000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        const m = /<pre[^>]*>([\s\S]*?)<\/pre>/i.exec(stdout || '');
        if (!m) {
          reject(new Error('Nasdaq fallback: no <pre> found'));
          return;
        }
        try {
          resolve(JSON.parse(htmlUnescape(m[1])));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

const chainCache = new Map();
async function chain(underlying) {
  const now = Date.now();
  const cached = chainCache.get(underlying);
  if (cached && now - cached.t < 45000) return cached.data;

  const url = `https://api.nasdaq.com/api/quote/${underlying}/option-chain?assetclass=etf&limit=500`;
  let parsed = null;
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': UA,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const text = await res.text();
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
  } catch {
    parsed = null;
  }

  if (!parsed) parsed = await chromeDump(url);

  const data = parsed?.data ?? parsed ?? {};
  const lastTrade = data?.lastTrade ?? parsed?.lastTrade ?? '';
  const m = /LAST TRADE:\s*\$([0-9][0-9,]*(?:\.[0-9]+)?)/i.exec(String(lastTrade));
  const spot = m ? num(m[1]) : null;
  const rows = Array.isArray(data?.table?.rows) ? data.table.rows : [];
  const result = { spot, rows };
  // Never cache an empty chain: a failed fetch must be retried on the next tick.
  if (rows.length > 0) chainCache.set(underlying, { t: Date.now(), data: result });
  return result;
}

function expiryMatches(expiryDate, md) {
  const m = /^([A-Za-z]{3})\s+(\d{1,2})$/.exec(String(expiryDate || '').trim());
  if (!m) return false;
  return m[1].toLowerCase() === String(md.mon).toLowerCase() && Number(m[2]) === md.day;
}

function quoteFor(chainData, sym) {
  const p = parseOcc(sym);
  if (!p || !chainData) return null;
  const yy = Number(p.yymmdd.slice(0, 2));
  const mm = Number(p.yymmdd.slice(2, 4));
  const dd = Number(p.yymmdd.slice(4, 6));
  const md = nyMonthDay(Date.UTC(2000 + yy, mm - 1, dd, 12));
  const rows = Array.isArray(chainData.rows) ? chainData.rows : [];
  const row = rows.find((r) => {
    if (!expiryMatches(r?.expiryDate, md)) return false;
    const st = num(r?.strike);
    return st !== null && Math.abs(st - p.strike) < 1e-6;
  });
  if (!row) return null;
  const isP = p.type === 'P';
  return {
    bid: num(isP ? row.pBid : row.cBid),
    ask: num(isP ? row.pAsk : row.cAsk),
    volume: num(isP ? row.pVolume : row.cVolume),
    oi: num(isP ? row.pOpeninterest : row.cOpeninterest),
  };
}

const instrumentCache = new Map();
async function instrumentOk(sym, nowMs) {
  const cached = instrumentCache.get(sym);
  if (cached && nowMs - cached.t < 300000) return cached.ok;
  const p = parseOcc(sym);
  if (!p) return false;
  let ok = false;
  try {
    const resp = await apiGet(`/v1/instruments/${encodeURIComponent(sym)}`);
    const inst = resp?.instrument ?? resp?.data ?? resp;
    const optionType = p.type === 'C' ? 'call' : 'put';
    ok = Boolean(
      inst &&
        inst.asset_class === 'option' &&
        inst.tradable === true &&
        inst.close_only === false &&
        inst.option_type === optionType &&
        String(inst.multiplier) === '100' &&
        String(inst.qty_increment) === '1' &&
        String(inst.price_increment) === '0.01' &&
        inst.expiration === nyDate(nowMs),
    );
  } catch {
    ok = false;
  }
  instrumentCache.set(sym, { t: nowMs, ok });
  return ok;
}

function recordSpot(now, und, spot) {
  const cutoff40 = now - 40 * 60 * 1000;
  const hist = Array.isArray(state.spotHistory) ? state.spotHistory : [];
  state.spotHistory = hist.filter(
    (e) => e && Number.isFinite(Number(e.t)) && Number(e.t) >= cutoff40,
  );
  state.spotHistory.push({ t: now, sym: und, spot });
  if (state.spotHistory.length > 200) state.spotHistory = state.spotHistory.slice(-200);
  saveState();
}

async function pickCandidate(now) {
  const yymmdd = nyDate(now).slice(2).replace(/-/g, '');
  const md = nyMonthDay(now);

  for (const und of WATCH) {
    let ch;
    try {
      ch = await chain(und);
    } catch (e) {
      log(`chain ${und} error: ${e?.message ?? e}`);
      continue;
    }
    const spot = num(ch?.spot);
    if (spot === null || spot <= 0) continue;

    const hist = Array.isArray(state.spotHistory) ? state.spotHistory : [];
    const cutoff30 = now - 30 * 60 * 1000;
    const prior = hist
      .filter(
        (e) =>
          e &&
          e.sym === und &&
          Number.isFinite(Number(e.t)) &&
          Number(e.t) >= cutoff30 &&
          Number(e.t) <= now,
      )
      .map((e) => ({ t: Number(e.t), spot: num(e.spot) }))
      .filter((e) => e.spot !== null)
      .sort((a, b) => a.t - b.t);
    const spot30 = prior.length ? prior[0].spot : null;

    recordSpot(now, und, spot);

    const dir = spot30 !== null && spot < spot30 ? 'P' : 'C';
    const targetStrike = dir === 'C' ? spot * 1.015 : spot * 0.985;
    const rows = Array.isArray(ch?.rows) ? ch.rows : [];
    let bestRow = null;
    let bestDiff = Infinity;
    for (const row of rows) {
      if (!expiryMatches(row?.expiryDate, md)) continue;
      const st = num(row?.strike);
      if (st === null) continue;
      const diff = Math.abs(st - targetStrike);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestRow = row;
      }
    }
    if (!bestRow) continue;
    const strike = num(bestRow.strike);
    if (strike === null) continue;

    const sym = occSym(und, yymmdd, dir, strike);
    let instOk = false;
    try {
      instOk = await instrumentOk(sym, now);
    } catch {
      instOk = false;
    }
    if (!instOk) continue;

    const q = quoteFor(ch, sym);
    if (!q) continue;
    const ask = q.ask;
    const bid = q.bid;
    if (ask === null || bid === null || ask <= 0 || bid <= 0) continue;
    if (ask < MIN_PREM || ask > MAX_PREM) continue;
    const spread = ask - bid;
    const mid = (ask + bid) / 2;
    if (!(spread <= 0.10 || spread <= 0.10 * mid)) continue;

    return { sym, ask, bid, spreadOk: spread <= 0.05 * mid, und };
  }
  return null;
}

function positionValue(p) {
  return p ? Number(p.qty) * Number(p.avg_cost) * 100 : 0;
}

function sellReason(bid, avg, hhmm, nowMs, raceEndMs) {
  if (bid >= avg * TARGET_MULT) return 'target';
  if (bid <= avg * STOP_LOSS) return 'stop';
  if (hhmm >= FLATTEN_AT_UTC) return 'flatten';
  if (nowMs >= raceEndMs) return 'race-end';
  return null;
}

async function runTick(now) {
  const account = await apiGet('/v1/account');
  const positionsResp = await apiGet('/v1/positions');
  const equity = Number(account?.equity);
  const cash = Number(account?.cash);
  const items = Array.isArray(positionsResp)
    ? positionsResp
    : Array.isArray(positionsResp?.items)
      ? positionsResp.items
      : [];
  const pos =
    items.find((p) => p && p.asset_class === 'option' && Number(p.qty) > 0) || null;

  const today = new Date(now).toISOString().slice(0, 10);
  if (state.day !== today) {
    state.day = today;
    state.adds = 0;
    state.lastBuyAsk = null;
    state.dayStartEquity = Number.isFinite(equity) ? equity : null;
    state.doneDay = state.doneDay === today ? state.doneDay : '';
    saveState();
  }

  const hhmm = utcHHMM(now);
  const weekday = isWeekdayNY(now);
  const inSession = weekday && hhmm >= '14:30' && hhmm <= '20:58';
  const entryWindow =
    weekday && hhmm >= '14:30' && hhmm < NO_NEW_AFTER_UTC && now < raceEnd;

  let bid = null;
  let action = 'none';
  let sold = false;
  let posChain = null;

  if (pos && inSession) {
    const p = parseOcc(pos.symbol);
    if (p) {
      try {
        posChain = await chain(p.und);
      } catch {
        posChain = null;
      }
    }
    const q = posChain ? quoteFor(posChain, pos.symbol) : null;
    const mark = num(pos.mark_price);
    bid = q?.bid ?? (mark !== null && mark > 0 ? mark : null);
    const avg = num(pos.avg_cost);
    const held = Math.floor(Number(pos.qty));
    if (bid !== null && avg !== null && avg > 0 && Number.isFinite(held) && held >= 1) {
      const reason = sellReason(bid, avg, hhmm, now, raceEnd);
      if (reason) {
        await placeOrder({
          symbol: pos.symbol,
          side: 'sell',
          qty: held,
          position_effect: 'close',
        });
        log(`SELL ${reason} bid=${bid} avg=${avg} qty=${held}`);
        state.doneDay = today;
        saveState();
        sold = true;
        action = `sell:${reason}`;
      }
    }
  }

  if (!pos && !sold && state.doneDay !== today && entryWindow) {
    const c = await pickCandidate(now);
    if (c) {
      const rawNotional = state.adds === 0 ? equity * FIRST_SLICE : equity * ADD_SLICE;
      const notional = Math.min(
        rawNotional,
        equity * 0.24,
        cash * 0.95,
        equity * MAX_EQUITY_FRAC - positionValue(null),
      );
      const qty = Math.floor(notional / (c.ask * 100));
      if (qty >= 1) {
        await placeOrder({ symbol: c.sym, side: 'buy', qty });
        state.adds = 1;
        state.lastBuyAsk = c.ask;
        saveState();
        action = `buy:${qty}:${c.sym}`;
      }
    }
  }

  if (
    pos &&
    !sold &&
    state.adds > 0 &&
    state.adds < MAX_ADDS &&
    state.doneDay !== today &&
    entryWindow
  ) {
    const posVal = Number(pos.qty) * Number(pos.avg_cost) * 100;
    if (!posChain) {
      const p = parseOcc(pos.symbol);
      if (p) {
        try {
          posChain = await chain(p.und);
        } catch {
          posChain = null;
        }
      }
    }
    const c = posChain ? quoteFor(posChain, pos.symbol) : null;
    if (
      c &&
      c.ask !== null &&
      c.ask > 0 &&
      state.lastBuyAsk !== null &&
      c.ask <= state.lastBuyAsk * 1.10 &&
      posVal < equity * MAX_EQUITY_FRAC
    ) {
      const notional = Math.min(
        equity * ADD_SLICE,
        equity * 0.24,
        cash * 0.95,
        equity * MAX_EQUITY_FRAC - posVal,
      );
      const qty = Math.floor(notional / (c.ask * 100));
      if (qty >= 1) {
        await placeOrder({ symbol: pos.symbol, side: 'buy', qty });
        state.adds += 1;
        state.lastBuyAsk = c.ask;
        saveState();
        action = `add:${qty}:${pos.symbol}`;
      }
    }
  }

  log(
    `tick equity=${equity} cash=${cash} pos=${pos ? `${pos.symbol} x${pos.qty}` : 'flat'} bid=${bid} action=${action}`,
  );
}

function approxEqual(a, b, tol = 1e-9) {
  return Math.abs(a - b) <= tol;
}

function selfTest() {
  const report = (name, ok, detail = '') => {
    process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` ${detail}` : ''}\n`);
  };

  const equity = 100000;
  const ask = 0.35;
  const bid = 0.34;
  const testRaceEnd = Date.parse('2027-01-04T21:30:00Z');

  const firstNotional = Math.min(equity * FIRST_SLICE, equity * 0.24, equity * MAX_EQUITY_FRAC);
  const firstQty = Math.floor(firstNotional / (ask * 100));
  report('firstQty', firstQty === 342, `got=${firstQty} expected=342`);

  const target = ask * TARGET_MULT;
  const stop = ask * STOP_LOSS;
  report('target', approxEqual(target, 0.70), `got=${target} expected=0.70`);
  report('stop', approxEqual(stop, 0.1575), `got=${stop} expected=0.1575`);

  const rTarget = sellReason(0.70, ask, '14:30', 0, testRaceEnd);
  report('sellTarget', rTarget === 'target', `got=${rTarget}`);

  const rStop = sellReason(0.15, ask, '14:30', 0, testRaceEnd);
  report('sellStop', rStop === 'stop', `got=${rStop}`);

  const testNow = Date.parse('2027-01-04T20:56:00Z');
  const hhmm = utcHHMM(testNow);
  const rFlatten = sellReason(0.20, ask, hhmm, testNow, testRaceEnd);
  report('sellFlatten', hhmm === '20:56' && rFlatten === 'flatten', `utc=${hhmm} got=${rFlatten}`);

  let posVal = 0;
  let addsOk = true;
  for (let i = 0; i < 4; i++) {
    const notional = Math.min(
      equity * ADD_SLICE,
      equity * 0.24,
      equity * MAX_EQUITY_FRAC - posVal,
    );
    const qty = Math.floor(notional / (ask * 100));
    const val = qty * ask * 100;
    if (val > equity * 0.24 + 1e-9) addsOk = false;
    posVal += val;
  }
  if (posVal > equity * MAX_EQUITY_FRAC + 1e-9) addsOk = false;
  report(
    'adds',
    addsOk,
    `each<=${equity * 0.24} total=${posVal}<=${equity * MAX_EQUITY_FRAC}`,
  );
}

async function main() {
  if (SELF_TEST) {
    selfTest();
    return;
  }

  if (!CT_API_KEY || !/^[0-9a-f]{8}$/.test(RACE_COMMIT8)) {
    console.error('error: CT_API_KEY and 8-hex RACE_COMMIT8 are required');
    process.exitCode = 1;
    return;
  }

  state = loadState();

  let maxSeen = 0;
  try {
    const ordersResp = await apiGet('/v1/orders?status=all&limit=200');
    const items = Array.isArray(ordersResp)
      ? ordersResp
      : Array.isArray(ordersResp?.items)
        ? ordersResp.items
        : [];
    for (const it of items) {
      const cid = it?.client_order_id;
      if (typeof cid !== 'string') continue;
      const m = /^mf1\.[0-9a-f]{8}\.(\d+)$/.exec(cid);
      if (!m) continue;
      const n = Number(m[1]);
      if (Number.isFinite(n)) maxSeen = Math.max(maxSeen, n);
    }
  } catch (e) {
    log(`startup orders scan failed: ${e?.message ?? e}`);
  }

  state.seq = Math.max(Number(state.seq) || 0, maxSeen, 100);
  saveState();
  log(
    `starting Halcyon Strike Desk commit8=${RACE_COMMIT8} seq=${state.seq} equity=${state.dayStartEquity ?? 'n/a'}`,
  );

  while (true) {
    const now = Date.now();
    try {
      await runTick(now);
    } catch (e) {
      log(`tick error: ${e?.message ?? e}`);
    }
    if (ONCE) break;
    if (now >= raceEnd) {
      log('race window ended');
      break;
    }
    await sleep(TICK_SEC * 1000);
  }
}

main().catch((e) => {
  log(`fatal: ${e?.stack ?? e}`);
  process.exitCode = 1;
});
