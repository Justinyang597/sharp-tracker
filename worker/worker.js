// Cloudflare Worker for Sharp Tracker:
//   1. Refresh button relay: POST / starts the "Update sharp tracker" GitHub workflow
//      (skipped if one is running or started in the last 90 seconds).
//   2. Telegram channel alerts: every 3 minutes, checks Action Network. Plays that newly reach
//      ALERT_MOVES (8) sharp moves before their game go out as one post grouped by day, and a
//      pinned board lists every upcoming 8+ play in start-time order (edited in place).
//   3. Daily login check: starts the "Check Action Network login" GitHub workflow.
//
//   4. Filtered feeds: up to two more channels that only get plays matching their own sports and
//      minimum moves (e.g. NCAAF 13+ and NCAAF 11+). Set them with buttons in a private chat with
//      the bot (/settings).
//
// Settings → Variables and Secrets:
//   GH_TOKEN            secret  fine-grained GitHub token: sharp-tracker only, "Actions: Read and write"
//   AN_TOKEN            secret  value of the AN_SESSION_TOKEN_V1 cookie (same as the GitHub secret)
//   TELEGRAM_BOT_TOKEN  secret  from @BotFather
//   TELEGRAM_CHAT_ID    text    the channel: "@yourchannel" (public) or its -100... id (private)
//   FEED_CHAT_ID        text    the filtered-feed channel (same format); optional
//   FEED2_CHAT_ID       text    a second filtered-feed channel with its own settings; optional
//   TELEGRAM_ADMIN_ID   text    Telegram user ids allowed to change the filter, comma-separated (the bot tells each person theirs)
// Bindings → KV namespace:  variable name ALERTS
// Settings → Triggers → Cron Triggers (all four):
//   */3 * * * *     football (NFL, NCAAF)
//   1-59/3 * * * *  NBA, NHL, MLB
//   2-59/3 * * * *  college basketball
//   0 15 * * *      daily login check
// The sports are split across three timers so each run stays within the free plan's CPU limit.

const REPO = 'Justinyang597/sharp-tracker';
const WORKFLOW = 'update.yml';
const CHECK_WORKFLOW = 'check-token.yml';
const SITE_ORIGIN = 'https://justinyang597.github.io';
const SITE_URL = 'https://justinyang597.github.io/sharp-tracker/';
const MIN_GAP_MS = 90 * 1000;
const ALERT_MOVES = 8;
const WORKER_URL = 'https://sharp-tracker-refresh.justinyaang.workers.dev';
const VERSION = 'feed-3'; // shown on /status, to confirm which code is deployed

const GROUPS = {
  '*/3 * * * *': { name: 'football', leagues: ['nfl', 'ncaaf'] },
  '1-59/3 * * * *': { name: 'pro', leagues: ['nba', 'nhl', 'mlb'] },
  '2-59/3 * * * *': { name: 'ncaab', leagues: ['ncaab'] },
};
const DAILY_CRON = '0 15 * * *';

const LEAGUE_NAME = { mlb: 'MLB', nfl: 'NFL', ncaaf: 'NCAAF', nba: 'NBA', nhl: 'NHL', ncaab: 'NCAAB' };
const MARKET_NAME = { spread: 'Spread', total: 'Total', moneyline: 'Moneyline' };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';

