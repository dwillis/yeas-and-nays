"use strict";

/* Yeas & Nays: loads one JSON file per chamber and congress and compares two
   members entirely in the browser. Selection and filters live in the URL hash. */

const PAGE_SIZE = 200;
const SENATE_VOTE_URL = "https://www.senate.gov/legislative/LIS/roll_call_votes";
const HOUSE_VOTE_URL = "https://clerk.house.gov/Votes";

// Per-chamber settings. The Senate is the default and has no "ch" in the URL.
const CHAMBERS = {
  senate: { name: "Senate", dir: "data/", one: "senator", many: "senators" },
  house: { name: "House", dir: "data/house/", one: "representative", many: "representatives" },
};

// Position codes written by scripts/build_data.py.
const POSITIONS = {
  Y: { label: "Yea", side: "yea" },
  N: { label: "Nay", side: "nay" },
  G: { label: "Guilty", side: "yea" },
  U: { label: "Not Guilty", side: "nay" },
  P: { label: "Present", side: null },
  X: { label: "Not Voting", side: null },
};
const NOT_A_MEMBER = ".";

// Only these labels are parties for "votes against party".
const PARTY_NAMES = { D: "Democrats", R: "Republicans" };

// Independents, by bioguide id, measured against the party they caucused with:
// a party code, or [party code, first congress] when the caucusing began later.
// Independents not listed (such as Sen. Dean Barkley) caucused with neither party.
const CAUCUS = {
  G000280: ["R", 107],   // Rep. Virgil Goode (independent 2000–02; joined the Republican conference in 2001)
  J000072: "D",   // Sen. Jim Jeffords
  L000304: "D",   // Sen. Joseph Lieberman
  S000033: "D",   // Bernard Sanders, in the House and the Senate
  K000383: "D",   // Sen. Angus King
  M001183: "D",   // Sen. Joe Manchin (independent from 2024)
  S001191: "D",   // Sen. Kyrsten Sinema (independent from 2022)
  S001177: "D",   // Del. Gregorio Kilili Camacho Sablan (Northern Mariana Islands)
  P000596: "D",   // Res. Comm. Pedro Pierluisi (Puerto Rico; New Progressive Party)
};

// A member's party on one vote. House files record party switches per vote in
// "pp"; otherwise the members list holds the party.
function partyOnVote(vote, index) {
  return vote.pp?.[index] ?? data.members[index].party;
}

// The party a member's vote is measured against, or undefined.
function partyOf(party, member) {
  if (PARTY_NAMES[party]) return party;
  const caucus = CAUCUS[member.bioguide];
  if (Array.isArray(caucus)) return data.congress >= caucus[1] ? caucus[0] : undefined;
  return caucus;
}

const TYPES = ["Passage", "Amendment", "Nomination", "Cloture", "Procedural", "Impeachment", "Other"];

const $ = (id) => document.getElementById(id);
const els = {
  chamber: $("chamber"), labelA: $("label-a"), labelB: $("label-b"), congress: $("congress"), a: $("senator-a"), b: $("senator-b"), swap: $("swap"),
  status: $("status"), summary: $("summary"), votesSection: $("votes-section"),
  pct: $("pct"), pairTitle: $("pair-title"), pairSub: $("pair-sub"),
  bar: $("bar"), legend: $("legend"), matrix: $("matrix"), types: $("types"),
  search: $("search"), fAgree: $("filter-agree"), fType: $("filter-type"), fSession: $("filter-session"),
  seeDisagree: $("see-disagree"), margins: $("margins"), partyLine: $("party-line"), pairOnly: $("pair-only"),
  matrixTitle: $("matrix-title"), typesTitle: $("types-title"),
  share: $("share"), shareDownload: $("share-download"), shareNative: $("share-native"), shareLink: $("share-link"),
  count: $("count"), voteHead: $("vote-head"), votes: $("votes"), more: $("more"), updated: $("updated"),
};

// Member pickers are type-ahead inputs backed by one shared datalist.
const memberLabels = new Map();   // member id -> text shown in the picker
const memberByLabel = new Map();  // text shown in the picker -> member id

const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
function scrollToVotes() {
  els.votesSection.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth" });
}

const cache = new Map();   // "chamber/congress" -> data
const indexes = {};        // chamber -> congresses.json entries
let index = [];            // congresses.json entries for the current chamber
let data = null;           // current congress data
let rows = [];             // comparison rows for the current pair, or one member's votes
let solo = false;          // true when only one member is chosen
let shown = PAGE_SIZE;
let card = null;           // figures for the current pair's share image

const state = { ch: "", c: "", a: "", b: "", q: "", f: "", t: "", s: "" };

const chamber = () => CHAMBERS[state.ch] || CHAMBERS.senate;

/* ---------- helpers ---------- */

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
  ));
}

function ordinal(n) {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return n + "th";
  return n + (["th", "st", "nd", "rd"][n % 10] || "th");
}

function pct(part, whole) {
  return whole ? Math.round((part / whole) * 100) : null;
}

function formatDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

