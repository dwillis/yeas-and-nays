#!/usr/bin/env python3
"""Build the JSON data files for the Yeas & Nays site.

Sources
  * Senate roll-call vote menus and individual vote XML files (senate.gov)
  * unitedstates/congress-legislators (matched on id.lis == lis_member_id)

Output (docs/data/)
  * congresses.json    index of available congresses
  * <congress>.json    members, votes and positions for one congress

The script is incremental: votes already present in a congress file are not
downloaded again, so the first run is slow and later runs are quick.

Usage
  python3 scripts/build_data.py                 # everything, 101st to now
  python3 scripts/build_data.py --congress 119  # one congress
  python3 scripts/build_data.py --congress 110-119
  python3 scripts/build_data.py --congress 119 --force   # re-download
"""

import argparse
import datetime as dt
import json
import re
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

FIRST_CONGRESS = 101  # earliest congress senate.gov publishes as XML
SENATE = "https://www.senate.gov/legislative/LIS"
MENU_URL = SENATE + "/roll_call_lists/vote_menu_{c}_{s}.xml"
VOTE_URL = SENATE + "/roll_call_votes/vote{c}{s}/vote_{c}_{s}_{n:05d}.xml"
LEGISLATORS_URL = "https://unitedstates.github.io/congress-legislators/legislators-{}.json"
USER_AGENT = "senate-pairs data builder (static site; python urllib)"

DATA_DIR = Path(__file__).resolve().parent.parent / "docs" / "data"

# One character per member per vote.
NOT_A_MEMBER = "."
CAST_CODES = {
    "yea": "Y",
    "nay": "N",
    "guilty": "G",
    "not guilty": "U",
    "present": "P",
    "present, giving live pair": "P",
    "not voting": "X",
}
PARTY_NAMES = {"Democrat": "D", "Republican": "R", "Independent": "I"}


def log(*args):
    print(*args, file=sys.stderr, flush=True)


def fetch(url, retries=4):
    """Return the body of url as bytes, or None if it does not exist."""
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=60) as resp:
                return resp.read()
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            problem = f"HTTP {err.code}"
        except (urllib.error.URLError, TimeoutError, ConnectionError) as err:
            problem = str(err)
        if attempt < retries - 1:
            time.sleep(2 ** attempt * 2)
    raise RuntimeError(f"giving up on {url}: {problem}")


def fetch_xml(url, root_tag):
    """Fetch and parse XML. senate.gov answers 200 with an HTML page for
    files that do not exist, so anything that is not the expected XML is
    treated as missing."""
    body = fetch(url)
    if body is None or b"<" + root_tag.encode() not in body[:300]:
        return None
    try:
        return ET.fromstring(body)
    except ET.ParseError:
        return None


def text(node, path, default=""):
    found = node.find(path) if node is not None else None
    if found is None:
        return default
    return " ".join("".join(found.itertext()).split())


def to_int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def current_congress(today=None):
    today = today or dt.date.today()
    year = today.year
    if (today.month, today.day) < (1, 3):
        year -= 1
    return (year - 1789) // 2 + 1


def congress_years(congress):
    start = 1789 + (congress - 1) * 2
    return [start, start + 1]


def parse_date(full, menu_date, year):
    """ISO date from 'December 1, 2026, 05:00 PM', else from '01-Dec' + year."""
    match = re.match(r"\s*([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})", full or "")
    if match:
        try:
            return dt.datetime.strptime(" ".join(match.groups()), "%B %d %Y").date().isoformat()
        except ValueError:
            pass
    try:
        return dt.datetime.strptime(f"{menu_date}-{year}", "%d-%b-%Y").date().isoformat()
    except ValueError:
        return ""


def load_legislators():
    """Map LIS id -> details from congress-legislators."""
    by_lis = {}
    for name in ("historical", "current"):
        body = fetch(LEGISLATORS_URL.format(name))
        if body is None:
            raise RuntimeError(f"could not download legislators-{name}.json")
        for person in json.loads(body):
            lis = person.get("id", {}).get("lis")
            if not lis:
                continue
            names = person.get("name", {})
            first = names.get("nickname") or names.get("first", "")
            by_lis[lis] = {
                "name": names.get("official_full") or f"{first} {names.get('last', '')}".strip(),
                "last": names.get("last", ""),
                "bioguide": person["id"].get("bioguide", ""),
            }
    return by_lis


def read_menu(congress, session):
    """Return (year, {vote_number: menu info}) or None if no such session."""
    root = fetch_xml(MENU_URL.format(c=congress, s=session), "vote_summary")
    if root is None:
        return None
    year = to_int(text(root, "congress_year")) or congress_years(congress)[session - 1]
    votes = {}
    for vote in root.iter("vote"):
        number = to_int(text(vote, "vote_number"))
        if not number:
            continue
        votes[number] = {
            "date": text(vote, "vote_date"),
            "issue": text(vote, "issue"),
            "question": text(vote, "question"),
            "result": text(vote, "result"),
            "title": text(vote, "title"),
            "yeas": to_int(text(vote, "vote_tally/yeas")),
            "nays": to_int(text(vote, "vote_tally/nays")),
        }
    return year, votes