// ---------- GitHub ----------
const cors = {
  'Access-Control-Allow-Origin': SITE_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const reply = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

async function gh(env, path, init = {}) {
  return fetch(`https://api.github.com/repos/${REPO}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'sharp-tracker-refresh',
      ...(init.headers || {}),
    },
  });
}
const dispatch = (env, workflow, inputs) =>
  gh(env, `/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(inputs ? { ref: 'main', inputs } : { ref: 'main' }),
  });

// Starts a full update unless one is going or one started within minGapMs. Returns [status, body].
async function startUpdate(env, minGapMs) {
  if (!env.GH_TOKEN) return [500, { state: 'error', message: 'GH_TOKEN is not set' }];
  const runs = await gh(env, `/actions/workflows/${WORKFLOW}/runs?per_page=5`);
  if (!runs.ok) return [502, { state: 'error', message: `GitHub runs lookup failed (${runs.status})` }];
  const list = (await runs.json()).workflow_runs || [];
  if (list.some((r) => r.status === 'queued' || r.status === 'in_progress' || r.status === 'waiting')) {
    return [200, { state: 'running' }];
  }
  const last = list[0];
  if (last && Date.now() - Date.parse(last.created_at) < minGapMs) return [200, { state: 'running' }];
  const res = await dispatch(env, WORKFLOW);
  if (res.status !== 204) return [502, { state: 'error', message: `GitHub dispatch failed (${res.status})` }];
  return [202, { state: 'started' }];
}

// ---------- Telegram ----------
// Calls a Bot API method. Returns the parsed reply ({ ok, result, description, ... }).
async function tg(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { ok: false, description: 'not configured' };
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, ...payload }),
  });
  const j = await res.json().catch(() => ({ ok: false }));
  if (res.status === 429) {
    // Rate limited (a burst on a busy slate): wait as told, then try once more.
    await sleep(((j.parameters && j.parameters.retry_after) || 3) * 1000);
    return tg(env, method, payload);
  }
  if (!j.ok && !/not modified/.test(j.description || '')) console.log(`Telegram ${method} error`, res.status, j.description);
  return j;
}
const send = async (env, text) => (await tg(env, 'sendMessage', { text, parse_mode: 'HTML', disable_web_page_preview: true })).ok;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escHtml = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

const ET = 'America/New_York';
const etDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: ET }).format(d); // YYYY-MM-DD
const etTime = (d, zone) => new Intl.DateTimeFormat('en-US', { timeZone: ET, hour: 'numeric', minute: '2-digit', ...(zone ? { timeZoneName: 'short' } : {}) }).format(d);
// "TODAY · Fri, Nov 20", "TOMORROW · Sat, Nov 21", "SUNDAY · Nov 22"
function dayHeader(day, now) {
  const [y, m, d] = day.split('-').map(Number);
  const at = Date.UTC(y, m - 1, d);
  const fmt = (o) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...o }).format(at);
  if (day === etDate(new Date(now))) return `TODAY · ${fmt({ weekday: 'short', month: 'short', day: 'numeric' })}`;
  if (day === etDate(new Date(now + 864e5))) return `TOMORROW · ${fmt({ weekday: 'short', month: 'short', day: 'numeric' })}`;
  return `${fmt({ weekday: 'long' }).toUpperCase()} · ${fmt({ month: 'short', day: 'numeric' })}`;
}
function pickLabel(p) {
  if (p.m === 'total') return `${p.s === 'over' ? 'Over' : 'Under'}${p.line != null ? ' ' + p.line : ''}`;
  if (p.m === 'moneyline') return `${p.team} ML`;
  return `${p.team}${p.line != null ? ' ' + (p.line > 0 ? '+' : '') + p.line : ''}`;
}
// Two lines per play: when, sport and game; then the pick, odds and sharp moves.
function playLines(p) {
  const odds = p.odds == null ? '' : ` (${p.odds > 0 ? '+' : ''}${p.odds})`;
  const late = Date.parse(p.t) <= Date.now() ? ' <i>(starting now)</i>' : '';
  return `🕒 <b>${etTime(new Date(p.t))}</b>${late} · ${LEAGUE_NAME[p.lg] || p.lg.toUpperCase()} · ${escHtml(p.a)} @ ${escHtml(p.h)}\n` +
    `      <b>${escHtml(pickLabel(p))}</b>${odds} · 🔥 <b>${p.steam + p.rlm}</b> (${p.steam} steam / ${p.rlm} rev)`;
}
// Packs plays into messages grouped under day headers, earliest game first, each under
// Telegram's 4,096-character limit. A day that spills over repeats its header.
function messages(title, plays, now, footer) {
  const sorted = plays.slice().sort((a, b) => a.t.localeCompare(b.t) || a.id.localeCompare(b.id));
  const LIMIT = 3600;
  const out = [];
  let cur = title, day = null;
  for (const p of sorted) {
    const d = etDate(new Date(p.t));
    const line = playLines(p);
    if (cur.length + line.length + 60 > LIMIT && cur !== title) { out.push(cur); cur = title + ' <i>(cont.)</i>'; day = null; }
    if (d !== day) { cur += `\n\n<b>${dayHeader(d, now)}</b>`; day = d; }
    cur += '\n' + line;
  }
  out.push(cur + (footer ? '\n\n' + footer : ''));
  return out;
}
const FOOTER = `<a href="${SITE_URL}">Open tracker</a>`;

