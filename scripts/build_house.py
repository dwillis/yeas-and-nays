#!/usr/bin/env python3
"""Build the House JSON data files for the Yeas & Nays site.

Sources
  * House Clerk roll-call vote XML (clerk.house.gov/evs/<year>/roll<NNN>.xml)
  * unitedstates/congress-legislators, for full names and districts

From 2003 (108th Congress) the Clerk's files carry each member's bioguide id.
Earlier files give only a last name, party and state, so those members are
matched to congress-legislators by state, last name and service dates.

Output (docs/data/house/)
  * congresses.json    index of available congresses
  * <congress>.json    members, votes and positions for one congress

Quorum calls and elections of the Speaker are left out: they are not Yea/Nay
questions. The Clerk's XML starts in 1990, so the first full congress is the
102nd (1991-92).

"complete" lists the sessions of a past congress that have been fully
downloaded; later runs skip them unless --force is given.

Each vote's "p" works as in the Senate files. A vote may also carry "pp", a map
from member index to the party that member had on that vote, for members whose
party then differs from the "party" in the members list (party switchers).

Usage
  python3 scripts/build_house.py                 # everything, 102nd to now
  python3 scripts/build_house.py --congress 119
  python3 scripts/build_house.py --congress 110-119 --force
"""

import argparse
import datetime as dt
import json
import re
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from build_data import (
    LEGISLATORS_URL, NOT_A_MEMBER, congress_years, current_congress, fetch, fetch_xml,
    log, parse_range, text, to_int,
)

FIRST_CONGRESS = 102
VOTE_URL = "https://clerk.house.gov/evs/{year}/roll{n:03d}.xml"
DATA_DIR = Path(__file__).resolve().parent.parent / "docs" / "data" / "house"
BATCH = 20  # roll numbers probed at a time; a missing last number ends a session

CAST_CODES = {
    "yea": "Y", "aye": "Y",
    "nay": "N", "no": "N",
    "present": "P",
    "not voting": "X",
}
SESSIONS = {"1st": 1, "2nd": 2}


def norm(name):
    """Lowercase ASCII letters only, for matching names across sources."""
    plain = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z]", "", plain.lower())


def load_legislators():
    """Return (by_bioguide, rep_terms). rep_terms holds one entry per House term."""
    by_bioguide, terms = {}, []
    for name in ("historical", "current"):
        body = fetch(LEGISLATORS_URL.format(name))
        if body is None:
            raise RuntimeError(f"could not download legislators-{name}.json")
        for person in json.loads(body):
            bioguide = person.get("id", {}).get("bioguide")
            if not bioguide:
                continue
            names = person.get("name", {})
            first = names.get("nickname") or names.get("first", "")
            by_bioguide[bioguide] = {
                "name": names.get("official_full") or f"{first} {names.get('last', '')}".strip(),
                "last": names.get("last", ""),
                # First, nickname and middle names, but not bare initials.
                "firsts": {f for f in (norm(n or "") for n in (names.get("first"), names.get("nickname"), names.get("middle"))) if len(f) > 1},
            }
            for term in person.get("terms", []):
                if term.get("type") == "rep":
                    terms.append({
                        "bioguide": bioguide,
                        "state": term.get("state", ""),
                        "district": term.get("district"),
                        "start": term.get("start", ""),
                        "end": term.get("end", ""),
                        # Earlier surnames too: the Clerk used the name at the time.
                        "lasts": {norm(n["last"]) for n in [names, *person.get("other_names", [])] if n.get("last")},
                        # Parts of compound surnames, as a fallback: "Chenoweth-Hage", "Greene Waldholtz".
                        "parts": {norm(part) for part in re.split(r"[\s-]+", names.get("last", "")) if len(norm(part)) > 2},
                    })
    return by_bioguide, terms


