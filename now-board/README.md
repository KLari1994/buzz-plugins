# Now board (Buzz desktop plugin)

Highwind's own plugin, not a vendored copy. Spec: vault `Projects/Buzz/2026-11-19-buzz-now-board-spec.md`.
Phase 1: the `Now` tab. Phase 2: the `Shipping` tab. Phase 3: the `Health` tab. Phase 8: the `Brief` tab.
Light and dark mode (Kelc 2026-11-25).

## What it does
- Reads the newest canvas (kind 40100) of the private `now-board` channel
  (`1b0705f2-5147-4907-a42c-ee99db280ce5`). The VPS publisher writes it every 60 s; format in
  `ops/now-board/SNAPSHOT.md`. The plugin reads only `v`, `generated_at`, `errors`, `rooms`, `now`,
  `shipping`, `health`, `brief` and `customers_inbox`, and ignores keys it does not know.
- Reads when the relay is ready and on each new relay session, takes live 40100 events of that channel, and
  re-reads every 60 s. A newer event that does not parse shows an error line and keeps the last good board.
- Registers one sidebar page, `Now`, a mission-control console (mockup v1, Kelc 2026-11-23; light or dark, below): a header of six
  stats (Needs you, Agents active, Board = cards running, VPS CPU, CRM CI from the lanes' PRs, Released today from
  `shipping`; "—" where the snapshot has no data, today VPS CPU), a Decisions panel on the left (Open / Answered,
  one scrolling list of cards above a fixed footer), and on the right, top to bottom: Build lanes, the two lanes
  side by side (two columns; stacked when the column is narrower than two lanes; one slot per pane: green building,
  amber card held, red stuck, grey free), the Live feed (merges and closed tickets today, the last release, pages,
  stuck PRs), then Agents (Active / All / Problems). Order since Kelc 11-26 ("lanes side by side ... live feed
  higher up"); before it was Agents, Build lanes (stacked), Live feed. Text wraps instead of being cut, with the full text in the
  hover title; no text is under 12 px and muted text is at least 7:1 on every panel, in both themes. Stuck rows are red. Ages are
  computed from absolute times and refresh every 30 s; a board older than 3 min shows "board stale since HH:MM".
  The Shipping, Health, Brief and Pipeline tabs appear only when the snapshot has their key; Now is the default tab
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
- `Health` tab (read-only), from `health`. *Agents*: one table row per agent with its name, model (provider on
  hover), login, state (working, idle, blocked in amber, down in red, else unknown, with the row's note) and last
  active as an age. *Subscriptions*: one row per subscription, closest to its limit first (by `pct`, else
  `used`/`limit`), with name, account and plan, a bar coloured by use (green, amber from 75 %, red from 90 %), the
  percent, `used / limit unit` and "resets in 3d 4h". A row with `source: "none"` (or no number) shows "no source
  yet" and no bar or number, never a zero, and sorts last. A row whose `as_of` is more than 24 h old is greyed and
  says "stale: read 2d 2h ago". `health.errors` show as plain lines at the bottom of the tab.
  Kelc (2026-11-25) asked for models and plan usage on this tab. That amends the spec's "no models, costs" rule
  for the Health tab only; the Now tab still shows neither. Logins and accounts are account names only.
  Fixture: `fixtures/health.json`.
- `Customers` tab, from `customers_inbox` (Kelc 2026-11-26: one page where he answers customer tickets): one card
  per open customer ticket, waiting on Kelc or on nobody first (oldest first), then being built, then declined.
  Each card: customer and role, the ask, how long it has waited ("3 days", from `filed_at`), a chip (Needs your
  answer, Reply to approve, Being built, Not building, Nobody owns this in red), Squall's finding and
  recommendation, the build tickets with their state, and the ticket link. An open decision has `Build it` and
  `Don't build` (the recommended one marked); an applied one says what was applied and offers only the reversing
  button. A reply draft shows in full, with its `unverified` items above it in amber as "Check before sending",
  then `Approve and send` when it is Squall's stored draft (a `draft_id`; closeout's drafts show without it). A sent
  reply says "Replied <time>". No Edit: ticket-triage's `reply` sends only the stored draft it holds. A missing or
  stale list is a grey "customer list unavailable since HH:MM" note, never an empty list; its `customer list`
  error shows there, not in the banner. The header gets a seventh stat, *Customers waiting*. Fixture:
  `fixtures/customers.json`.
- `Brief` tab (read-only), from `brief`: the title, the date, the source (a link when it is an http(s) url, else
  its path as text), then each section's title and lines ("none" when a section has no lines). Plain text only:
  every value is a React text child, never HTML. Fixture: `fixtures/brief.json`.
- Theme: an Auto / Light / Dark control in the header, on every tab. Auto follows the Buzz app's own theme (the
  `data-color-mode` the host sets on `<html>`; the authoring guide calls such attributes internal, so when it is
  missing Auto follows the system's `prefers-color-scheme`). The choice is pure CSS on the page's `data-theme`, so
  a host theme change applies at once. Every colour is a CSS variable from `PALETTES` (a dark and a light set with
  the same roles). Status, link and body text is at least 4.5:1 on each surface it sits on in both sets, and
  muted text 7:1: `test.mjs` computes each pair with the WCAG 2 contrast formula.

## Actions (safe only)
Every post asks first, in the page: the question shows under the button with Confirm send and Cancel. Never a
native dialog: Buzz desktop's WKWebView (Tauri, wry 0.57) has no JavaScript confirm panel, so `window.confirm`
returned false at once with no dialog and every answer read "not sent" (Kelc 11-26; a test fails on any
`window.confirm`/`alert`/`prompt`). It shows sent / not sent / not confirmed / failed, and "not sent" always says
why: "Pick an answer first", "cancelled: you did not confirm", or "relay refused: <reason>". It posts as the
viewer. `messages.send` only queues (it returns the event id); "sent" means the relay took it, read from that
id's entry in `session.outbox` ("accepted" or "seen"). The relay refusing it is "not sent: relay refused: <reason>"; no answer
in 20 s, or a Buzz without `session.outbox`, is "not confirmed: <reason>"; Buzz refusing the send itself (no write
access, empty text) is "failed: <reason>".
- Open the ticket, PR or card link (http(s) only, new window).
- Lane nudge: `nudge mac <text>` or `nudge exe <text>` in the now-board channel; the publisher relays it to
  `lane-say` and replies in thread.
- Agent nudge: `@<Name> <text>` mentioning the agent, in `rooms[agent.room]`.
- Decision answers, in a batch: pick an option (click, or J/K to move and A–H to pick), a reply code or a typed
  answer on any number of cards (R takes every recommendation), then `Send N answers` (or Enter). One in-page confirm lists
  every answer and what it approves; each fills `reply.template` (`Decision 467: <answer>` -> `Decision 467: a`) and posts in
  `rooms[reply.room]`, mentioning `reply.mention`, the same line as a chat reply. One answer that does not build
  sends none. Answers post one at a time, each waiting for the relay; the first the relay does not take stops the
  rest, and it and the rest stay picked, so `Send` retries them. Only answers the relay took move to Answered.
- Filing is by code, not by a model reading chat: `buzz-hub relay` (`poll_answers`, about every 20 s) files Kelc's
  `Decision N: <answer>` in hq (p-tagging Tifa) with `decision-answer N "<answer>" --via "app form"`. It makes the
  owner handoff card, then Tifa replies in its thread: `Filed decision N under Answered: "<answer>". Tifa acts on
  it.` There is no reply when N is not open (already answered). An answer that will not file is retried each poll
  and raises a lane-notify alert after 12 tries. With no reply, check the relay (`journalctl --user -u
  buzz-hub-relay`).
- Customers tab buttons ask in the card itself (an in-page confirm naming the customer; Buzz desktop's
  `window.confirm` does not ask). `Build it` / `Don't build` post exactly a Decisions-panel answer, `Decision 561:
  yes` or `Decision 561: no` in hq mentioning Tifa, filed by the same `decision-answer` path. `Approve and send`
  posts `reply approve SYN3-576 <draft_id>` in the now-board channel; the publisher runs ticket-triage's `reply
  approve` for Kelc's message only and answers in thread `ok: …` or `error: …` (ops/now-board/README.md). It is
  irreversible: the customer gets the email.

No stop, reassign or re-prioritise. No host commands or keys: `inject = ["react", "pages", "relay"]`. The only
thing stored is the theme pick, under `highwind.now-board.theme` in this device's localStorage (the plugin API has
no settings store; `seen` is for one-time experiences). If storage is denied the page uses Auto.

## Install
Settings -> Plugins -> Manage plugins -> load from folder, or `buzzodz plugin install ops/buzz-hub/plugins/now-board`.
After changing `plugin.js`, update its sha256 in `../README.md` (the test checks it).

## Test
`node --test ops/buzz-hub/plugins/now-board/test.mjs` runs against a fake Buzz host and a small React
stand-in. The real React render runs when `react` and `react-dom` are found in `NOW_BOARD_REACT_DIR` or
`~/src/buzz-app/node_modules`; otherwise it is skipped. Any react + react-dom 19 install works, for example
`npm install --prefix <scratch dir> react@19 react-dom@19` then `NOW_BOARD_REACT_DIR=<scratch dir>/node_modules`.