// The pinned board: every upcoming 8+ play across all sports, by day and start time.
// One message, edited in place. Needs the bot's "Edit messages of others" right to pin it.
async function updateBoard(env, now) {
  const all = [];
  for (const g of Object.values(GROUPS)) all.push(...JSON.parse((await env.ALERTS.get(`hot:${g.name}`)) || '[]'));
  const upcoming = all.filter((p) => Date.parse(p.t) > now);
  const title = `📋 <b>UPCOMING ${ALERT_MOVES}+ SHARP PLAYS</b>\n<i>Updated ${etTime(new Date(now), true)} · earliest first · new plays are posted below</i>`;
  // The board is a single message: if it overflows, show the earliest games and point to the site.
  const pages = upcoming.length ? messages(title, upcoming, now, FOOTER) : [`${title}\n\nNo upcoming plays at ${ALERT_MOVES}+ right now.\n\n${FOOTER}`];
  const text = pages.length > 1 ? `${pages[0]}\n\n…${upcoming.length} plays in all. See the rest on the ${FOOTER.replace('Open tracker', 'tracker')}.` : pages[0];

  const id = Number(await env.ALERTS.get('board_id')) || 0;
  if (id) {
    const r = await tg(env, 'editMessageText', { message_id: id, text, parse_mode: 'HTML', disable_web_page_preview: true });
    if (r.ok || /not modified/.test(r.description || '')) return;
    if (!/not found|can't be edited/.test(r.description || '')) return; // transient: try next time
  }
  // No board yet (or it was deleted): post a new one and pin it quietly.
  const r = await tg(env, 'sendMessage', { text, parse_mode: 'HTML', disable_web_page_preview: true });
  if (!r.ok) { await env.ALERTS.put('board_error', `post failed: ${r.description || 'unknown'}`); return; }
  await env.ALERTS.put('board_id', String(r.result.message_id));
  const pin = await tg(env, 'pinChatMessage', { message_id: r.result.message_id, disable_notification: true });
  await env.ALERTS.put('board_error', pin.ok ? '' : `posted but not pinned: ${pin.description || 'unknown'}`);
}

// ---------- Action Network ----------
class TokenError extends Error {}

const anHeaders = (env) => ({
  authorization: env.AN_TOKEN,
  accept: 'application/json',
  'user-agent': UA,
  origin: 'https://www.actionnetwork.com',
  referer: 'https://www.actionnetwork.com/',
});

async function an(env, league, params) {
  const res = await fetch(`https://api.actionnetwork.com/web/v2/scoreboard/proreport/${league}?bookIds=15&periods=event${params}`, {
    headers: anHeaders(env),
  });
  if (res.status === 401) throw new TokenError('Action Network rejected the login (401)');
  if (!res.ok) throw new Error(`${league}${params}: HTTP ${res.status}`);
  return res.json();
}

// Sharp money often lands right at tip-off, after the last check before the listed start time.
// Games Action Network still shows as not started count for this long past their listed start.
const LATE_GRACE_MS = 20 * 60 * 1000;

// Plays in one game that have ALERT_MOVES+ sharp moves and haven't started.
function hotPlays(league, game, now, minMoves = ALERT_MOVES) {
  const out = [];
  const pr = game.pro_report;
  if (!pr || game.status !== 'scheduled' || Date.parse(game.start_time) <= now - LATE_GRACE_MS) return out;
  const teams = game.teams || [];
  const away = teams.find((t) => t.id === game.away_team_id) || teams[0] || {};
  const home = teams.find((t) => t.id === game.home_team_id) || teams[1] || {};
  const book = ((game.markets || {})['15'] || {}).event || {};
  for (const m of ['spread', 'total', 'moneyline']) {
    for (const [side, sigs] of Object.entries(pr[m] || {})) {
      const s = (sigs || []).find((x) => x.signal_type === 'sharp_money');
      if (!s) continue;
      const steam = (s.meta && s.meta.steam_moves) || 0;
      const rlm = (s.meta && s.meta.reverse_line_moves) || 0;
      if (steam + rlm < minMoves) continue;
      const teamId = side === 'away' ? away.id : side === 'home' ? home.id : null;
      const o = (book[m] || []).find((x) => (m === 'total' ? x.side === side : x.side === side || (teamId && x.team_id === teamId)));
      out.push({
        id: `${league}-${game.id}-${m}-${side}`, lg: league, m, s: side, t: game.start_time,
        a: away.abbr, h: home.abbr, team: side === 'away' ? away.abbr : home.abbr,
        line: o ? o.value : null, odds: o ? o.odds : null, steam, rlm,
      });
    }
  }
  return out;
}

async function poll(env, group) {
  const now = Date.now();
  // The filtered feeds may want plays below 8 (they can go down to 5), so pull down to their lowest minimum.
  const feeds = [];
  for (const F of FEEDS) {
    const f = await getFeed(env, F);
    if (f.on && env[F.chat] && group.leagues.some((lg) => f.sports.includes(lg))) feeds.push([F, f]);
  }
  const pullMin = Math.min(ALERT_MOVES, ...feeds.map(([, f]) => f.min));
  const days = [etDate(new Date(now)), etDate(new Date(now + 864e5))].map((d) => d.replace(/-/g, ''));
  const plays = [];
  let seen = 0, withPro = 0;
  const errors = [];
  for (const lg of group.leagues) {
    // Football ignores dates and returns the current week; the rest go by date.
    const queries = lg === 'nfl' || lg === 'ncaaf' ? ['']
      : lg === 'ncaab' ? days.flatMap((d) => [`&date=${d}&division=D1&tournament=0`, `&date=${d}&division=D1&tournament=1`])
      : days.map((d) => `&date=${d}`);
    for (const q of queries) {
      try {
        const j = await an(env, lg, q);
        for (const g of j.games || []) {
          seen++;
          if (g.pro_report) withPro++;
          plays.push(...hotPlays(lg, g, now, pullMin));
        }
      } catch (e) {
        if (e instanceof TokenError) throw e;
        errors.push(String(e.message || e));
      }
    }
  }
  // With PRO most games have a pro_report (small-conference college games often don't, ~55%
  // on a busy NCAAB night); without PRO only a few free games do (~7%).
  // Low coverage alone isn't proof (some slates are mostly small schools): only treat it as a
  // login problem if the account endpoint also rejects us; otherwise carry on with what we have.
  if (seen >= 10 && withPro < seen * 0.25) {
    const account = await accountStatus(env);
    if (account === 401 || account === 403) throw new TokenError(`Only ${withPro} of ${seen} games had PRO data (not a PRO login)`);
  }

  // The same game can come back from two queries (e.g. a late game near midnight): keep one copy.
  const unique = [...new Map(plays.map((p) => [p.id, p])).values()];
  plays.length = 0;
  plays.push(...unique.filter((p) => p.steam + p.rlm >= ALERT_MOVES)); // the main channel: 8+

  // 0. The filtered feeds (each its own channel, its own memory of what it already posted).
  for (const [F, f] of feeds) await postFeed(env, group, F, f, unique, now);

  // 1. New plays (never posted before) go out as one post, grouped by day, earliest first.
  //    Remembered per group until two days after the game.
  const key = `alerted:${group.name}`;
  const alerted = JSON.parse((await env.ALERTS.get(key)) || '{}');
  let changed = false;
  for (const [id, until] of Object.entries(alerted)) if (until < now) { delete alerted[id]; changed = true; }
  const fresh = plays.filter((p) => !alerted[p.id]);
  let sent = 0;
  if (fresh.length) {
    const title = `🔥 <b>NEW ${ALERT_MOVES}+ SHARP ${fresh.length === 1 ? 'PLAY' : `PLAYS (${fresh.length})`}</b>`;
    for (const text of messages(title, fresh, now, FOOTER)) {
      if (!(await send(env, text))) break;
      await sleep(1100);
    }
    for (const p of fresh) alerted[p.id] = Date.parse(p.t) + 2 * 864e5;
    changed = true;
    sent = fresh.length;
  }
  if (changed) await env.ALERTS.put(key, JSON.stringify(alerted));

  // 2. The pinned board. Saved per group (KV allows ~1,000 writes a day on the free plan), so it's
  //    refreshed when this group's set of plays changes, and every 30 minutes for count changes.
  const hot = plays.map(({ id, lg, m, s, t, a, h, team, line, odds, steam, rlm }) => ({ id, lg, m, s, t, a, h, team, line, odds, steam, rlm }));
  const prevIds = JSON.parse((await env.ALERTS.get(`hot:${group.name}`)) || '[]').map((p) => p.id).sort().join();
  const idsChanged = prevIds !== hot.map((p) => p.id).sort().join();
  if (idsChanged || new Date(now).getUTCMinutes() % 30 < 3) {
    await env.ALERTS.put(`hot:${group.name}`, JSON.stringify(hot));
    await updateBoard(env, now);
  }

  // One-time hello so you know the channel is wired up; plus a once-an-hour status for checking.
  if (!(await env.ALERTS.get('hello'))) {
    if (await send(env, `✅ <b>Sharp Tracker alerts are live.</b>\nNew plays that reach ${ALERT_MOVES}+ sharp moves are posted here, grouped by day, checked every 3 minutes. The pinned board lists every upcoming one in order.\n${FOOTER}`)) {
      await env.ALERTS.put('hello', new Date().toISOString());
    }
  }
  const status = { at: new Date().toISOString(), group: group.name, games: seen, withPro, hot: plays.length, sent, errors: errors.slice(0, 5) };
  if (new Date().getUTCMinutes() < 3 || sent || errors.length) await env.ALERTS.put(`status:${group.name}`, JSON.stringify(status));
  console.log(JSON.stringify(status));
}

// ---------- Filtered feeds (extra channels) ----------
const FEED_SPORTS = ['ncaaf', 'nfl', 'ncaab', 'nba', 'nhl', 'mlb'];
const FEED_MIN = 5, FEED_MAX = 40;
// Each feed: its channel variable, where its settings and posted plays are kept, and its defaults.
const FEEDS = [
  { n: 1, chat: 'FEED_CHAT_ID', key: 'feed', alerted: 'feed_alerted', def: { sports: ['ncaaf'], min: 13, on: true } },
  { n: 2, chat: 'FEED2_CHAT_ID', key: 'feed2', alerted: 'feed2_alerted', def: { sports: ['ncaaf'], min: 11, on: true } },
];

async function getFeed(env, F) {
  try { return { ...F.def, ...JSON.parse((await env.ALERTS.get(F.key)) || '{}') }; } catch (e) { return { ...F.def }; }
}
const feedLabel = (f) => `${f.sports.length ? f.sports.map((s) => LEAGUE_NAME[s]).join(', ') : 'no sports'} · ${f.min}+ moves`;

async function postFeed(env, group, F, feed, plays, now) {
  const match = plays.filter((p) => feed.sports.includes(p.lg) && p.steam + p.rlm >= feed.min);
  const key = `${F.alerted}:${group.name}`;
  const alerted = JSON.parse((await env.ALERTS.get(key)) || '{}');
  let changed = false;
  for (const [id, until] of Object.entries(alerted)) if (until < now) { delete alerted[id]; changed = true; }
  const fresh = match.filter((p) => !alerted[p.id]);
  if (fresh.length) {
    const sports = [...new Set(fresh.map((p) => LEAGUE_NAME[p.lg]))].join(' / ');
    const title = `🎯 <b>${sports} ${feed.min}+ SHARP ${fresh.length === 1 ? 'PLAY' : `PLAYS (${fresh.length})`}</b>`;
    for (const text of messages(title, fresh, now, FOOTER)) {
      if (!(await tg(env, 'sendMessage', { chat_id: env[F.chat], text, parse_mode: 'HTML', disable_web_page_preview: true })).ok) break;
      await sleep(1100);
    }
    for (const p of fresh) alerted[p.id] = Date.parse(p.t) + 2 * 864e5;
    changed = true;
  }
  if (changed) await env.ALERTS.put(key, JSON.stringify(alerted));
}

// The settings panel: a message with buttons in your private chat with the bot.
// Button data is "<feed number>|<action>"; older panels sent just the action, meaning feed 1.
function feedPanel(env, F, f) {
  const text = `🎯 <b>Filtered feed ${F.n} settings</b>\n` +
    `This channel only gets plays matching:\n<b>${escHtml(feedLabel(f))}</b>${f.on ? '' : ' <i>(paused)</i>'}\n\n` +
    (env[F.chat] ? 'Tap a sport to turn it on or off. Use − / + for the minimum sharp moves.' : `⚠️ ${F.chat} isn't set in Cloudflare yet, so nothing is posted.`) +
    `\nThe main channel still gets every ${ALERT_MOVES}+ play.`;
  const btn = (t, d) => ({ text: t, callback_data: d === 'noop' ? d : `${F.n}|${d}` });
  const sp = FEED_SPORTS.map((s) => btn(`${f.sports.includes(s) ? '✅' : '▫️'} ${LEAGUE_NAME[s]}`, `s:${s}`));
  return {
    text, parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [
      sp.slice(0, 3), sp.slice(3),
      [btn('−5', 'm:-5'), btn('−1', 'm:-1'), btn(`${f.min}+`, 'noop'), btn('+1', 'm:1'), btn('+5', 'm:5')],
      [btn(f.on ? '⏸ Pause feed' : '▶️ Resume feed', 'p'), btn('📤 Test post', 't')],
    ] },
  };
}