class Roster:
    """Members who held a House seat during one congress, for names and districts."""

    def __init__(self, congress, by_bioguide, terms):
        y1, y2 = congress_years(congress)
        begin, finish = f"{y1}-01-03", f"{y2 + 1}-01-03"
        self.by_bioguide = by_bioguide
        self.terms = [t for t in terms if t["start"] < finish and t["end"] > begin]

    def state(self, bioguide):
        found = sorted((t for t in self.terms if t["bioguide"] == bioguide), key=lambda t: t["start"])
        return found[-1]["state"] if found else None

    def district(self, bioguide):
        found = [t for t in self.terms if t["bioguide"] == bioguide]
        if not found:
            return None
        found.sort(key=lambda t: t["start"])
        return found[-1]["district"]

    def match(self, label, state, date):
        """Find the bioguide id for a pre-2003 name like 'Brown (CA)' or 'Davis, Tom'."""
        last, _, hint = label.partition(",")
        last = re.sub(r"\(.*?\)", "", last)
        here = [t for t in self.terms if t["state"] == state]
        candidates = [t for t in here if norm(last) in t["lasts"]] or [t for t in here if norm(last) in t["parts"]]
        if len({t["bioguide"] for t in candidates}) > 1 and date:
            candidates = [t for t in candidates if t["start"] <= date <= t["end"]] or candidates
        if len({t["bioguide"] for t in candidates}) > 1 and hint.strip():
            first = norm(hint.split()[0])
            candidates = [t for t in candidates
                          if any(f.startswith(first) or first.startswith(f)
                                 for f in self.by_bioguide[t["bioguide"]]["firsts"])]
        ids = {t["bioguide"] for t in candidates}
        return ids.pop() if len(ids) == 1 else None


def parse_date(value):
    try:
        return dt.datetime.strptime(value, "%d-%b-%Y").date().isoformat()
    except ValueError:
        return ""


def read_vote(congress, session, year, number, roster):
    """Download one roll call. Returns "missing", "skip" or (vote, casts)."""
    root = fetch_xml(VOTE_URL.format(year=year, n=number), "rollcall-vote")
    if root is None:
        return "missing"
    meta = root.find("vote-metadata")
    if to_int(text(meta, "congress")) != congress or SESSIONS.get(text(meta, "session")) != session:
        return "skip"
    question = text(meta, "vote-question")
    if text(meta, "vote-type").upper() == "QUORUM" or "speaker" in question.lower() and "election" in question.lower():
        return "skip"
    date = parse_date(text(meta, "action-date"))
    casts, unknown = [], 0
    for record in root.iter("recorded-vote"):
        leg = record.find("legislator")
        if leg is None:
            continue
        label = " ".join("".join(leg.itertext()).split())
        cast = text(record, "vote")
        code = CAST_CODES.get(cast.lower())
        if code is None:
            unknown += 1
            code = "X"
        state = leg.get("state", "")
        if state == "XX":   # delegates in some early files: "Norton (DC)"
            found = re.search(r"\(([A-Z]{2})\)", label)
            state = found.group(1) if found else state
        bioguide = leg.get("name-id")
        # The Clerk occasionally files a vote under the wrong member's id
        # (Doris Matsui under Robert Matsui's, June 2005): if that id held no
        # seat in this congress, match by name instead.
        if bioguide and not roster.state(bioguide):
            bioguide = roster.match(label, state, date) or bioguide
        bioguide = bioguide or roster.match(label, state, date)
        if state == "XX" and bioguide:   # delegates in many files
            state = roster.state(bioguide) or state
        casts.append(({
            "id": bioguide or f"{state}-{label}",
            "bioguide": bioguide or "",
            "label": label,
            "party": leg.get("party", ""),
            "state": state,
        }, code))
    if not casts or unknown > len(casts) / 2:
        return "skip"
    if unknown:
        log(f"  {unknown} unrecognised positions in {congress}-{session}-{number}; stored as not voting")
    totals = meta.find("vote-totals/totals-by-vote")
    vote = {
        "s": session,
        "n": number,
        "d": date,
        "q": question,
        "t": text(meta, "vote-desc"),
        "doc": text(meta, "legis-num"),
        "r": text(meta, "vote-result"),
        "y": to_int(text(totals, "yea-total")),
        "no": to_int(text(totals, "nay-total")),
        "maj": text(meta, "vote-type"),
    }
    return vote, casts


def load_congress(congress):
    """Load a congress file. Each vote gets "_parties", {member index: party}
    for the members who voted, rebuilt from "pp" and the members list."""
    path = DATA_DIR / f"{congress}.json"
    if not path.exists():
        return {"congress": congress, "years": congress_years(congress), "members": [], "votes": []}
    data = json.loads(path.read_text())
    for vote in data["votes"]:
        exceptions = vote.pop("pp", {})
        vote["_parties"] = {
            i: exceptions.get(str(i), data["members"][i]["party"])
            for i, ch in enumerate(vote["p"]) if ch != NOT_A_MEMBER
        }
    return data


