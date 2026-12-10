# Yeas & Nays

A static site for comparing the roll-call voting records of two members of the
same chamber of Congress who served in the same congress: senators from the
101st Congress (1989) and representatives from the 102nd (1991) to the present.

- Overall: how often the pair agreed, how each voted, and agreement by type of vote.
- Votes against party: how often each member voted against a majority of
  their party's members who voted Yea or Nay (for independents, the party
  they caucused with). Choose just one member to see their votes against party
  on their own.
- Specific votes: a searchable, filterable vote-by-vote list.
- Every view has a shareable URL.

## Data

Everything is stored as JSON in `docs/data/`; there is no database.

| File | Contents |
|---|---|
| `congresses.json` | Index of available Senate congresses |
| `<congress>.json` | Senators, votes and positions for one congress |
| `house/congresses.json` | Index of available House congresses |
| `house/<congress>.json` | Representatives, votes and positions for one congress |

Sources:

- Senate votes: [senate.gov](https://www.senate.gov/legislative/votes_new.htm) vote menus and per-vote XML.
- House votes: the [Clerk of the House](https://clerk.house.gov/Votes)'s per-vote XML
  (`clerk.house.gov/evs/<year>/roll<NNN>.xml`). Quorum calls and Speaker elections are skipped.
- Names and House districts: [unitedstates/congress-legislators](https://github.com/unitedstates/congress-legislators),
  matched on `id.lis` to the Senate's `lis_member_id`, and on bioguide id to the
  Clerk's `name-id`. The Clerk's files before 2003 have no ids, so those
  representatives are matched on last name (including earlier surnames), state
  and dates of service.

In each vote, `p` is a string with one character per member, in the order of
the file's `members` list: `Y` yea (or aye), `N` nay (or no), `G` guilty,
`U` not guilty, `P` present, `X` not voting, `.` not in office for that vote.
House votes may also have `pp`, mapping a member's index to their party on that
vote when it differs from the party in `members` (party switchers).

## Updating the data

Requires Python 3.9+ and nothing else.

```bash
python3 scripts/build_data.py    # Senate
python3 scripts/build_house.py   # House
```

Both scripts only download votes they do not already have. Options:
`--congress 119` or `--congress 110-119` to limit the range, and `--force` to
re-download a congress from scratch. The first full House run fetches about
20,000 files and takes around an hour.

A GitHub Actions workflow (`.github/workflows/update-data.yml`) runs both daily
and commits any new votes. If senate.gov or clerk.house.gov blocks GitHub's
runners, run the scripts locally and push.

## Running locally

```bash
python3 -m http.server 8000 --directory docs
```

Then open http://localhost:8000.

## Publishing on GitHub Pages

In the repository's Settings → Pages, choose "Deploy from a branch", branch
`main`, folder `/docs`.
