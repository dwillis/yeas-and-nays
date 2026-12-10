# Yeas & Nays

A static site for comparing the roll-call voting records of two U.S. senators
who served in the same congress, from the 101st Congress (1989) to the present.

- Overall: how often the pair agreed, how each voted, and agreement by type of vote.
- Votes against party: how often each senator voted against a majority of
  their party's senators who voted Yea or Nay (for independents, the party
  they caucused with).
- Specific votes: a searchable, filterable vote-by-vote list.
- Every view has a shareable URL.

## Data

Everything is stored as JSON in `docs/data/`; there is no database.

| File | Contents |
|---|---|
| `congresses.json` | Index of available congresses |
| `<congress>.json` | Senators, votes and positions for one congress |

Sources:

- Votes: [senate.gov](https://www.senate.gov/legislative/votes_new.htm) vote menus and per-vote XML.
- Senators: [unitedstates/congress-legislators](https://github.com/unitedstates/congress-legislators),
  matched on `id.lis` to the Senate's `lis_member_id`.

In each vote, `p` is a string with one character per senator, in the order of
the file's `members` list: `Y` yea, `N` nay, `G` guilty, `U` not guilty,
`P` present, `X` not voting, `.` not in office for that vote.

## Updating the data

Requires Python 3.9+ and nothing else.

```bash
python3 scripts/build_data.py
```

The script only downloads votes it does not already have. Options:
`--congress 119` or `--congress 110-119` to limit the range, and `--force` to
re-download a congress from scratch.

A GitHub Actions workflow (`.github/workflows/update-data.yml`) runs this daily
and commits any new votes. If senate.gov blocks GitHub's runners, run the
script locally and push.

## Running locally

```bash
python3 -m http.server 8000 --directory docs
```

Then open http://localhost:8000.

## Publishing on GitHub Pages

In the repository's Settings → Pages, choose "Deploy from a branch", branch
`main`, folder `/docs`.