function houseVoteType(question, title) {
  const q = question.toLowerCase();
  if (/impeach/.test(q) || /^impeaching/i.test(title)) return "Impeachment";
  // Procedural first: "recommit conference report" is not passage.
  if (/recommit|commit with|previous question|prev ques|table|adjourn|journal|rise|instruct|reconsider|consideration|ruling of the chair|appeal|point of order|question of privilege|closing portions|hour of meeting|go to conference|engrossment/.test(q)) return "Procedural";
  if (/passage|pass,|suspend (the )?rules|supend|concur|agree(ing)? to the (joint |concurrent )?resolution|conference report|override|objections? of the president/.test(q)) return "Passage";
  if (/amendment|amdt|substitute/.test(q)) return "Amendment";
  if (/motion/.test(q)) return "Procedural";
  return "Other";
}

function voteType(question) {
  const q = question.toLowerCase();
  if (q.includes("cloture")) return "Cloture";
  if (q.includes("guilty") || q.includes("impeach")) return "Impeachment";
  if (/amendment|amdt/.test(q)) return "Amendment";
  if (q.includes("nomination")) return "Nomination";
  if (/passage|on the (joint |concurrent )?resolution|conference report|on the bill|treaty|ratification|veto/.test(q)) return "Passage";
  if (/motion|point of order|appeal|decision of the chair|germane/.test(q)) return "Procedural";
  return "Other";
}

function voteUrl(vote) {
  if (state.ch === "house") return `${HOUSE_VOTE_URL}/${data.years[vote.s - 1]}${vote.n}`;
  const c = data.congress;
  return `${SENATE_VOTE_URL}/vote${c}${vote.s}/vote_${c}_${vote.s}_${String(vote.n).padStart(5, "0")}.htm`;
}

// "D-MD" for senators, "D-MD-5" or "R-WY-AL" for representatives.
const TERRITORIES = new Set(["DC", "PR", "GU", "VI", "AS", "MP"]);

function seat(m) {
  if (m.district === undefined || m.district === null || TERRITORIES.has(m.state)) return `${m.party}-${m.state}`;
  return `${m.party}-${m.state}-${m.district === 0 ? "AL" : m.district}`;
}

function memberLabel(m) {
  return `${esc(m.name)} <span class="party party-${esc(m.party)}">(${esc(seat(m))})</span>`;
}

function chip(code) {
  const pos = POSITIONS[code];
  if (!pos) return `<span class="chip chip-none">Not in office</span>`;
  return `<span class="chip chip-${pos.side || "none"}">${pos.label}</span>`;
}

/* ---------- URL state ---------- */

function readHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  for (const key of Object.keys(state)) state[key] = params.get(key) || "";
}

function writeHash() {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(state)) if (value) params.set(key, value);
  const next = "#" + params.toString();
  if (next !== location.hash) history.replaceState(null, "", next === "#" ? location.pathname : next);
}

/* ---------- loading ---------- */

async function getJSON(path) {
  const resp = await fetch(path);
  if (!resp.ok) throw new Error(`${path}: HTTP ${resp.status}`);
  return resp.json();
}

async function loadIndex() {
  const key = state.ch || "senate";
  if (!indexes[key]) indexes[key] = (await getJSON(`${chamber().dir}congresses.json`)).congresses;
  return indexes[key];
}

async function loadCongress(number) {
  const key = `${state.ch || "senate"}/${number}`;
  if (!cache.has(key)) {
    const loaded = await getJSON(`${chamber().dir}${number}.json`);
    const house = state.ch === "house";
    loaded.votes.forEach((v) => {
      v.type = house ? houseVoteType(v.q, v.t) : voteType(v.q);
      v.haystack = `${v.q} ${v.t} ${v.doc} ${v.r} ${v.n}`.toLowerCase();
    });
    loaded.byId = new Map(loaded.members.map((m, i) => [m.id, i]));
    loaded.votes.forEach((v) => { v.partyPos = partyPositions(v, loaded.members); });
    cache.set(key, loaded);
  }
  return cache.get(key);
}

function fillCongresses() {
  els.congress.innerHTML = index.slice().reverse().map((c) => (
    `<option value="${c.congress}">${ordinal(c.congress)} Congress (${c.years[0]}–${c.years[1]})</option>`
  )).join("");
}

function fillMembers() {
  const sorted = data.members
    .slice()
    .sort((x, y) => x.last.localeCompare(y.last) || x.name.localeCompare(y.name));
  memberLabels.clear();
  memberByLabel.clear();
  for (const m of sorted) {
    let text = `${m.name} (${seat(m)})`;
    if (memberByLabel.has(text)) text += ` #${m.id}`;   // two members with the same name and seat
    memberLabels.set(m.id, text);
    memberByLabel.set(text, m.id);
  }
  $("members-list").innerHTML = [...memberByLabel.keys()].map((text) => `<option value="${esc(text)}"></option>`).join("");
  els.a.placeholder = els.b.placeholder = `Type a name or choose a ${chamber().one}`;
  if (!data.byId.has(state.a)) state.a = "";
  if (!data.byId.has(state.b)) state.b = "";
  setPicker(els.a, state.a);
  setPicker(els.b, state.b);
}

function setPicker(input, id) {
  input.value = memberLabels.get(id) || "";
}

// A picker commits when its text matches a member. Clearing it removes the
// member; text that matches nobody reverts to the last choice.
function readPicker(input, key) {
  const text = input.value.trim();
  if (!text) state[key] = "";
  else if (memberByLabel.has(text)) state[key] = memberByLabel.get(text);
  else {
    const matches = [...memberByLabel].filter(([label]) => label.toLowerCase().includes(text.toLowerCase()));
    if (matches.length === 1) state[key] = matches[0][1];   // one member fits what was typed
  }
  setPicker(input, state[key]);
}