def save_congress(data):
    count = len(data["members"])
    votes = []
    for vote in sorted(data["votes"], key=lambda v: (v["s"], v["n"])):
        vote["p"] = vote["p"].ljust(count, NOT_A_MEMBER)
        out = {k: v for k, v in vote.items() if k != "_parties"}
        pp = {str(i): party for i, party in vote["_parties"].items() if party != data["members"][i]["party"]}
        if pp:
            out["pp"] = pp
        votes.append(out)
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    out = {**data, "votes": votes}
    (DATA_DIR / f"{data['congress']}.json").write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False) + "\n")


def add_vote(data, index, vote, casts, roster, unmatched):
    positions = [NOT_A_MEMBER] * len(data["members"])
    parties = {}
    for info, code in casts:
        key = info["id"]
        if key not in index:
            known = roster.by_bioguide.get(info["bioguide"])
            if known is None:
                unmatched.add(f"{info['label']} ({info['party']}-{info['state']})")
            last = re.sub(r"\s*\(.*?\)|,.*", "", info["label"]).strip()
            data["members"].append({
                "id": key,
                "name": known["name"] if known else last,
                "last": (known["last"] if known else "") or last,
                "party": info["party"],
                "state": info["state"],
                "district": roster.district(info["bioguide"]) if known else None,
                "bioguide": info["bioguide"],
            })
            index[key] = len(data["members"]) - 1
            positions.append(NOT_A_MEMBER)
        i = index[key]
        member = data["members"][i]
        # Party and state as listed on the most recent vote; "pp" keeps earlier parties.
        member["party"], member["state"] = info["party"], info["state"]
        positions[i] = code
        parties[i] = info["party"]
    vote["p"] = "".join(positions)
    vote["_parties"] = parties
    data["votes"].append(vote)


def build_congress(congress, legislators, args):
    by_bioguide, terms = legislators
    roster = Roster(congress, by_bioguide, terms)
    data = load_congress(congress)
    if args.force:
        data["members"], data["votes"], data["complete"] = [], [], []
    index = {m["id"]: i for i, m in enumerate(data["members"])}
    have = {(v["s"], v["n"]) for v in data["votes"]}
    complete_before = list(data.get("complete", []))
    unmatched = set()
    added = failed = 0
    today = dt.date.today().year

    for session, year in enumerate(congress_years(congress), 1):
        if year > today:
            continue
        # A session of a past congress gets no new votes once fully downloaded.
        if session in data.get("complete", []):
            continue
        start = 1
        while True:
            numbers = [n for n in range(start, start + BATCH) if (session, n) not in have]

            def work(number):
                time.sleep(args.delay)
                try:
                    return number, read_vote(congress, session, year, number, roster)
                except RuntimeError as err:
                    log(f"  {err}")
                    return number, None

            with ThreadPoolExecutor(max_workers=args.workers) as pool:
                results = dict(pool.map(work, numbers))
            for number in numbers:
                result = results[number]
                if result is None:
                    failed += 1
                elif isinstance(result, tuple):
                    add_vote(data, index, *result, roster, unmatched)
                    added += 1
            last = start + BATCH - 1
            if results.get(last) == "missing":
                gaps = [n for n in numbers if results[n] == "missing" and n < max(
                    [m for m in numbers if results[m] != "missing"] or [0])]
                if gaps:
                    log(f"  {congress}-{session}: missing roll numbers {gaps}")
                elif congress < current_congress() and not failed:
                    data["complete"] = sorted({*data.get("complete", []), session})
                break
            if added and added % 100 < BATCH:
                save_congress(data)  # checkpoint so an interrupted run resumes
                log(f"  {congress}-{session} ({year}): through roll {last}")
            start += BATCH

    if added or args.force or data.get("complete") != complete_before:
        save_congress(data)
    for who in sorted(unmatched):
        log(f"  not matched to congress-legislators: {who}")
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


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--congress", type=parse_range, help="one congress (119) or a range (110-119)")
    parser.add_argument("--force", action="store_true", help="re-download votes already stored")
    parser.add_argument("--workers", type=int, default=4, help="parallel downloads (default 4)")
    parser.add_argument("--delay", type=float, default=0.25, help="seconds each worker waits per request")
    args = parser.parse_args()

    congresses = args.congress or range(FIRST_CONGRESS, current_congress() + 1)
    legislators = load_legislators()
    log(f"{len(legislators[0])} legislators, {len(legislators[1])} House terms")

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
