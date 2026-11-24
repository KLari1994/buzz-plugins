# Now board (Buzz desktop plugin)

Highwind's own plugin, not a vendored copy. Spec: vault `Projects/Buzz/2026-11-19-buzz-now-board-spec.md`.
Phase 1: the `Now` tab. Phase 2: the `Shipping` tab.

## What it does
- Reads the newest canvas (kind 40100) of the private `now-board` channel
  (`1b0705f2-5147-4907-a42c-ee99db280ce5`). The VPS publisher writes it every 60 s; format in
  `ops/now-board/SNAPSHOT.md`. The plugin reads only `v`, `generated_at`, `errors`, `rooms`, `now` and
  `shipping`, and ignores keys it does not know.
- Reads when the relay is ready and on each new relay session, takes live 40100 events of that channel, and
  re-reads every 60 s. A newer event that does not parse shows an error line and keeps the last good board.
- Registers one sidebar page, `Now`, a dark mission-control console (mockup v1, Kelc 2026-11-23): a header of six
  stats (Needs you, Agents active, Board = cards running, VPS CPU, CRM CI from the lanes' PRs, Released today from
  `shipping`; "—" where the snapshot has no data, today VPS CPU), a Decisions panel on the left (Open / Answered,
  one scrolling list of cards above a fixed footer), and on the right Agents (Active / All / Problems), Build lanes
  (one slot per pane: green building, amber card held, red stuck, grey free) and a Live feed (merges and closed
  tickets today, the last release, pages, stuck PRs). Text wraps instead of being cut, with the full text in the
  hover title; no text is under 12 px and muted text is at least 7:1 on every panel. Stuck rows are red. Ages are
  computed from absolute times and refresh every 30 s; a board older than 3 min shows "board stale since HH:MM".
  The Shipping, Health and Pipeline tabs appear only when the snapshot has their key; Now is the default tab
  and the stale banner and age show on every tab.
- `Shipping` tab (read-only, links only): *Release* has the last and next release (times in ET), then four
  groups in order: stuck in CI or the merge queue (red, why + time stuck), merged and waiting for the next
  release, released behind a switch that is off (switch key + state, "state unknown" when the board cannot
  read it), released in the last 3 days. A cut list says "and N more"; an empty group says "none".
  Every PR row is two lines: number, title and ticket, then its release/switch words.
  *Customers* has one row per ask: customer (or "unknown customer") and the ask, then a status line: "4 of 6
  parts shipped" ("no linked parts" at 0), live and replied badges, the next step (left out when a badge already
  says it), and an expandable parts list. Status dots are glued with no-break spaces, so a wrapped line never
  starts or ends with one. The active tab is bold and filled (`aria-pressed`). Ticket links use the snapshot's url, else the
  Linear page. Errors from `release*`, `shipping*`, `customers*` and `linear*` sources show as a grey note on
  this tab instead of in the banner. Fixture: `fixtures/shipping.json`.

## Actions (safe only)
Every post asks a one-line confirm first and shows sent / not sent / failed. It posts as the viewer.
- Open the ticket, PR or card link (http(s) only, new window).
- Lane nudge: `nudge mac <text>` or `nudge exe <text>` in the now-board channel; the publisher relays it to
  `lane-say` and replies in thread.
- Agent nudge: `@<Name> <text>` mentioning the agent, in `rooms[agent.room]`.
- Decision answers, in a batch: pick an option (click, or J/K to move and A–H to pick), a reply code or a typed
  answer on any number of cards (R takes every recommendation), then `Send N answers` (or Enter). One confirm lists
  every answer and what it approves; each fills `reply.template` (`467 <answer>` -> `467 a`) and posts in
  `rooms[reply.room]`, mentioning `reply.mention`, the same line as a chat reply. One answer that does not build
  sends none. Sent answers move to the Answered view.

No stop, reassign or re-prioritise. No host commands, keys or storage: `inject = ["react", "pages", "relay"]`.

## Install
Settings -> Plugins -> Manage plugins -> load from folder, or `buzzodz plugin install ops/buzz-hub/plugins/now-board`.
After changing `plugin.js`, update its sha256 in `../README.md` (the test checks it).

## Test
`node --test ops/buzz-hub/plugins/now-board/test.mjs` runs against a fake Buzz host and a small React
stand-in. The real React render runs when `react` and `react-dom` are found in `NOW_BOARD_REACT_DIR` or
`~/src/buzz-app/node_modules`; otherwise it is skipped.