function fillFilters() {
  const sessions = [...new Set(data.votes.map((v) => v.s))].sort();
  els.fSession.innerHTML = `<option value="">Both sessions</option>` + sessions.map((s) => (
    `<option value="${s}">${data.years[s - 1] ?? "Session " + s}</option>`
  )).join("");
  if (sessions.length < 2) els.fSession.innerHTML = els.fSession.innerHTML.replace("Both sessions", "All");
  const types = TYPES.filter((t) => data.votes.some((v) => v.type === t));
  els.fType.innerHTML = `<option value="">All types</option>` + types.map((t) => `<option>${t}</option>`).join("");
  if (state.s && !sessions.includes(Number(state.s))) state.s = "";
  if (state.t && !types.includes(state.t)) state.t = "";
  els.search.value = state.q;
  els.fAgree.value = state.f;
  els.fType.value = state.t;
  els.fSession.value = state.s;
}

/* ---------- comparison ---------- */

// For each party, the side a majority of its members who voted Yea or Nay took.
// A tie, or no members voting, means the party has no position on that vote.
function partyPositions(vote, members) {
  const tally = {};
  for (let i = 0; i < vote.p.length; i++) {
    const side = POSITIONS[vote.p[i]]?.side;
    const party = vote.pp?.[i] ?? members[i].party;
    if (!side || !PARTY_NAMES[party]) continue;
    const t = tally[party] || (tally[party] = { yea: 0, nay: 0 });
    t[side]++;
  }
  const result = {};
  for (const [party, t] of Object.entries(tally)) {
    if (t.yea !== t.nay) result[party] = t.yea > t.nay ? "yea" : "nay";
  }
  return result;
}

// "against", "with", or null when the member did not vote or their party took no side.
function partyLine(vote, side, index) {
  const partySide = vote.partyPos[partyOf(partyOnVote(vote, index), data.members[index])];
  if (!side || !partySide) return null;
  return side === partySide ? "with" : "against";
}

function compare() {
  const ia = data.byId.get(state.a);
  const ib = data.byId.get(state.b);
  rows = [];
  for (const vote of data.votes) {
    const ca = vote.p[ia] || NOT_A_MEMBER;
    const cb = vote.p[ib] || NOT_A_MEMBER;
    if (ca === NOT_A_MEMBER || cb === NOT_A_MEMBER) continue;   // not serving together
    const sa = POSITIONS[ca]?.side;
    const sb = POSITIONS[cb]?.side;
    const outcome = sa && sb ? (sa === sb ? "agree" : "disagree") : "missed";
    rows.push({ vote, ca, cb, sa, sb, outcome, pa: partyLine(vote, sa, ia), pb: partyLine(vote, sb, ib) });
  }
  rows.reverse();   // newest first
}

