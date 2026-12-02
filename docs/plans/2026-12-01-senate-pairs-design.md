# Yeas & Nays: design

A static GitHub Pages site for comparing how two senators voted in the same congress.

## Data

- Senators: `unitedstates/congress-legislators`, matched on `id.lis` == `lis_member_id`.
- Votes: senate.gov vote menus (`vote_menu_<congress>_<session>.xml`) and per-vote XML.
- Coverage: 101st Congress (1989), the earliest published as XML, to the present.
- Storage: JSON only, in `docs/data/`.
  - `congresses.json`: index of congresses.
  - `<congress>.json`: `members` (LIS id, name, party, state, bioguide) and `votes`.
    Each vote has `s` session, `n` number, `d` ISO date, `q` question, `t` title,
    `doc` measure, `r` result, `y`/`no` tally, `maj` majority required, optional
    `tb` tie-breaker, and `p`, a string with one character per member in
    `members` order: `Y` yea, `N` nay, `G` guilty, `U` not guilty, `P` present,
    `X` not voting, `.` not a member at the time.

## Build

`scripts/build_data.py` (Python standard library only) reads each session menu
and downloads only votes not already stored. Unmatched LIS ids fall back to the
name in the Senate XML and are logged.

## Site

Plain HTML/CSS/JS in `docs/`, no build step. Pick a congress and two senators;
the browser loads one congress file and computes agreement, a breakdown by vote
type, and a filterable vote-by-vote list. State lives in the URL hash.

## Automation

`.github/workflows/update-data.yml` runs the script daily and commits new data.
Pages serves `docs/` from `main`. If senate.gov blocks GitHub's runners, run the
script locally and push.