// Telegram webhook: /settings in a private chat, and the panel's button taps. Only the admin.
async function telegramUpdate(env, u) {
  const q = u.callback_query;
  const from = (u.message || q || {}).from;
  const chat = u.message ? u.message.chat : q && q.message && q.message.chat;
  if (!from || !chat || chat.type !== 'private') return;
  const say = (text) => tg(env, 'sendMessage', { chat_id: chat.id, text, parse_mode: 'HTML' });
  const admins = String(env.TELEGRAM_ADMIN_ID || '').split(/[\s,]+/).filter(Boolean);
  if (!admins.includes(String(from.id))) {
    if (q) await tg(env, 'answerCallbackQuery', { chat_id: undefined, callback_query_id: q.id });
    return say(admins.length ? `This bot only takes settings from its admins.\nYour Telegram ID is <code>${from.id}</code>: send it to the owner if you should have access.`
      : `Your Telegram ID is <code>${from.id}</code>.\nAdd it in Cloudflare as <b>TELEGRAM_ADMIN_ID</b> (Worker → Settings → Variables and Secrets), then send /settings here.`);
  }
  if (!q) {
    // Feed 1's panel always (it explains setup); feed 2's once its channel is set.
    for (const F of FEEDS) {
      if (F.n === 1 || env[F.chat]) await tg(env, 'sendMessage', { chat_id: chat.id, ...feedPanel(env, F, await getFeed(env, F)) });
    }
    return;
  }

  const [n, d] = (q.data || '').includes('|') ? q.data.split('|') : ['1', q.data || ''];
  const F = FEEDS.find((x) => String(x.n) === n) || FEEDS[0];
  const f = await getFeed(env, F);
  const changes = d.startsWith('s:') || d.startsWith('m:') || d === 'p';
  let note = '';
  if (d.startsWith('s:')) {
    const s = d.slice(2);
    f.sports = f.sports.includes(s) ? f.sports.filter((x) => x !== s) : FEED_SPORTS.filter((x) => x === s || f.sports.includes(x));
  } else if (d.startsWith('m:')) {
    f.min = Math.max(FEED_MIN, Math.min(FEED_MAX, f.min + Number(d.slice(2))));
  } else if (d === 'p') {
    f.on = !f.on;
  } else if (d === 't') {
    const ok = !!env[F.chat] && (await tg(env, 'sendMessage', { chat_id: env[F.chat], text: `✅ <b>Filtered feed connected.</b>\nThis channel gets: <b>${escHtml(feedLabel(f))}</b>${f.on ? '' : ' (paused)'}\n${FOOTER}`, parse_mode: 'HTML', disable_web_page_preview: true })).ok;
    note = ok ? 'Test post sent.' : `Test post failed: check ${F.chat}, and that the bot is an admin of that channel.`;
  }
  if (changes) await env.ALERTS.put(F.key, JSON.stringify(f));
  await tg(env, 'answerCallbackQuery', { chat_id: undefined, callback_query_id: q.id, text: note || undefined, show_alert: !!note });
  if (changes) await tg(env, 'editMessageText', { chat_id: chat.id, message_id: q.message.message_id, ...feedPanel(env, F, f) });
}