function renderSummary() {
  const a = data.members[data.byId.get(state.a)];
  const b = data.members[data.byId.get(state.b)];
  const n = { agree: 0, disagree: 0, missed: 0, yy: 0, yn: 0, ny: 0, nn: 0, aMissed: 0, bMissed: 0 };
  const byType = new Map(TYPES.map((t) => [t, { agree: 0, both: 0 }]));
  const margin = { agree: 0, disagree: 0 };   // summed |yeas - nays|
  const ia = data.byId.get(state.a);
  const ib = data.byId.get(state.b);
  const party = {};
  for (const [key, i] of [["a", ia], ["b", ib]]) {
    party[key] = { against: 0, counted: 0, parties: new Set(), unaffiliated: 0, index: i };
  }

  for (const row of rows) {
    n[row.outcome]++;
    for (const key of ["a", "b"]) {
      const p = party[key];
      if (!row["s" + key]) continue;
      const measured = partyOf(partyOnVote(row.vote, p.index), data.members[p.index]);
      if (!measured) { p.unaffiliated++; continue; }
      p.parties.add(measured);
      const line = row["p" + key];
      if (!line) continue;
      p.counted++;
      if (line === "against") p.against++;
    }
    if (!row.sa) n.aMissed++;
    if (!row.sb) n.bMissed++;
    if (row.outcome === "missed") continue;
    margin[row.outcome] += Math.abs(row.vote.y - row.vote.no);
    n[(row.sa === "yea" ? "y" : "n") + (row.sb === "yea" ? "y" : "n")]++;
    const type = byType.get(row.vote.type);
    type.both++;
    if (row.outcome === "agree") type.agree++;
  }

  const both = n.agree + n.disagree;
  const share = pct(n.agree, both);
  els.pct.textContent = share === null ? "–" : share + "%";
  els.pairTitle.innerHTML = `${memberLabel(a)} and ${memberLabel(b)}`;

  const label = `${ordinal(data.congress)} Congress`;
  const many = chamber().many;
  if (!rows.length) {
    els.pairSub.textContent = `These ${many} did not serve at the same time in the ${label}.`;
  } else if (!both) {
    els.pairSub.textContent = `There were no votes in the ${label} where both ${many} voted.`;
  } else {
    els.pairSub.textContent = `voted the same way on ${n.agree.toLocaleString()} of the ${both.toLocaleString()} roll-call votes both took part in during the ${label}.`;
  }

  const total = rows.length || 1;
  els.bar.innerHTML = ["agree", "disagree", "missed"].map((k) => (
    n[k] ? `<span class="seg-${k}" style="flex:${n[k] / total}"></span>` : ""
  )).join("");
  els.bar.setAttribute("aria-label", `${n.agree} agreed, ${n.disagree} disagreed, ${n.missed} where one or both did not vote`);
  const legendItem = (key, label) => `
    <li style="--c:var(--${key})">${n[key]
      ? `<button type="button" data-outcome="${key}" title="Show these votes"><b>${n[key].toLocaleString()}</b> ${label}</button>`
      : `<b>0</b> ${label}`}</li>`;
  els.legend.innerHTML = legendItem("agree", "agreed") + legendItem("disagree", "disagreed") +
    legendItem("missed", "one or both did not vote");
  els.seeDisagree.hidden = !n.disagree;
  els.seeDisagree.dataset.outcome = "disagree";
  els.seeDisagree.textContent = n.disagree === 1
    ? "See the 1 vote they disagreed on ↓"
    : `See the ${n.disagree.toLocaleString()} votes they disagreed on ↓`;

  els.matrix.innerHTML = `
    <tr><th class="corner">${esc(a.last)} ↓ &nbsp; ${esc(b.last)} →</th><th>Yea</th><th>Nay</th></tr>
    <tr><td>${esc(a.last)} Yea</td><td class="cell-agree">${n.yy}</td><td class="cell-disagree">${n.yn}</td></tr>
    <tr><td>${esc(a.last)} Nay</td><td class="cell-disagree">${n.ny}</td><td class="cell-agree">${n.nn}</td></tr>
    <tr><td>${esc(a.last)} did not vote</td><td colspan="2">${n.aMissed}</td></tr>
    <tr><td>${esc(b.last)} did not vote</td><td colspan="2">${n.bMissed}</td></tr>`;

  els.types.innerHTML = `<tr><th>Type</th><th>Agreed</th><th>Both voted</th><th>Rate</th><th></th></tr>` +
    TYPES.filter((t) => byType.get(t).both).map((t) => {
      const { agree, both: typeBoth } = byType.get(t);
      const rate = pct(agree, typeBoth);
      return `<tr>
        <td><button type="button" data-type="${t}">${t}</button></td>
        <td>${agree}</td><td>${typeBoth}</td><td>${rate}%</td>
        <td class="meter"><span class="track"><i style="width:${rate}%"></i></span></td>
      </tr>`;
    }).join("");

  const avgMargin = (key) => (n[key] ? (margin[key] / n[key]).toFixed(1) : "–");
  els.margins.hidden = !both;
  els.margins.innerHTML = `
    <div class="stat" style="--c:var(--agree)">
      <b>${avgMargin("agree")}</b>
      <span>average margin, in votes, on the ${n.agree.toLocaleString()} roll calls where they agreed</span>
    </div>
    <div class="stat" style="--c:var(--disagree)">
      <b>${avgMargin("disagree")}</b>
      <span>average margin, in votes, on the ${n.disagree.toLocaleString()} roll calls where they disagreed</span>
    </div>`;

  els.partyLine.innerHTML = [["a", a], ["b", b]].map(([key, m]) => partyStat(key, m, party[key])).join("");

  setShowOptions([
    ["", "All votes"], ["agree", "Agreed"], ["disagree", "Disagreed"], ["missed", "One or both did not vote"],
    ["party-a", `${a.last} voted against party`], ["party-b", `${b.last} voted against party`],
  ]);
  els.pairOnly.hidden = false;
  els.matrixTitle.textContent = "How they voted";
  els.typesTitle.textContent = "By type of vote";

  card = { a, b, n, both, share };
  els.share.hidden = !both;
  els.shareDownload.hidden = false;
  els.shareNative.hidden = !canShareFiles();

  els.voteHead.innerHTML = `<span>Date</span><span>Question</span>
    <span class="who">${esc(a.last)}</span><span class="who">${esc(b.last)}</span>`;
  els.summary.hidden = false;
  els.votesSection.hidden = !rows.length;
}

// The "Show" filter's options for the current mode, keeping the choice if it still applies.
function setShowOptions(options) {
  els.fAgree.innerHTML = options.map(([value, label]) => `<option value="${value}">${esc(label)}</option>`).join("");
  if (!options.some(([value]) => value === state.f)) state.f = "";
  els.fAgree.value = state.f;
}

/* ---------- one member ---------- */

function soloIndex() {
  return data.byId.get(state.a || state.b);
}

// Every vote the member was in office for, with how it relates to their party.
// outcome: "with" or "against" their party, "nopos" (voted, but no party
// position to measure against) or "missed" (Present or Not Voting).
function compareSolo() {
  const i = soloIndex();
  rows = [];
  for (const vote of data.votes) {
    const code = vote.p[i] || NOT_A_MEMBER;
    if (code === NOT_A_MEMBER) continue;
    const side = POSITIONS[code]?.side;
    const line = partyLine(vote, side, i);
    rows.push({ vote, ca: code, sa: side, pa: line, outcome: line || (side ? "nopos" : "missed") });
  }
  rows.reverse();   // newest first
}