def read_vote(congress, session, number, menu, year):
    """Download one vote. Returns (vote dict, [(member info, code), ...])."""
    root = fetch_xml(VOTE_URL.format(c=congress, s=session, n=number), "roll_call_vote")
    if root is None:
        return None
    casts = []
    for member in root.iter("member"):
        lis = text(member, "lis_member_id")
        if not lis:
            continue
        cast = text(member, "vote_cast")
        code = CAST_CODES.get(cast.lower())
        if code is None:
            log(f"  unknown vote_cast {cast!r} in {congress}-{session}-{number}; stored as not voting")
            code = "X"
        info = {
            "id": lis,
            "first": text(member, "first_name"),
            "last": text(member, "last_name"),
            "party": text(member, "party"),
            "state": text(member, "state"),
        }
        casts.append((info, code))
    if not casts:
        return None
    vote = {
        "s": session,
        "n": number,
        "d": parse_date(text(root, "vote_date"), menu["date"], year),
        "q": text(root, "question") or menu["question"],
        "t": text(root, "vote_title") or menu["title"],
        "doc": menu["issue"] or text(root, "document/document_name"),
        "r": text(root, "vote_result") or menu["result"],
        "y": to_int(text(root, "count/yeas")) or menu["yeas"],
        "no": to_int(text(root, "count/nays")) or menu["nays"],
        "maj": text(root, "majority_requirement"),
    }
    tie_breaker = text(root, "tie_breaker/by_whom")
    if tie_breaker:
        vote["tb"] = f"{tie_breaker}: {text(root, 'tie_breaker/tie_breaker_vote')}"
    return vote, casts


def load_congress(congress):
    path = DATA_DIR / f"{congress}.json"
    if path.exists():
        return json.loads(path.read_text())
    return {"congress": congress, "years": congress_years(congress), "members": [], "votes": []}


def save_congress(data):
    count = len(data["members"])
    for vote in data["votes"]:
        vote["p"] = vote["p"].ljust(count, NOT_A_MEMBER)
    data["votes"].sort(key=lambda v: (v["s"], v["n"]))
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    path = DATA_DIR / f"{data['congress']}.json"
    path.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False) + "\n")


def add_vote(data, index, vote, casts, legislators, unmatched):
    """Append a vote, growing the member list when new senators appear."""
    positions = [NOT_A_MEMBER] * len(data["members"])
    for info, code in casts:
        lis = info["id"]
        if lis not in index:
            known = legislators.get(lis)
            if known is None:
                unmatched.add(f"{lis} {info['first']} {info['last']} ({info['party']}-{info['state']})")
            data["members"].append({
                "id": lis,
                "name": known["name"] if known else f"{info['first']} {info['last']}".strip(),
                "last": (known["last"] if known else "") or info["last"],
                "party": info["party"],
                "state": info["state"],
                "bioguide": known["bioguide"] if known else "",
            })
            index[lis] = len(data["members"]) - 1
            positions.append(NOT_A_MEMBER)
        member = data["members"][index[lis]]
        # Party as listed on the most recent vote (handles party switchers).
        member["party"], member["state"] = info["party"], info["state"]
        positions[index[lis]] = code
    vote["p"] = "".join(positions)
    data["votes"].append(vote)


def build_congress(congress, legislators, args):
    data = load_congress(congress)
    if args.force:
        data["members"], data["votes"] = [], []
    index = {m["id"]: i for i, m in enumerate(data["members"])}
    have = {(v["s"], v["n"]) for v in data["votes"]}
    unmatched = set()
    added = failed = 0

    for session in (1, 2):
        menu = read_menu(congress, session)
        if menu is None:
            continue
        year, menu_votes = menu
        todo = sorted(n for n in menu_votes if (session, n) not in have)
        if not todo:
            continue
        log(f"{congress}-{session} ({year}): fetching {len(todo)} of {len(menu_votes)} votes")

        def work(number):
            time.sleep(args.delay)
            try:
                return number, read_vote(congress, session, number, menu_votes[number], year)
            except RuntimeError as err:
                log(f"  {err}")
                return number, None

        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            for done, (number, result) in enumerate(pool.map(work, todo), 1):
                if result is None:
                    failed += 1
                    log(f"  no usable XML for {congress}-{session}-{number}")
                else:
                    add_vote(data, index, result[0], result[1], legislators, unmatched)
                    added += 1
                if done % 100 == 0:
                    save_congress(data)  # checkpoint so an interrupted run resumes
                    log(f"  {done}/{len(todo)}")

    if added or args.force:
        save_congress(data)
    for who in sorted(unmatched):
        log(f"  not in congress-legislators: {who}")
    return added, failed


def write_index():
    entries = []
    for path in sorted(DATA_DIR.glob("[0-9]*.json"), key=lambda p: int(p.stem)):
        data = json.loads(path.read_text())
        if not data["votes"]:
            continue
        entries.append({
            "congress": data["congress"],
            "years": data["years"],
            "votes": len(data["votes"]),
            "members": len(data["members"]),
            "latest": max(v["d"] for v in data["votes"]),
        })
    (DATA_DIR / "congresses.json").write_text(json.dumps({"congresses": entries}, indent=1) + "\n")
    return entries


def parse_range(value):
    if "-" in value:
        low, high = value.split("-", 1)
        return range(int(low), int(high) + 1)
    return range(int(value), int(value) + 1)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--congress", type=parse_range, help="one congress (119) or a range (110-119)")
    parser.add_argument("--force", action="store_true", help="re-download votes already stored")
    parser.add_argument("--workers", type=int, default=4, help="parallel downloads (default 4)")
    parser.add_argument("--delay", type=float, default=0.25, help="seconds each worker waits per request")
    args = parser.parse_args()

    congresses = args.congress or range(FIRST_CONGRESS, current_congress() + 1)
    legislators = load_legislators()
    log(f"{len(legislators)} legislators with LIS ids")

    total_added = total_failed = 0
    for congress in congresses:
        added, failed = build_congress(congress, legislators, args)
        total_added += added
        total_failed += failed
    entries = write_index()
    log(f"done: {total_added} votes added, {total_failed} failed, {len(entries)} congresses in index")
    return 1 if total_failed and not total_added else 0


if __name__ == "__main__":
    sys.exit(main())