// Shared secret so only Telegram can call the webhook: derived from the bot token, nothing to set.
async function webhookSecret(env) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('webhook:' + env.TELEGRAM_BOT_TOKEN));
  return [...new Uint8Array(h)].slice(0, 20).map((b) => b.toString(16).padStart(2, '0')).join('');
}
// Points Telegram at this Worker once (and again if the bot token changes).
async function ensureWebhook(env) {
  const secret = await webhookSecret(env);
  if ((await env.ALERTS.get('webhook')) === secret) return;
  const r = await tg(env, 'setWebhook', { chat_id: undefined, url: `${WORKER_URL}/tg`, secret_token: secret, allowed_updates: ['message', 'callback_query'] });
  if (!r.ok) return;
  await env.ALERTS.put('webhook', secret);
  await tg(env, 'setMyCommands', { chat_id: undefined, commands: [{ command: 'settings', description: 'Filtered feeds: sports and minimum sharp moves' }], scope: { type: 'all_private_chats' } });
}

// A check looked logged out (a 401, or too few games with PRO data). Those happen as one-off
// blips too, so confirm with the account endpoint (the same test the GitHub login check uses)
// and only warn when that also rejects the login on two checks at least a few minutes apart.
// Then warn the channel at most once a day.
// HTTP status of Action Network's account endpoint for our login (0 if no answer).
async function accountStatus(env) {
  try {
    return (await fetch('https://api.actionnetwork.com/web/v1/me?includeChargifyBillingURL=false', { headers: anHeaders(env) })).status;
  } catch (e) {
    return 0;
  }
}

