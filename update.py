"""Cloud updater: pulls Action Network PRO sharp-money signals and rebuilds the site.

Runs in GitHub Actions (see .github/workflows/update.yml) or locally:

    AN_TOKEN=... python update.py              # last 3 days through tomorrow
    AN_TOKEN=... python update.py 20261001 20261010
    AN_TOKEN=... python update.py --check      # only confirm the token still works

Telegram alerts are sent by the Cloudflare Worker (worker/worker.js), not by this script.

AN_TOKEN is the value of the AN_SESSION_TOKEN_V1 cookie from a logged-in
actionnetwork.com browser. It lasts about 180 days; when it expires the run
fails with a clear message and GitHub emails the repo owner.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
# The site's data file is also the database: every bet ever logged, one per line
# so each hourly commit only stores the lines that changed.
SITE_DATA = os.path.join(HERE, "docs", "data.json")

API = "https://api.actionnetwork.com/web/v2/scoreboard/proreport/"
BOOKS = "15,30,79,2988,4727,69,68,75,123,71"
LINE_BOOKS = ["15", "68", "69"]  # Consensus, then DK, then FanDuel
MIN_MOVES = 5  # the app's "sharp moves" = steam + reverse line moves
LEAGUES = ["mlb", "nfl", "ncaaf", "nba", "nhl", "ncaab"]
FOOTBALL = {"nfl", "ncaaf"}
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36"


class TokenError(Exception):
    pass


def check_token(token):
    """Fails fast if the token isn't a logged-in session (401 from the account endpoint)."""
    req = urllib.request.Request(
        "https://api.actionnetwork.com/web/v1/me?includeChargifyBillingURL=false",
        headers={"authorization": token, "accept": "application/json", "user-agent": UA,
                 "origin": "https://www.actionnetwork.com"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            r.read()
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise TokenError(f"Action Network rejected the token ({e.code})")
        raise


def get(token, league, params):
    url = f"{API}{league}?bookIds={BOOKS}&periods=event{params}"
    req = urllib.request.Request(url, headers={
        "authorization": token,
        "accept": "application/json",
        "user-agent": UA,
        "origin": "https://www.actionnetwork.com",
        "referer": "https://www.actionnetwork.com/",
    })
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 401:
                raise TokenError("Action Network rejected the token (401)")
            if attempt == 2:
                raise
        except urllib.error.URLError:
            if attempt == 2:
                raise
        time.sleep(2 * (attempt + 1))


def find_outcome(game, market, side, team_id):
    for b in LINE_BOOKS:
        lst = ((game.get("markets") or {}).get(b) or {}).get("event", {}).get(market)
        if not lst:
            continue
        for x in lst:
            if market == "total":
                if x.get("side") == side:
                    return x.get("value"), x.get("odds"), int(b)
            elif x.get("side") == side or (team_id and x.get("team_id") == team_id):
                return x.get("value"), x.get("odds"), int(b)
    return None, None, None


def grade(market, side, line, away, home):
    if away is None or home is None:
        return None
    if market == "total":
        if line is None:
            return None
        t = away + home
        if t == line:
            return "P"
        return "W" if (side == "over") == (t > line) else "L"
    mine, opp = (away, home) if side == "away" else (home, away)
    if market == "moneyline":
        return "P" if mine == opp else "W" if mine > opp else "L"
    if line is None:
        return None
    m = mine + line - opp
    return "P" if m == 0 else "W" if m > 0 else "L"


def rows_for(league, game):
    out = []
    pr = game.get("pro_report")
    if not pr:
        return out
    teams = game.get("teams") or []
    away = next((t for t in teams if t["id"] == game.get("away_team_id")), teams[0] if teams else {})
    home = next((t for t in teams if t["id"] == game.get("home_team_id")), teams[1] if len(teams) > 1 else {})
    done = game.get("status") in ("complete", "closed")
    box = game.get("boxscore") or {}
    a_s = box.get("total_away_points") if done else None
    h_s = box.get("total_home_points") if done else None
    start = game.get("start_time") or ""
    for market in ("spread", "total", "moneyline"):
        for side, sigs in (pr.get(market) or {}).items():
            s = next((x for x in (sigs or []) if x.get("signal_type") == "sharp_money"), None)
            if not s:
                continue
            meta = s.get("meta") or {}
            steam = meta.get("steam_moves") or 0
            rlm = meta.get("reverse_line_moves") or 0
            if steam + rlm < MIN_MOVES:
                continue
            team_id = away.get("id") if side == "away" else home.get("id") if side == "home" else None
            line, odds, book = find_outcome(game, market, side, team_id)
            out.append({
                "id": f"{league}-{game['id']}-{market}-{side}",
                "lg": league,
                "d": start[:10].replace("-", ""),
                "t": start,
                "a": away.get("abbr"),
                "h": home.get("abbr"),
                "m": market,
                "s": side,
                "pick": side if market == "total" else away.get("abbr") if side == "away" else home.get("abbr"),
                "line": line,
                "odds": odds,
                "book": book,
                "steam": steam,
                "rlm": rlm,
                "str": s.get("strength"),
                "as": a_s,
                "hs": h_s,
                "st": game.get("status"),
                "r": grade(market, side, line, a_s, h_s) if done else None,
            })
    return out


def game_lookup(token, game_id):
    """One game by id (status, score). Used for games the schedule queries no longer return:
    Action Network moves a finished college football game out of the current week's list."""
    req = urllib.request.Request(f"https://api.actionnetwork.com/web/v2/games/{game_id}/static", headers={
        "authorization": token, "accept": "application/json", "user-agent": UA,
        "origin": "https://www.actionnetwork.com", "referer": "https://www.actionnetwork.com/",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except (urllib.error.URLError, ValueError):
        return None


def game_state(league, game):
    """Status and final score for a game, keyed like the start of a row id."""
    done = game.get("status") in ("complete", "closed")
    box = game.get("boxscore") or {}
    return f"{league}-{game['id']}", {
        "st": game.get("status"),
        "as": box.get("total_away_points") if done else None,
        "hs": box.get("total_home_points") if done else None,
        "done": done,
    }


def collect(token, start, end):
    """Returns (rows, games, games_seen, games_with_pro, errors).

    games maps "league-gameid" to that game's status and score, for every game
    pulled, so plays whose sharp signal later dropped below 5 still get graded."""
    rows, errors = [], []
    games_state = {}
    seen = with_pro = 0

    def pull(league, params, label):
        nonlocal seen, with_pro
        try:
            j = get(token, league, params)
        except TokenError:
            raise
        except Exception as e:  # one bad date shouldn't sink the run
            errors.append(f"{league} {label}: {e}")
            return None
        games = j.get("games") or []
        seen += len(games)
        with_pro += sum(1 for g in games if g.get("pro_report"))
        for g in games:
            rows.extend(rows_for(league, g))
            key, gs = game_state(league, g)
            games_state[key] = gs
        time.sleep(0.15)
        return j

    for lg in LEAGUES:
        if lg in FOOTBALL:
            # Football ignores dates: pull the current week, plus the previous
            # regular-season week so Monday games still get graded.
            j = pull(lg, "", "current week")
            g = (j or {}).get("games") or []
            if g and (g[0].get("type") or "reg") == "reg" and (g[0].get("week") or 0) > 1:
                pull(lg, f"&seasonType=reg&week={g[0]['week'] - 1}", f"week {g[0]['week'] - 1}")
            continue
        extras = ["&division=D1&tournament=0", "&division=D1&tournament=1"] if lg == "ncaab" else [""]
        d = start
        while d <= end:
            for extra in extras:
                pull(lg, f"&date={d:%Y%m%d}{extra}", f"{d:%Y%m%d}")
            d += timedelta(days=1)
    return rows, games_state, seen, with_pro, errors


# ---- Site data file ----
def load_site():
    with open(SITE_DATA, encoding="utf-8") as f:
        return json.load(f)


def write_site(rows, meta):
    """One bet per line. Line 1 (update time, login status) changes every run and is
    ignored when deciding whether to commit."""
    updated = datetime.now(timezone.utc).isoformat(timespec="seconds")
    lines = ",\n".join(json.dumps(r, separators=(",", ":")) for r in rows)
    with open(SITE_DATA, "w", encoding="utf-8", newline="\n") as f:
        f.write(f'{{"updated":"{updated}","token_error":{json.dumps(meta.get("token_error"))},"rows":[\n'
                f'{lines}\n]}}\n')


def token_failed(msg):
    """Flags the site (it shows a red login warning) and fails the run."""
    site = load_site()
    write_site(site["rows"], {"token_error": datetime.now(timezone.utc).isoformat(timespec="seconds")})
    sys.exit(msg)


def main():
    args = sys.argv[1:]
    token = (os.environ.get("AN_TOKEN") or "").strip()
    if not token:
        sys.exit("AN_TOKEN is not set. Add it as a GitHub Actions secret (see README).")

    # US Eastern-ish "today"; the windows are days wide so the exact hour doesn't matter.
    today = (datetime.now(timezone.utc) - timedelta(hours=5)).date()
    check_only = args == ["--check"]
    if check_only:
        start = end = today
    elif len(args) == 2:
        start = datetime.strptime(args[0], "%Y%m%d").date()
        end = datetime.strptime(args[1], "%Y%m%d").date()
    else:
        start, end = today - timedelta(days=3), today + timedelta(days=1)

    fix = "Copy a fresh AN_SESSION_TOKEN_V1 cookie into the AN_TOKEN secret (see README)."
    try:
        check_token(token)
        new_rows, games_state, seen, with_pro, errors = collect(token, start, end)
    except TokenError as e:
        msg = f"{e}. Your Action Network login token expired. {fix}"
        if check_only:
            sys.exit(msg)
        token_failed(msg)

    # With PRO most games have a pro_report (small-conference college games often don't,
    # ~55% on a busy NCAAB night); without PRO only a few free games do (~7%).
    # Stop before saving so upcoming plays aren't dropped.
    if seen >= 20 and with_pro < seen * 0.25:
        msg = (f"Only {with_pro} of {seen} games had PRO data, so the token isn't a PRO session anymore "
               f"(logged out or subscription lapsed). {fix}")
        if check_only:
            sys.exit(msg)
        token_failed(msg)

    if check_only:
        print(f"Token OK: logged in, {with_pro} of {seen} games today have PRO data.")
        return

    site = load_site()
    rows = {r["id"]: r for r in site["rows"]}
    before = len(rows)
    for r in new_rows:
        rows[r["id"]] = r

    # A play logged earlier whose sharp signal has since dropped below 5 (or vanished)
    # isn't in new_rows, but its game was pulled: keep its last counts and line, and
    # update the status, score and result so it doesn't sit "scheduled" forever.
    fresh_ids = {r["id"] for r in new_rows}
    regraded = 0
    now = datetime.now(timezone.utc)
    looked_up = {}  # "league-gameid" -> game state, for games fetched one by one
    for r in rows.values():
        if r["id"] in fresh_ids or r.get("r"):
            continue
        key = r["id"].rsplit("-", 2)[0]
        gs = games_state.get(key)
        if not gs:
            # Not in any schedule we pulled, though it should have ended by now (started 4+ hours
            # ago, within the last 30 days): look the game up by id, once per game, at most 40.
            began = datetime.fromisoformat(r["t"].replace("Z", "+00:00")) if r.get("t") else None
            if not began or not (now - timedelta(days=30) < began < now - timedelta(hours=4)):
                continue
            if key not in looked_up:
                if len(looked_up) >= 40:
                    continue
                g = game_lookup(token, key.split("-", 1)[1])
                looked_up[key] = game_state(r["lg"], g)[1] if g and g.get("id") else None
                time.sleep(0.15)
            gs = looked_up[key]
            if not gs:
                continue
        r["st"], r["as"], r["hs"] = gs["st"], gs["as"], gs["hs"]
        if gs["done"]:
            r["r"] = grade(r["m"], r["s"], r["line"], gs["as"], gs["hs"])
            regraded += r["r"] is not None

    out = sorted(rows.values(), key=lambda r: (r["t"] or "", r["id"]))
    write_site(out, {"token_error": None})

    graded = sum(1 for r in out if r.get("r"))
    print(f"{start}..{end}: {seen} games ({with_pro} with PRO data), {len(new_rows)} bets with {MIN_MOVES}+ moves; "
          f"{len(out) - before} new, {regraded} older plays graded ({len(looked_up)} games looked up by id). "
          f"Total {len(out)} bets, {graded} graded.")
    for e in errors[:10]:
        print("warning:", e)


if __name__ == "__main__":
    main()