function renderSoloSummary() {
  const i = soloIndex();
  const m = data.members[i];
  const n = { with: 0, against: 0, nopos: 0, missed: 0, Y: 0, N: 0, P: 0, X: 0 };
  const parties = new Set();
  let unaffiliated = 0;
  const byType = new Map(TYPES.map((t) => [t, { against: 0, counted: 0 }]));

  for (const row of rows) {
    n[row.outcome]++;
    n[{ G: "Y", U: "N" }[row.ca] || row.ca]++;
    if (!row.sa) continue;
    const measured = partyOf(partyOnVote(row.vote, i), m);
    if (measured) parties.add(measured); else unaffiliated++;
    if (!row.pa) continue;
    const type = byType.get(row.vote.type);
    type.counted++;
    if (row.pa === "against") type.against++;
  }

  const counted = n.with + n.against;
  const rate = pct(n.against, counted);
  const label = `${ordinal(data.congress)} Congress`;
  els.pct.textContent = rate === null ? "–" : rate + "%";
  els.pairTitle.innerHTML = memberLabel(m);
  if (counted) {
    const partyName = [...parties].map((p) => PARTY_NAMES[p]).join(" or ");
    const caucus = !PARTY_NAMES[m.party] && partyOf(m.party, m) ? `, the party ${m.last} caucused with,` : "";
    const switched = parties.size > 1 ? " (each vote measured against the party they belonged to at the time)" : "";
    const skipped = unaffiliated ? " Votes cast as an independent who did not caucus with either party are not counted." : "";
    els.pairSub.textContent = `voted against a majority of ${partyName}${caucus} on ${n.against.toLocaleString()} of the ${counted.toLocaleString()} roll-call votes where they voted and the party took a side${switched}, during the ${label}.${skipped}`;
  } else if (unaffiliated) {
    els.pairSub.textContent = `voted as an independent who did not caucus with either party during the ${label}, so there is no party to vote against.`;
  } else {
    els.pairSub.textContent = `cast no Yea or Nay votes on which their party took a side during the ${label}.`;
  }

  const total = rows.length || 1;
  const other = n.nopos + n.missed;
  els.bar.innerHTML = [["agree", n.with], ["disagree", n.against], ["missed", other]].map(([cls, count]) => (
    count ? `<span class="seg-${cls}" style="flex:${count / total}"></span>` : ""
  )).join("");
  els.bar.setAttribute("aria-label", `${n.with} with party, ${n.against} against party, ${other} not counted`);
  const legendItem = (color, key, text) => `
    <li style="--c:var(--${color})">${n[key]
      ? `<button type="button" data-outcome="${key}" title="Show these votes"><b>${n[key].toLocaleString()}</b> ${text}</button>`
      : `<b>0</b> ${text}`}</li>`;
  els.legend.innerHTML = legendItem("agree", "with", "with party") + legendItem("disagree", "against", "against party") +
    legendItem("missed", "missed", "did not vote") +
    (n.nopos ? `<li style="--c:var(--missed)"><b>${n.nopos.toLocaleString()}</b> voted, but no party position</li>` : "");
  els.seeDisagree.hidden = !n.against;
  els.seeDisagree.dataset.outcome = "against";
  els.seeDisagree.textContent = n.against === 1
    ? "See the 1 vote against party ↓"
    : `See the ${n.against.toLocaleString()} votes against party ↓`;

  els.pairOnly.hidden = true;
  els.matrixTitle.textContent = "How they voted";
  els.matrix.innerHTML = `<tr><th>Position</th><th>Votes</th></tr>` +
    [["Y", "Yea"], ["N", "Nay"], ["P", "Present"], ["X", "Not Voting"]].map(([code, text]) => (
      `<tr><td>${text}</td><td>${n[code].toLocaleString()}</td></tr>`
    )).join("");

  els.typesTitle.textContent = "Votes against party, by type";
  els.types.innerHTML = `<tr><th>Type</th><th>Against</th><th>Counted</th><th>Rate</th><th></th></tr>` +
    TYPES.filter((t) => byType.get(t).counted).map((t) => {
      const { against, counted: typeCounted } = byType.get(t);
      const typeRate = pct(against, typeCounted);
      return `<tr>
        <td><button type="button" data-type="${t}">${t}</button></td>
        <td>${against}</td><td>${typeCounted}</td><td>${typeRate}%</td>
        <td class="meter"><span class="track"><i style="width:${100 - typeRate}%"></i></span></td>
      </tr>`;
    }).join("");

  setShowOptions([["", "All votes"], ["against", "Against party"], ["with", "With party"], ["missed", "Did not vote"]]);

  card = null;
  els.share.hidden = false;
  els.shareDownload.hidden = els.shareNative.hidden = true;   // the share image is for pairs

  els.voteHead.innerHTML = `<span>Date</span><span>Question</span><span class="who">${esc(m.last)}</span>`;
  els.summary.hidden = false;
  els.votesSection.hidden = !rows.length;
}