async function tokenProblem(env, err) {
  if (await env.ALERTS.get('token_warned')) return; // already told the channel today
  const account = await accountStatus(env);
  const loggedOut = account === 401 || account === 403;
  console.log('Login problem:', err.message, '| account check:', account || 'no answer');
  // Keep the latest one for /status, but write at most every 30 minutes (KV write limits).
  const last = JSON.parse((await env.ALERTS.get('login_check')) || 'null');
  if (!last || Date.now() - Date.parse(last.at) > 30 * 60 * 1000 || last.logged_out !== loggedOut) {
    await env.ALERTS.put('login_check', JSON.stringify({ at: new Date().toISOString(), reason: err.message, account_check: account || 'no answer', logged_out: loggedOut }));
  }
  if (!loggedOut) return; // a blip: the login still works

  const firstFail = await env.ALERTS.get('login_fail_at');
  if (!firstFail || Date.now() - Date.parse(firstFail) < 4 * 60 * 1000) {
    if (!firstFail) await env.ALERTS.put('login_fail_at', new Date().toISOString(), { expirationTtl: 30 * 60 });
    return; // wait for a second confirmed failure before telling the channel
  }
  if (await send(env, '⚠️ <b>Sharp Tracker alerts are paused.</b>\nThe Action Network login expired, so new plays can\'t be checked until it\'s refreshed.')) {
    await env.ALERTS.put('token_warned', new Date().toISOString(), { expirationTtl: 20 * 3600 });
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    // Telegram webhook (the filtered feeds' settings buttons).
    if (request.method === 'POST' && new URL(request.url).pathname === '/tg') {
      if (!env.TELEGRAM_BOT_TOKEN || !env.ALERTS || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== (await webhookSecret(env))) return new Response('no', { status: 403 });
      try { await telegramUpdate(env, await request.json()); } catch (e) { console.log('Telegram update failed:', e.message || e); }
      return new Response('ok');
    }
    // GET /status: last alert-check summary per sport group (counts only, no secrets).
    if (request.method === 'GET' && new URL(request.url).pathname === '/status') {
      const out = {};
      out.version = VERSION;
      for (const g of Object.values(GROUPS)) {
        out[g.name] = JSON.parse((await env.ALERTS?.get(`status:${g.name}`)) || 'null');
        const hot = JSON.parse((await env.ALERTS?.get(`hot:${g.name}`)) || 'null');
        out[`${g.name}_on_board`] = hot ? hot.filter((p) => Date.parse(p.t) > Date.now()).length : null;
      }
      out.board_message_id = Number((await env.ALERTS?.get('board_id')) || 0) || null;
      out.board_problem = (await env.ALERTS?.get('board_error')) || null;
      out.last_login_problem = JSON.parse((await env.ALERTS?.get('login_check')) || 'null');
      out.hello = (await env.ALERTS?.get('hello')) || null;
      out.feed = env.ALERTS ? await getFeed(env, FEEDS[0]) : null;
      out.feed2 = env.ALERTS ? await getFeed(env, FEEDS[1]) : null;
      out.feed_settings_chat = !!(await env.ALERTS?.get('webhook'));
      out.configured = { AN_TOKEN: !!env.AN_TOKEN, TELEGRAM_BOT_TOKEN: !!env.TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID: !!env.TELEGRAM_CHAT_ID, FEED_CHAT_ID: !!env.FEED_CHAT_ID, FEED2_CHAT_ID: !!env.FEED2_CHAT_ID, TELEGRAM_ADMIN_ID: !!env.TELEGRAM_ADMIN_ID, ALERTS: !!env.ALERTS };
      return new Response(JSON.stringify(out, null, 2), { headers: { ...cors, 'Content-Type': 'application/json' } });
    }
    if (request.method !== 'POST') return reply(405, { state: 'error', message: 'Use POST' });
    const [status, body] = await startUpdate(env, MIN_GAP_MS);
    return reply(status, body);
  },

  async scheduled(event, env, ctx) {
    if (event.cron === DAILY_CRON) {
      ctx.waitUntil(dispatch(env, CHECK_WORKFLOW));
      return;
    }
    const group = GROUPS[event.cron];
    if (!group || !env.AN_TOKEN || !env.ALERTS) return;
    if (env.TELEGRAM_BOT_TOKEN) ctx.waitUntil(ensureWebhook(env).catch((e) => console.log('Webhook setup failed:', e.message || e)));
    ctx.waitUntil(poll(env, group).catch((e) => (e instanceof TokenError ? tokenProblem(env, e) : console.log('Alert check failed:', e.message || e))));
  },
};