function partyStat(key, m, { against, counted, parties, unaffiliated }) {
  const color = `var(--${{ D: "dem", R: "rep" }[m.party] || "ind"})`;
  if (!parties.size) {
    return `<div class="stat" style="--c:${color}">
      <b>–</b>
      <span>${esc(m.last)} ${unaffiliated ? "voted as an independent who did not caucus with either party, so there is no party to vote against" : "cast no Yea or Nay votes"}</span>
    </div>`;
  }
  const partyName = [...parties].map((p) => PARTY_NAMES[p]).join(" or ");
  const caucus = !PARTY_NAMES[m.party] && partyOf(m.party, m) ? `, the party ${esc(m.last)} caucused with` : "";
  const switched = parties.size > 1 ? " (each vote is measured against the party they belonged to at the time)" : "";
  const skipped = unaffiliated ? ` Votes cast as an independent who did not caucus with either party are not counted.` : "";
  if (!counted) {
    return `<div class="stat" style="--c:${color}">
      <b>–</b>
      <span>${esc(m.last)} cast no Yea or Nay votes on which ${partyName} took a side</span>
    </div>`;
  }
  const count = against
    ? `<button type="button" data-outcome="party-${key}" title="Show these votes">${against.toLocaleString()}</button>`
    : "0";
  return `<div class="stat" style="--c:${color}">
      <b>${count}</b>
      <span>votes ${esc(m.last)} cast against a majority of ${partyName}${caucus}${switched}, out of ${counted.toLocaleString()} where ${esc(m.last)} voted and the party took a side (${pct(against, counted)}%).${skipped}</span>
    </div>`;
}

function matchesShow(row) {
  if (!state.f) return true;
  if (solo) return row.outcome === state.f;
  if (state.f === "party-a") return row.pa === "against";
  if (state.f === "party-b") return row.pb === "against";
  return row.outcome === state.f;
}

function partyChip(code, line) {
  return chip(code) + (line === "against" ? `<span class="against" title="Voted against a majority of their party">Against party</span>` : "");
}

const SOLO_CLASS = { with: "agree", against: "disagree", nopos: "missed", missed: "missed" };

function renderVotes() {
  const a = data.members[solo ? soloIndex() : data.byId.get(state.a)];
  const b = solo ? null : data.members[data.byId.get(state.b)];
  const terms = state.q.toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = rows.filter((row) => (
    matchesShow(row) &&
    (!state.t || row.vote.type === state.t) &&
    (!state.s || row.vote.s === Number(state.s)) &&
    terms.every((term) => row.vote.haystack.includes(term))
  ));

  els.count.textContent = filtered.length === rows.length
    ? `${rows.length.toLocaleString()} votes while ${solo ? "in office" : "both were in office"}`
    : `${filtered.length.toLocaleString()} of ${rows.length.toLocaleString()} votes match`;

  els.votes.innerHTML = filtered.slice(0, shown).map(({ vote, ca, cb, pa, pb, outcome }) => `
    <li class="vote is-${solo ? SOLO_CLASS[outcome] : outcome}">
      <div class="when">
        <a href="${voteUrl(vote)}" target="_blank" rel="noopener">Vote ${vote.n}</a>
        ${esc(formatDate(vote.d))}
      </div>
      <div class="what">
        <div class="q">${esc(vote.q)}${vote.doc ? ` <span class="doc">· ${esc(vote.doc)}</span>` : ""}</div>
        ${vote.t ? `<p class="title">${esc(vote.t)}</p>` : ""}
        <p class="result">${esc(vote.r)} (${vote.y}–${vote.no})${vote.tb ? ` · Tie-breaker: ${esc(vote.tb)}` : ""}</p>
      </div>
      <div class="pos"><small>${esc(a.last)}</small>${partyChip(ca, pa)}</div>
      ${solo ? "" : `<div class="pos"><small>${esc(b.last)}</small>${partyChip(cb, pb)}</div>`}
    </li>`).join("") || `<li class="empty">No votes match these filters.</li>`;

  els.more.hidden = filtered.length <= shown;
  els.more.textContent = `Show more (${(filtered.length - shown).toLocaleString()} remaining)`;
}

// A real member to suggest: the one who cast the most Yea or Nay votes in this
// congress, so the example has a full record to show. Ties go to the first by name.
function exampleMember() {
  const counts = new Array(data.members.length).fill(0);
  for (const vote of data.votes) {
    for (let i = 0; i < counts.length; i++) if (POSITIONS[vote.p[i]]?.side) counts[i]++;
  }
  let best = 0;
  for (let i = 1; i < counts.length; i++) {
    if (counts[i] > counts[best] || (counts[i] === counts[best] && data.members[i].last < data.members[best].last)) best = i;
  }
  return data.members[best];
}

function render() {
  writeHash();
  if (!state.a && !state.b) {
    els.summary.hidden = els.votesSection.hidden = true;
    const example = exampleMember();
    els.status.innerHTML = `Choose a ${chamber().one} to see their votes against party, or two to compare. For example, ` +
      `<button type="button" class="example" data-id="${esc(example.id)}">${esc(memberLabels.get(example.id))}</button>.`;
    return;
  }
  solo = !state.a || !state.b;
  els.votesSection.classList.toggle("solo", solo);
  els.pct.classList.toggle("pct-against", solo);
  if (solo) {
    els.status.textContent = "";
    compareSolo();
    renderSoloSummary();
    renderVotes();
    return;
  }
  if (state.a === state.b) {
    els.summary.hidden = els.votesSection.hidden = true;
    els.status.textContent = `Choose two different ${chamber().many}.`;
    return;
  }
  els.status.textContent = "";
  compare();
  renderSummary();
  renderVotes();
}

/* ---------- share image ---------- */

// The card always uses the light palette so it looks the same wherever it is posted.
const CARD = {
  w: 1200, h: 630, pad: 64,
  bg: "#f7f5f0", ink: "#1d1f24", muted: "#646a73", line: "#dedad0",
  agree: "#2f7f79", disagree: "#c9662b", missed: "#b9b6ad",
  party: { D: "#2f6fbd", R: "#c8413b" }, otherParty: "#7a5aa6",
  serif: 'Georgia, "Times New Roman", serif',
  sans: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
};

function pairUrl() {
  const params = new URLSearchParams({ c: state.c });
  if (state.a) params.set("a", state.a);
  if (state.b) params.set("b", state.b);
  if (state.ch) params.set("ch", state.ch);
  return `${location.origin}${location.pathname}#${params}`;
}

function drawCard() {
  const { a, b, n, both, share } = card;
  const canvas = document.createElement("canvas");
  canvas.width = CARD.w;
  canvas.height = CARD.h;
  const ctx = canvas.getContext("2d");
  const right = CARD.w - CARD.pad;
  const text = (str, x, y, font, color, align = "left") => {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(str, x, y);
  };

  ctx.fillStyle = CARD.bg;
  ctx.fillRect(0, 0, CARD.w, CARD.h);
  ctx.fillStyle = CARD.agree;
  ctx.fillRect(0, 0, CARD.w, 12);

  // Header
  text("YEAS & NAYS", CARD.pad, 92, `700 26px ${CARD.sans}`, CARD.muted);
  text(`${chamber().name} · ${ordinal(data.congress)} Congress (${data.years[0]}–${data.years[1]})`, right, 92, `26px ${CARD.sans}`, CARD.muted, "right");

  // Agreement rate
  const pctSize = share === 100 ? 150 : 190;
  text(`${share}%`, CARD.pad - 6, 305, `700 ${pctSize}px ${CARD.serif}`, CARD.agree);
  const pctWidth = ctx.measureText(`${share}%`).width;

  // Names, shrunk together until both fit the column
  const nameX = Math.max(520, CARD.pad + pctWidth + 36);
  const nameWidth = right - nameX;
  const tag = (m) => ` (${seat(m)})`;
  let size = 56;
  const widest = () => {
    ctx.font = `700 ${size}px ${CARD.serif}`;
    return Math.max(...[a, b].map((m) => ctx.measureText(m.name + tag(m)).width));
  };
  while (size > 26 && widest() > nameWidth) size -= 2;
  const drawName = (m, y) => {
    text(m.name, nameX, y, `700 ${size}px ${CARD.serif}`, CARD.ink);
    const offset = ctx.measureText(m.name).width;
    text(tag(m), nameX + offset, y, `700 ${size}px ${CARD.serif}`, CARD.party[m.party] || CARD.otherParty);
  };
  drawName(a, 200);
  text("and", nameX, 252, `italic 30px ${CARD.serif}`, CARD.muted);
  drawName(b, 318);

  // Sentence
  text(
    `Voted the same way on ${n.agree.toLocaleString()} of ${both.toLocaleString()} roll-call votes both took part in`,
    CARD.pad, 418, `30px ${CARD.sans}`, CARD.ink,
  );

  // Bar
  const barY = 448, barH = 36, barW = right - CARD.pad;
  const total = n.agree + n.disagree + n.missed;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(CARD.pad, barY, barW, barH, barH / 2);
  ctx.clip();
  let x = CARD.pad;
  for (const key of ["agree", "disagree", "missed"]) {
    const width = (n[key] / total) * barW;
    ctx.fillStyle = CARD[key];
    ctx.fillRect(x, barY, width, barH);
    x += width;
    if (width) { ctx.fillStyle = CARD.bg; ctx.fillRect(x - 2, barY, 2, barH); }
  }
  ctx.restore();

  // Legend
  x = CARD.pad;
  const legend = [["agree", "agreed"], ["disagree", "disagreed"], ["missed", "one or both did not vote"]];
  for (const [key, label] of legend) {
    ctx.fillStyle = CARD[key];
    ctx.fillRect(x, 512, 18, 18);
    const count = n[key].toLocaleString();
    text(count, x + 28, 530, `700 24px ${CARD.sans}`, CARD.ink);
    const countWidth = ctx.measureText(count).width;
    text(label, x + 36 + countWidth, 530, `24px ${CARD.sans}`, CARD.muted);
    x += 36 + countWidth + ctx.measureText(label).width + 40;
  }

  // Footer
  ctx.fillStyle = CARD.line;
  ctx.fillRect(CARD.pad, 558, barW, 1);
  const site = (location.host + location.pathname).replace(/\/(index\.html)?$/, "");
  text(site, CARD.pad, 596, `22px ${CARD.sans}`, CARD.muted);
  const asOf = data.votes.reduce((latest, v) => (v.d > latest ? v.d : latest), "");
  text(`As of ${formatDate(asOf)} · Vote data: ${state.ch === "house" ? "clerk.house.gov" : "senate.gov"}`, right, 596, `22px ${CARD.sans}`, CARD.muted, "right");
  return canvas;
}

function cardFile() {
  const slug = (m) => m.last.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const name = `yeas-and-nays-${state.ch || "senate"}-${data.congress}-${slug(card.a)}-${slug(card.b)}.png`;
  return new Promise((resolve) => {
    drawCard().toBlob((blob) => resolve(new File([blob], name, { type: "image/png" })), "image/png");
  });
}

function shareText() {
  return `${card.a.name} and ${card.b.name} voted the same way ${card.share}% of the time in the ${ordinal(data.congress)} Congress (${chamber().name}).`;
}

async function downloadCard() {
  const file = await cardFile();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function shareCard() {
  const file = await cardFile();
  try {
    await navigator.share({ files: [file], text: shareText(), url: pairUrl() });
  } catch (err) {
    if (err.name !== "AbortError") downloadCard();
  }
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText(pairUrl());
    els.shareLink.textContent = "Link copied";
  } catch {
    els.shareLink.textContent = "Copy failed";
  }
  setTimeout(() => { els.shareLink.textContent = "Copy link"; }, 1800);
}

function canShareFiles() {
  try {
    const probe = new File([""], "probe.png", { type: "image/png" });
    return Boolean(navigator.canShare?.({ files: [probe] }));
  } catch {
    return false;
  }
}

/* ---------- events ---------- */

// Load the current chamber's index and show its congresses, keeping the
// selected congress if that chamber has it.
async function switchChamber() {
  if (!CHAMBERS[state.ch] || state.ch === "senate") state.ch = "";
  els.chamber.value = state.ch || "senate";
  els.labelA.textContent = `First ${chamber().one}`;
  els.labelB.textContent = `Second ${chamber().one}`;
  try {
    index = await loadIndex();
  } catch (err) {
    els.status.textContent = "Could not load the list of congresses for that chamber.";
    console.error(err);
    return false;
  }
  const latest = index[index.length - 1];
  els.updated.textContent = `Latest ${chamber().name} vote included: ${formatDate(latest.latest)}.`;
  fillCongresses();
  if (!index.some((c) => String(c.congress) === state.c)) state.c = String(latest.congress);
  return true;
}

async function switchCongress() {
  els.status.textContent = "Loading votes…";
  els.summary.hidden = els.votesSection.hidden = true;
  try {
    data = await loadCongress(Number(state.c));
  } catch (err) {
    els.status.textContent = "Could not load vote data for that congress.";
    console.error(err);
    return;
  }
  els.congress.value = state.c;
  fillMembers();
  fillFilters();
  shown = PAGE_SIZE;
  render();
}

function onFilter() {
  state.q = els.search.value.trim();
  state.f = els.fAgree.value;
  state.t = els.fType.value;
  state.s = els.fSession.value;
  shown = PAGE_SIZE;
  writeHash();
  renderVotes();
}

function bind() {
  $("picker").addEventListener("submit", (event) => event.preventDefault());
  els.chamber.addEventListener("change", async () => {
    state.ch = els.chamber.value;
    state.a = state.b = "";
    if (await switchChamber()) await switchCongress();
  });
  els.congress.addEventListener("change", () => { state.c = els.congress.value; switchCongress(); });
  for (const [input, key] of [[els.a, "a"], [els.b, "b"]]) {
    // Selecting the text on focus lets the next keystroke replace the old name.
    input.addEventListener("focus", () => input.select());
    input.addEventListener("change", () => { readPicker(input, key); shown = PAGE_SIZE; render(); });
    // Picking from the suggestion list commits at once, without waiting for the field to lose focus.
    input.addEventListener("input", () => {
      const id = memberByLabel.get(input.value.trim());
      if (id && id !== state[key]) { state[key] = id; shown = PAGE_SIZE; render(); }
    });
  }
  els.swap.addEventListener("click", () => {
    [state.a, state.b] = [state.b, state.a];
    setPicker(els.a, state.a);
    setPicker(els.b, state.b);
    render();
  });
  els.search.addEventListener("input", onFilter);
  for (const el of [els.fAgree, els.fType, els.fSession]) el.addEventListener("change", onFilter);
  els.more.addEventListener("click", () => { shown += PAGE_SIZE; renderVotes(); });
  const showOutcome = (outcome) => {
    els.fAgree.value = outcome;
    els.fType.value = "";
    els.fSession.value = "";
    els.search.value = "";
    onFilter();
    scrollToVotes();
  };
  els.legend.addEventListener("click", (event) => {
    const outcome = event.target.closest("button")?.dataset.outcome;
    if (outcome) showOutcome(outcome);
  });
  els.seeDisagree.addEventListener("click", () => showOutcome(els.seeDisagree.dataset.outcome));
  els.partyLine.addEventListener("click", (event) => {
    const outcome = event.target.closest("button")?.dataset.outcome;
    if (outcome) showOutcome(outcome);
  });
  els.status.addEventListener("click", (event) => {
    const id = event.target.closest("button.example")?.dataset.id;
    if (!id) return;
    state.a = id;
    setPicker(els.a, id);
    shown = PAGE_SIZE;
    render();
  });
  els.shareDownload.addEventListener("click", downloadCard);
  els.shareLink.addEventListener("click", copyLink);
  els.shareNative.hidden = !canShareFiles();
  els.shareNative.addEventListener("click", shareCard);
  els.types.addEventListener("click", (event) => {
    const type = event.target.dataset?.type;
    if (!type) return;
    els.fType.value = type;
    onFilter();
    scrollToVotes();
  });
  window.addEventListener("hashchange", async () => {
    const before = state.c;
    const beforeChamber = state.ch;
    readHash();
    if (!state.c) state.c = before;
    if (state.ch !== beforeChamber) {
      if (await switchChamber()) await switchCongress();
      return;
    }
    if (state.c !== before) { switchCongress(); return; }
    fillMembers();
    fillFilters();
    render();
  });
}

async function init() {
  readHash();
  if (!(await switchChamber())) return;
  bind();
  await switchCongress();
}

init();
