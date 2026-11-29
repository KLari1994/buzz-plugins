// Now board: Buzz plugin API v1 module, Highwind's own (not vendored).
// Renders the "Now" page from the snapshot the VPS publisher writes as the canvas
// (kind 40100) of the private `now-board` channel. Format: ops/now-board/SNAPSHOT.md.
// Read-mostly. The only writes are messages the viewer confirms first: a lane nudge,
// an agent nudge (a mention) or a Needs-you answer. No host commands or keys; the one
// thing stored is the viewer's theme pick, in localStorage on their device.

export const inject = ["react", "pages", "relay"];

export const CHANNEL = "1b0705f2-5147-4907-a42c-ee99db280ce5";
const CANVAS_KIND = 40100;
const SNAPSHOT_VERSION = 1;
const LOG_PREFIX = "[now-board]";
// Older than this, the page shows the grey "board stale since" banner.
export const STALE_SECONDS = 180;
// The publisher writes every 60 s; re-read at that pace in case a live event is missed.
const REREAD_MS = 60_000;
// Ages are computed from absolute times, so the page re-renders on a clock.
const TICK_MS = 30_000;
const READ_TIMEOUT_MS = 15_000;
// A nudge or answer is one line; longer text belongs in a real message.
const MAX_POST_CHARS = 500;
// Tabs of later phases appear when the publisher starts writing their key.
const TABS = [
  { key: "now", title: "Now" },
  { key: "customers_inbox", title: "Customers" },
  { key: "shipping", title: "Shipping" },
  { key: "health", title: "Health" },
  { key: "brief", title: "Brief" },
  { key: "pipeline", title: "Pipeline" },
];

// ---------------------------------------------------------------- pure helpers

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value.filter(isObject) : []);
const words = (value) => (typeof value === "string" ? value : value == null ? "" : String(value));

/** True for a canvas event of the now-board channel. */
export function isBoardEvent(event, channel = CHANNEL) {
  return (
    isObject(event) &&
    event.kind === CANVAS_KIND &&
    Array.isArray(event.tags) &&
    event.tags.some((tag) => Array.isArray(tag) && tag[0] === "h" && tag[1] === channel)
  );
}

/** Later created_at wins; ties go to the lower id, as the host's own `newer` does. */
export function isNewer(candidate, current) {
  if (!current) return true;
  if (candidate.created_at !== current.created_at) return candidate.created_at > current.created_at;
  return candidate.id < current.id;
}

/** Newest board event among `events`, or undefined. */
export function newestBoardEvent(events, channel = CHANNEL) {
  let best;
  for (const event of events ?? []) if (isBoardEvent(event, channel) && isNewer(event, best)) best = event;
  return best;
}

/** Parse canvas content. Returns `{ snapshot }` or `{ error }`; never throws. */
export function parseSnapshot(content) {
  let value;
  try {
    value = JSON.parse(content);
  } catch {
    return { error: "the latest board is not valid JSON" };
  }
  if (!isObject(value)) return { error: "the latest board is not a JSON object" };
  if (value.v !== SNAPSHOT_VERSION) return { error: `the latest board has an unknown format (v ${String(value.v)})` };
  if (!isObject(value.now)) return { error: "the latest board has no `now` part" };
  return { snapshot: value };
}

/** Stuck rows first; otherwise the publisher's order is kept. */
export function stuckFirst(rows) {
  return list(rows)
    .map((row, index) => ({ row, index }))
    .sort((a, b) => Number(!!b.row.stuck) - Number(!!a.row.stuck) || a.index - b.index)
    .map(({ row }) => row);
}

/** An agent counts as stuck when it says so or any of its jobs is stuck. */
export function agentStuck(agent) {
  return agent?.state === "stuck" || list(agent?.jobs).some((job) => job.stuck);
}

export function agentsStuckFirst(agents) {
  return stuckFirst(list(agents).map((agent) => ({ ...agent, stuck: agentStuck(agent) })));
}

/** Seconds as a short age: 45s, 12m, 3h 5m, 2d 4h. */
export function formatAge(seconds) {
  if (!Number.isFinite(seconds)) return "?";
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

/** Age of an absolute Unix-seconds time, or "" when the time is missing. */
export function ageSince(at, nowSeconds) {
  return Number.isFinite(at) ? formatAge(nowSeconds - at) : "";
}

/** When a Needs-you item was asked: "asked 11-17" when only its day is known (`asked_date`), else "12m ago". */
export function askedLabel(item, nowSeconds) {
  const day = typeof item?.asked_date === "string" ? item.asked_date.match(/^\d{4}-(\d{2})-(\d{2})$/) : null;
  if (day) return `asked ${day[1]}-${day[2]}`;
  const age = ageSince(item?.asked_at, nowSeconds);
  return age ? `${age} ago` : "";
}

/** HH:MM in the viewer's time zone. */
export function clockTime(at) {
  if (!Number.isFinite(at)) return "?";
  const date = new Date(at * 1000);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** When the board went stale (Unix seconds), or null while it is fresh. */
export function staleSince(snapshot, nowSeconds) {
  const at = snapshot?.generated_at;
  if (!Number.isFinite(at)) return null;
  return nowSeconds - at > STALE_SECONDS ? at : null;
}

/** Tabs to show: Now always, a later tab only when the snapshot has its key (not null). */
export function tabsFor(snapshot) {
  return TABS.filter((tab) => tab.key === "now" || (isObject(snapshot) && snapshot[tab.key] != null));
}

/** Only http(s) links open; anything else in a snapshot is shown as plain text. */
export function safeUrl(url) {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- shipping helpers

// Releases are cut on Eastern time (02:00 ET), so release times are shown in ET.
const RELEASE_TZ = "America/New_York";
// Same workspace the publisher links panes to (ops/now-board/now-board-publish LINEAR_WS).
const LINEAR_ISSUE = "https://linear.app/syntropickelc/issue/";
const WEEK = 7 * 86400;

/** The four release groups, in the order the Shipping tab shows them. */
export const RELEASE_GROUPS = [
  { key: "stuck", title: "Stuck in CI or the merge queue" },
  { key: "waiting", title: "Merged, waiting for the next release (02:00 ET)" },
  { key: "switch_off", title: "Released but behind a switch that is off" },
  { key: "released", title: "Released (last 3 days)" },
];

/** A ticket's link: the snapshot's own url when it is http(s), else its Linear page for SYN-n / SYN3-n. */
export function ticketUrl(ticket, url) {
  const own = safeUrl(url);
  if (own) return own;
  const id = words(ticket).trim();
  return /^SYN\d*-\d+$/.test(id) ? `${LINEAR_ISSUE}${id}` : null;
}

function etParts(at) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: RELEASE_TZ, hourCycle: "h23", hour: "2-digit", minute: "2-digit", weekday: "short", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(at * 1000));
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

/** "11-18" (month-day in ET), or "" when the time is missing. */
export function etDay(at) {
  if (!Number.isFinite(at)) return "";
  const p = etParts(at);
  return `${p.month}-${p.day}`;
}

/** "02:00 Thu" in ET; a time more than a week from `nowSeconds` also gets its day ("02:00 Thu 11-05"). */
export function releaseWhen(at, nowSeconds) {
  if (!Number.isFinite(at)) return "?";
  const p = etParts(at);
  const far = Number.isFinite(nowSeconds) && Math.abs(nowSeconds - at) >= WEEK;
  return `${p.hour}:${p.minute} ${p.weekday}${far ? ` ${p.month}-${p.day}` : ""}`;
}

/** The release header lines: { last, next }. `next` is null when the snapshot has no next release. */
export function releaseLabels(release, nowSeconds) {
  const last = isObject(release?.last) ? release.last : null;
  const why = words(last?.why).trim();
  const when = last ? `${releaseWhen(last.at, nowSeconds)}${why ? ` (${why})` : ""}` : "";
  const outcome = words(last?.outcome) || "released";
  const lastLine = !last
    ? "No release yet"
    : outcome === "released"
      ? `Last release ${words(last.tag) || "?"} · ${when}`
      : `Last release ${outcome}: ${words(last.tag) || "?"} · ${when}`;
  const next = isObject(release?.next) ? release.next : null;
  const nextLine = next
    ? `Next: ${words(next.tag) || "next tag"}${next.tag_guess === true ? " (expected)" : ""} at ${releaseWhen(next.at, nowSeconds)}`
    : null;
  return { last: lastLine, next: nextLine };
}

/** How many rows of a group were cut to fit the board (the "and N more"), 0 when none. */
export function moreCount(rows, count) {
  const shown = list(rows).length;
  return Number.isFinite(count) && count > shown ? count - shown : 0;
}

/** A switch's words: "switch billing_v2 hidden", or "switch billing_v2: state unknown". */
export function switchLabel(sw) {
  if (!isObject(sw)) return "";
  const key = words(sw.key) || "?";
  return ["hidden", "pilot", "live"].includes(sw.state) ? `switch ${key} ${sw.state}` : `switch ${key}: state unknown`;
}

/** The release words of one PR row, by group: stuck why + time, expected tag, switch, or actual tag. */
export function prReleaseLabel(group, pr, release, nowSeconds) {
  const next = isObject(release?.next) ? release.next : null;
  if (group === "stuck") {
    const since = ageSince(pr?.since, nowSeconds);
    return [words(pr?.why) ? `stuck: ${words(pr.why)}` : "stuck", since ? `for ${since}` : ""].filter(Boolean).join(" ");
  }
  if (group === "waiting") {
    if (words(pr?.release)) return `in ${pr.release}`;
    return next?.tag ? `in ${next.tag}${next.tag_guess === true ? " (expected)" : ""}` : "in the next release";
  }
  const tag = words(pr?.release) ? `in ${pr.release}` : "released";
  const when = Number.isFinite(pr?.release_at) ? releaseWhen(pr.release_at, nowSeconds) : "";
  return joinDots([tag, when, group === "switch_off" ? switchLabel(pr?.switch) || "switch: state unknown" : ""]);
}

/** The status separator, glued with no-break spaces so a wrapped line never starts or ends with a dot. */
export const SEP = "\u00a0·\u00a0";

/** Join the present (non-empty) items with SEP: no leading, trailing or doubled dots. */
export function joinDots(items) {
  return items.filter((x) => x != null && x !== false && x !== "").join(SEP);
}

/** "4 of 6 parts shipped", "no linked parts" when there are none, or "parts unknown". */
export function partsText(parts) {
  const shipped = parts?.shipped;
  const total = parts?.total;
  if (!Number.isFinite(total)) return "parts unknown";
  if (total === 0) return "no linked parts";
  return `${Number.isFinite(shipped) ? shipped : "?"} of ${total} part${total === 1 ? "" : "s"} shipped`;
}

/** The customer reply badge: "replied 11-18", "reply pending", "not replied", … */
export function repliedLabel(replied) {
  switch (replied?.state) {
    case "sent": {
      const day = etDay(replied.at);
      return day ? `replied ${day}` : "replied";
    }
    case "awaiting":
      return "reply pending";
    case "skipped":
      return "no reply sent (skipped)";
    case "rejected":
      return "reply rejected";
    default:
      return "not replied";
  }
}

/** The live badge: "live", "partly live", "behind a switch", "not live" or "live: unknown". */
export function liveLabel(live) {
  return ["live", "partly live", "behind a switch", "not live"].includes(live) ? live : "live: unknown";
}

/** A part's live words: "live", its switch when it is behind one, "not live yet" when shipped, else none. */
export function partLiveLabel(item) {
  if (item?.live === true) return "live";
  if (isObject(item?.switch)) return switchLabel(item.switch);
  return item?.done === true ? "not live yet" : "";
}

/** A customer row's stage words, or "" when a badge already says it ("replied 11-18" with stage "replied"). */
export function stageText(item) {
  const stage = words(item?.stage).trim();
  if (!stage) return "";
  const said = [liveLabel(item?.live), repliedLabel(item?.replied)].map((b) => b.toLowerCase());
  return said.some((b) => b.includes(stage.toLowerCase())) ? "" : stage;
}

const isShippingError = (e) => /^(release|shipping|customers|linear)/.test(words(e?.source));

/** Top-level errors that belong on the Shipping tab, as plain lines. */
export function shippingErrors(errors) {
  return list(errors)
    .filter(isShippingError)
    .map((e) => `${words(e.source) === "release flags" ? "Switch state unknown" : words(e.source)}: ${words(e.error)}`);
}

function oneLine(text) {
  const value = words(text).replace(/\s+/g, " ").trim();
  if (!value) throw new Error("Write a message first");
  if (value.length > MAX_POST_CHARS) throw new Error(`Keep it under ${MAX_POST_CHARS} characters`);
  return value;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** A lane nudge: posted in the now-board channel; the publisher relays it to lane-say. */
export function laneNudge(lane, text) {
  if (!/^[a-z0-9-]+$/.test(words(lane?.lane))) throw new Error("This lane has no id");
  return { channel: CHANNEL, room: "now-board", content: `nudge ${lane.lane} ${oneLine(text)}`, mentions: [] };
}

/** An agent nudge: a mention of the agent in its room. */
export function agentNudge(agent, rooms, text) {
  const channel = isObject(rooms) ? rooms[agent?.room] : undefined;
  if (!channel) throw new Error(`No room for ${words(agent?.name) || "this agent"}`);
  if (!HEX64.test(words(agent?.pubkey))) throw new Error(`No key for ${words(agent?.name) || "this agent"}`);
  return { channel, room: agent.room, content: `@${agent.name} ${oneLine(text)}`, mentions: [agent.pubkey] };
}

/**
 * A decision's options with their text: [{ key, text, recommended }]. A bare letter (the old
 * format) or an option without text is dropped, so no button ever offers a letter alone.
 */
export function decisionOptions(item) {
  // A decision cut to fit the board offers no letters: the confirm could not show all a letter approves.
  if (item?.cut === true) return [];
  return list(item?.options)
    .filter((o) => /^[a-h]$/.test(words(o.key)) && words(o.text).trim())
    .map((o) => ({ key: o.key, text: words(o.text).trim(), recommended: o.recommended === true }));
}

/** Reply codes beyond the letters ("463 done"), each with the sentence that says what it means. */
export function decisionReplies(item) {
  return list(item?.replies)
    .filter((r) => words(r.code).trim())
    .map((r) => ({ code: words(r.code).trim(), hint: words(r.hint).trim() }));
}

/** A short button label: the option's first line, cut to `max` characters. */
export function shortLabel(text, max = 48) {
  const first = words(text).split("\n")[0].trim();
  return first.length <= max ? first : `${first.slice(0, max - 1).trimEnd()}…`;
}

/**
 * A Needs-you answer: the reply template with `<answer>` filled in, posted where it asks.
 * `confirm` says exactly what is sent and, for an option letter, what that option approves.
 * A lone letter that names no option of the item is refused: it would approve nothing known.
 */
export function needsYouAnswer(item, rooms, answer) {
  const reply = item?.reply;
  if (!isObject(reply) || typeof reply.template !== "string") throw new Error("This item takes no answer here");
  const channel = isObject(rooms) ? rooms[reply.room] : undefined;
  if (!channel) throw new Error(`No room "${words(reply.room)}" in the board`);
  const value = oneLine(answer);
  const option = /^[a-h]$/i.test(value) ? decisionOptions(item).find((o) => o.key === value.toLowerCase()) : null;
  if (/^[a-h]$/i.test(value) && !option) {
    throw new Error(`No option (${value}) on this item here: write the answer out, or answer in Tifa's chat`);
  }
  const filled = reply.template.includes("<answer>")
    ? reply.template.replace("<answer>", option ? option.key : value)
    : `${reply.template} ${option ? option.key : value}`;
  const content = oneLine(filled);
  const mentions = HEX64.test(words(reply.mention)) ? [reply.mention] : [];
  const to = words(reply.to) ? `${words(reply.to)} (${reply.room})` : reply.room;
  const code = decisionReplies(item).find((r) => r.code === value);
  const confirm = option
    ? `Send "${content}" to ${to}: (${option.key}) ${option.text}?`
    : code?.hint
      ? `Send "${content}" to ${to}? ${code.hint}`
      : `Send "${content}" to ${to}?`;
  return { channel, room: reply.room, content, mentions, confirm };
}

/** How long a post may stay "sending" in Buzz's outbox before the board says the relay did not confirm it. */
export const DELIVERY_WAIT_MS = 20_000;

/**
 * Whether the relay took the post with this event id. Buzz's `messages.send` only queues: it returns the
 * event id at once, and the session's outbox carries that id's delivery, "sending" until the relay answers,
 * then "accepted" or "seen" (a seen post leaves the outbox), or "failed" / "unknown" with an error.
 * Resolves { ok: true } or { ok: false, status: "not sent" | "not confirmed", error }.
 */
export function delivery(session, id, timers = globalThis, waitMs = DELIVERY_WAIT_MS) {
  const outbox = session?.outbox;
  if (typeof id !== "string" || !id || typeof outbox?.snapshot !== "function" || typeof outbox?.subscribe !== "function") {
    return Promise.resolve({ ok: false, status: "not confirmed", error: "this Buzz does not report delivery; look in the room before sending again" });
  }
  return new Promise((resolve) => {
    let done = false;
    let stop = null;
    let timer = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      stop?.();
      if (timer != null) timers.clearTimeout(timer);
      resolve(result);
    };
    const check = () => {
      const item = list(outbox.snapshot()).find((entry) => entry.event?.id === id);
      if (!item || item.delivery === "accepted" || item.delivery === "seen") finish({ ok: true });
      else if (item.delivery === "failed") finish({ ok: false, status: "not sent", error: `relay refused: ${words(item.error) || "no reason given"}` });
      else if (item.delivery === "unknown") finish({ ok: false, status: "not confirmed", error: words(item.error) || "the relay did not answer" });
    };
    const unsubscribe = outbox.subscribe(check);
    if (done) unsubscribe?.();
    else stop = unsubscribe;
    check();
    if (!done) timer = timers.setTimeout(() => finish({ ok: false, status: "not confirmed", error: `no answer from the relay in ${Math.round(waitMs / 1000)}s` }), waitMs);
  });
}

/** Queue one post and wait for the relay: { ok: true } or { ok: false, status, error }. A refused send is "failed". */
async function postAndConfirm(session, post, timers) {
  let id;
  try {
    if (!session?.messages?.send) throw new Error("Buzz is not connected");
    id = await session.messages.send(post.channel, post.content, post.mentions);
  } catch (error) {
    console.warn(`${LOG_PREFIX} post failed`, { room: post.room, error });
    return { ok: false, status: "failed", error: error?.message ?? String(error) };
  }
  const outcome = await delivery(session, id, timers);
  if (!outcome.ok) console.warn(`${LOG_PREFIX} post ${outcome.status}`, { room: post.room, error: outcome.error });
  return outcome;
}

/** Why a send stopped at the confirm step; every "not sent" carries its reason. */
export const CANCELLED = "cancelled: you did not confirm";

/**
 * Ask (confirm may return a promise: the board's in-page confirm), then post as the viewer and wait for the relay.
 * Resolves { status: "sent" | "not sent" | "not confirmed" | "failed", error? }: "sent" only once the relay took it.
 * A declined confirm posts nothing.
 */
export async function confirmAndPost(session, post, confirm, timers = globalThis) {
  const question = words(post.confirm) || `Post to ${post.room}: "${post.content}"?`;
  if ((await confirm(question)) !== true) return { status: "not sent", error: CANCELLED };
  const outcome = await postAndConfirm(session, post, timers);
  return outcome.ok ? { status: "sent" } : { status: outcome.status, error: outcome.error };
}

// ---------------------------------------------------------------- mission control helpers

/** "8:14 PM" in ET, or "?" when the time is missing. */
export function etClock(at) {
  if (!Number.isFinite(at)) return "?";
  return new Intl.DateTimeFormat("en-US", { timeZone: RELEASE_TZ, hour: "numeric", minute: "2-digit" }).format(new Date(at * 1000));
}

const decisionsOf = (board) => list(board?.needs_you).filter((item) => item.kind === "decision");

/** Every agent on the board, stuck flag set: core, then others, then the idle names as idle agents. */
export function allAgents(board) {
  const known = [...agentsStuckFirst(board?.core), ...agentsStuckFirst(board?.others)];
  const names = new Set(known.map((a) => words(a.name)));
  const idle = (Array.isArray(board?.idle) ? board.idle : []).map(words).filter((name) => name && !names.has(name));
  return [...known, ...idle.map((name) => ({ name, state: "idle", jobs: [], stuck: false }))];
}

/** An agent's tone: bad (stuck), warn (a blocked job), run (working) or idle. */
export function agentTone(agent) {
  if (agentStuck(agent)) return "bad";
  const jobs = list(agent?.jobs);
  if (jobs.some((job) => job.stage === "blocked")) return "warn";
  return agent?.state === "working" || jobs.length ? "run" : "idle";
}

/** One job as words: ref · title · stage age, and why when stuck. */
export function jobLine(job, nowSeconds) {
  const age = ageSince(job?.since, nowSeconds);
  return joinDots([
    words(job?.ref),
    words(job?.title),
    words(job?.stage) ? `${words(job.stage)}${age ? ` ${age}` : ""}` : "",
    job?.stuck && words(job?.why) ? `stuck: ${words(job.why)}` : "",
    words(job?.next) ? `next: ${words(job.next)}` : "",
  ]);
}

/** An agent tile's status line: its first job (stuck first) and how many more, else what it last did. */
export function agentLine(agent, nowSeconds) {
  const jobs = stuckFirst(agent?.jobs);
  if (jobs.length) return `${jobLine(jobs[0], nowSeconds)}${jobs.length > 1 ? ` (+${jobs.length - 1} more)` : ""}`;
  const last = isObject(agent?.last) ? agent.last : null;
  return last?.title ? `idle, last did ${words(last.title)} at ${clockTime(last.at)}` : "idle";
}

/** Every job on an agent tile, stuck first, plus a final row for jobs the snapshot cut. */
export function agentJobs(agent, nowSeconds) {
  const rows = stuckFirst(agent?.jobs).map((job) => {
    const age = ageSince(job?.since, nowSeconds);
    return {
      ref: words(job?.ref),
      url: safeUrl(job?.url),
      title: words(job?.title),
      status: words(job?.stage) ? `${words(job.stage)}${age ? ` ${age}` : ""}` : age,
      why: job?.stuck && words(job?.why) ? `stuck: ${words(job.why)}` : "",
    };
  });
  const more = Number(agent?.more);
  if (Number.isFinite(more) && more > 0) rows.push({ ref: "", url: null, title: "", status: "", why: "", more, text: `+${more} more not in the snapshot` });
  return rows;
}

/** A lane slot: tone bad (stuck), build (working), held (a card, not started) or free; label, full title and link. */
export function laneSlot(pane, nowSeconds) {
  const ticket = words(pane?.ticket);
  const idle = pane?.stage === "idle";
  const held = !idle && !!ticket && (!pane?.working || pane?.stage === "waiting");
  const tone = pane?.stuck ? "bad" : idle ? "free" : pane?.working && !held ? "build" : held ? "held" : "free";
  const age = ageSince(pane?.since, nowSeconds);
  const title = joinDots([
    words(pane?.pane),
    [ticket, words(pane?.title)].filter(Boolean).join(" "),
    words(pane?.stage) ? `${words(pane.stage)}${age ? ` ${age}` : ""}` : pane?.working ? "working" : "idle",
    words(pane?.next) ? `next: ${words(pane.next)}` : "",
    pane?.stuck && words(pane?.why) ? `stuck: ${words(pane.why)}` : "",
  ]);
  const url = safeUrl(pane?.url) || ticketUrl(ticket);
  return { id: words(pane?.pane) || "?", label: ticket || (pane?.working ? words(pane?.stage) || "working" : "free"), tone, title, url: url || null };
}

const CI_QUEUE = /queue/;
const CRM_PULL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\//;
const CRM_PULL_DEFAULT = "https://github.com/Syntropic-LLP/Syntropic/pull/";

function crmPullPrefix(release) {
  for (const group of ["stuck", "waiting", "released", "switch_off"]) {
    for (const row of list(release?.[group])) {
      const url = safeUrl(row.url);
      const match = url?.match(CRM_PULL);
      if (match) return match[0];
    }
  }
  return CRM_PULL_DEFAULT;
}

/** The six header stats, in the mockup's order: { key, label, value, sub, tone }. Missing data shows "—". */
export function statCards(snapshot, nowSeconds) {
  const board = isObject(snapshot?.now) ? snapshot.now : {};
  const decisions = decisionsOf(board);
  const pages = list(board.needs_you).length - decisions.length;
  const agents = allAgents(board);
  const active = agents.filter((a) => agentTone(a) !== "idle");
  const stuck = agents.filter((a) => a.stuck).length;
  const jobs = agents.flatMap((a) => list(a.jobs));
  const cards = jobs.filter((job) => /^t_/.test(words(job.ref)));
  const held = cards.filter((job) => job.stuck || job.stage === "blocked").length;
  const lanes = list(board.lanes);
  const prs = lanes.flatMap((lane) => list(lane.prs));
  const release = isObject(snapshot?.shipping?.release) ? snapshot.shipping.release : null;
  const prefix = crmPullPrefix(release);
  const seen = new Set();
  const crmPrs = [];
  for (const pr of prs) {
    const url = safeUrl(pr.url);
    if (!url || !url.startsWith(prefix) || seen.has(url)) continue;
    seen.add(url);
    crmPrs.push(pr);
  }
  const failingKeys = new Set();
  for (const pr of crmPrs) if (pr.checks === "failing" || pr.stuck) failingKeys.add(safeUrl(pr.url));
  for (const [index, row] of list(release?.stuck).entries()) failingKeys.add(safeUrl(row.url) || `stuck:${words(row.number)}:${index}`);
  const failing = failingKeys.size;
  const running = crmPrs.filter((pr) => pr.checks === "running").length;
  const cancelled = crmPrs.filter((pr) => pr.checks === "cancelled").length;
  const unread = lanes.filter((lane) => words(lane.error).trim()).length;
  const incomplete = lanes.length === 0 || unread > 0;
  const laneWord = `${unread} lane${unread === 1 ? "" : "s"} unread`;
  const queued = prs.filter((pr) => CI_QUEUE.test(words(pr.merge))).length;
  const today = etDay(nowSeconds);
  const releasedToday = (rows) => list(rows).filter((pr) => Number.isFinite(pr.release_at) && etDay(pr.release_at) === today).length;
  const released = release ? releasedToday(release.released) + releasedToday(release.switch_off) : null;
  const cut = (rows, total) => Number.isFinite(total) && total > list(rows).length;
  const rowsCut = !!release && (cut(release.released, release.counts?.released) || cut(release.switch_off, release.counts?.switch_off));
  const ciValue = failing ? "failing" : incomplete ? "incomplete" : running ? "running" : cancelled ? "cancelled" : "green";
  const ciTone = failing ? "red" : incomplete || running || cancelled ? "amb" : "grn";
  const ciSub = failing
    ? joinDots([`${failing} PR${failing === 1 ? "" : "s"} failing or stuck`, incomplete ? laneWord : ""])
    : incomplete
      ? laneWord
      : running
        ? `${running} PR${running === 1 ? "" : "s"} running`
        : cancelled
          ? `${cancelled} PR${cancelled === 1 ? "" : "s"} cancelled`
          : queued ? `${queued} in the merge queue` : "queue empty";
  return [
    { key: "needs", label: "Needs you", value: String(decisions.length), tone: decisions.length ? "amb" : "",
      sub: joinDots([`decision${decisions.length === 1 ? "" : "s"} open`, pages ? `${pages} page${pages === 1 ? "" : "s"}` : ""]) },
    { key: "agents", label: "Agents active", value: String(active.length), of: String(agents.length), tone: "",
      sub: joinDots([`${stuck} stuck`, `${agents.length - active.length} idle`]) },
    { key: "board", label: "Board", value: String(cards.length), tone: "", sub: joinDots(["cards running", held ? `${held} blocked or stuck` : ""]) },
    { key: "cpu", label: "VPS CPU", value: "—", tone: "", sub: "not in the board snapshot" },
    { key: "ci", label: "CRM CI", value: ciValue, tone: ciTone, sub: ciSub },
    { key: "released", label: "Released today", value: released == null ? "—" : rowsCut ? `≥${released}` : String(released), tone: "",
      sub: release ? joinDots([`${releasedToday(release.switch_off)} behind a switch`, rowsCut ? "some rows cut" : ""]) : "no shipping part" },
  ];
}

/** The live feed: merges and closed tickets today, the last release, pages and stuck PRs, newest first. */
export function feedEvents(snapshot, max = 40) {
  const board = isObject(snapshot?.now) ? snapshot.now : {};
  const events = [];
  const byAgent = isObject(board.done_today?.by_agent) ? board.done_today.by_agent : {};
  for (const [name, rows] of Object.entries(byAgent)) {
    for (const row of list(rows)) {
      const what = joinDots([words(row.ref), words(row.title)]);
      const text = name === "Closed tickets" ? `closed ${what}` : /^t_/.test(words(row.ref)) ? `${name} completed card ${what}` : `${name} merged ${what}`;
      events.push({ at: row.at, tone: "grn", url: row.url, text });
    }
  }
  const last = snapshot?.shipping?.release?.last;
  if (isObject(last)) {
    const outcome = words(last.outcome) || "released";
    events.push({ at: last.at, tone: outcome === "released" ? "grn" : "amb", text: `release ${words(last.tag) || "?"} ${outcome}${words(last.why) ? ` (${words(last.why)})` : ""}` });
  }
  for (const item of list(board.needs_you)) {
    if (item.kind !== "decision") events.push({ at: item.asked_at, tone: "red", text: `${words(item.kind) || "page"} from ${words(item.from) || "?"}: ${words(item.summary) || words(item.question)}` });
  }
  for (const lane of list(board.lanes)) {
    for (const pr of list(lane.prs)) if (pr.stuck) events.push({ at: pr.since, tone: "red", url: pr.url, text: `#${words(pr.number)} stuck: ${words(pr.why) || "stuck"}` });
  }
  return events
    .filter((event) => Number.isFinite(event.at))
    .sort((a, b) => b.at - a.at)
    .slice(0, max);
}

/**
 * Decision panel state: the focused card, the picked answer per item id, the typed draft per item id,
 * and what this board sent. Actions: move (delta, count), pick (id, answer, typed), recommended (items),
 * sent (entries, at).
 */
export const DECISIONS_START = Object.freeze({ focus: 0, picks: Object.freeze({}), drafts: Object.freeze({}), answered: Object.freeze([]) });

export function decisionsReducer(state, action) {
  switch (action.type) {
    case "move": {
      const count = Math.max(0, action.count);
      return count ? { ...state, focus: Math.min(count - 1, Math.max(0, state.focus + action.delta)) } : state;
    }
    case "pick": {
      const id = action.id;
      const answer = words(action.answer);
      const picks = { ...state.picks };
      const drafts = { ...state.drafts };
      if (action.typed) {
        if (answer) drafts[id] = answer;
        else delete drafts[id];
        delete picks[id];
      } else {
        if (!answer.trim() || picks[id] === answer) delete picks[id];
        else picks[id] = answer;
        delete drafts[id];
      }
      return { ...state, picks, drafts };
    }
    case "recommended": {
      const picks = { ...state.picks };
      const drafts = { ...state.drafts };
      for (const item of list(action.items)) {
        const rec = decisionOptions(item).find((o) => o.recommended);
        if (rec && isObject(item.reply)) {
          picks[words(item.id)] = rec.key;
          delete drafts[words(item.id)];
        }
      }
      return { ...state, picks, drafts };
    }
    case "sent": {
      const picks = { ...state.picks };
      const drafts = { ...state.drafts };
      for (const entry of action.entries) {
        delete picks[entry.id];
        delete drafts[entry.id];
      }
      return { ...state, picks, drafts, answered: [...action.entries.map((e) => ({ ...e, at: action.at })), ...state.answered] };
    }
    default:
      return state;
  }
}

/**
 * Send every picked answer: each is built with needsYouAnswer (one bad answer sends none), one confirm
 * lists them all, then each posts in order as the viewer and waits for the relay; the first that the relay
 * does not take stops the rest. Resolves { status, sent: [{ id, num, content }], error? }: `sent` holds only
 * answers the relay took, so every other answer stays picked for a retry.
 */
export async function sendAnswers(session, items, rooms, picks, confirm, timers = globalThis) {
  const posts = [];
  for (const item of list(items)) {
    const answer = picks?.[words(item.id)];
    if (answer == null) continue;
    try {
      posts.push({ item, post: needsYouAnswer(item, rooms, answer) });
    } catch (error) {
      return { status: "failed", sent: [], error: `${item.num ? `#${words(item.num)}` : words(item.id)}: ${error.message}` };
    }
  }
  if (!posts.length) return { status: "not sent", sent: [], error: "Pick an answer first" };
  const question = posts.length === 1
    ? posts[0].post.confirm
    : `Send ${posts.length} answers?\n${posts.map(({ post }) => post.confirm).join("\n")}`;
  if ((await confirm(question)) !== true) return { status: "not sent", sent: [], error: CANCELLED };
  const sent = [];
  for (const { item, post } of posts) {
    const outcome = await postAndConfirm(session, post, timers);
    if (!outcome.ok) return { status: outcome.status, sent, error: `"${post.content}": ${outcome.error}` };
    sent.push({ id: words(item.id), num: words(item.num), content: post.content, summary: words(item.summary) || words(item.question) });
  }
  return { status: "sent", sent };
}

// ---------------------------------------------------------------- health and brief helpers

const DAY = 86400;
// A health row read longer ago than this is greyed and labelled stale.
export const ROW_STALE_SECONDS = DAY;
const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const count = (value) => value.toLocaleString("en-US", { maximumFractionDigits: 1 });

/** True when a row's source was read more than 24 h before `nowSeconds`; a missing time is not stale. */
export function rowStale(asOf, nowSeconds) {
  return finite(asOf) != null && finite(nowSeconds) != null && nowSeconds - asOf > ROW_STALE_SECONDS;
}

/** "resets in 3d 4h" ("5h 12m", "9m" when closer), "reset due" once past, "" when the time is missing. */
export function resetsIn(at, nowSeconds) {
  if (finite(at) == null || finite(nowSeconds) == null) return "";
  const s = Math.floor(at - nowSeconds);
  if (s <= 0) return "reset due";
  const d = Math.floor(s / DAY);
  const h = Math.floor((s % DAY) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `resets in ${d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${Math.max(1, m)}m`}`;
}

/**
 * A subscription's use in percent, or null when no real source gave one (source "none", or no numbers).
 * Uses `pct`, else used/limit when both are numbers; never a guess.
 */
export function usagePct(sub) {
  if (!isObject(sub) || words(sub.source) === "none") return null;
  if (finite(sub.pct) != null) return sub.pct;
  return finite(sub.used) != null && finite(sub.limit) > 0 ? (sub.used / sub.limit) * 100 : null;
}

/** Closest to the limit first; rows with no number last; the publisher's order otherwise. */
export function subscriptionsClosestFirst(subs) {
  return list(subs)
    .map((row, index) => ({ row, index, pct: usagePct(row) }))
    .sort((a, b) => Number(a.pct == null) - Number(b.pct == null) || (b.pct ?? 0) - (a.pct ?? 0) || a.index - b.index)
    .map(({ row }) => row);
}

/** grn under 75 %, amb from 75 %, red from 90 %. */
export function usageTone(pct) {
  return pct >= 90 ? "red" : pct >= 75 ? "amb" : "grn";
}

/** What one Subscriptions row shows. `pct` is null when there is no percent: then no bar; `used` still shows, else a note. */
export function subscriptionView(sub, nowSeconds) {
  const pct = usagePct(sub);
  const none = words(sub?.source) === "none";
  const own = words(sub?.note).trim();
  const unit = words(sub?.unit).trim();
  const amount = none || finite(sub.used) == null
    ? ""
    : `${count(sub.used)}${finite(sub.limit) != null ? ` / ${count(sub.limit)}` : ""}${unit ? ` ${unit}` : ""}`;
  const note = none
    ? joinDots(["no source yet", own && own !== "no source yet" ? own : ""])
    : pct == null && !amount ? own || "no usage number" : own;
  return {
    name: words(sub?.name) || words(sub?.id) || "?",
    who: joinDots([words(sub?.account), words(sub?.plan)]),
    pct: pct == null ? null : Math.round(pct),
    width: pct == null ? 0 : Math.min(100, Math.max(0, pct)),
    tone: pct == null ? "" : usageTone(pct),
    amount,
    resets: pct == null ? "" : resetsIn(sub?.resets_at, nowSeconds),
    stale: rowStale(sub?.as_of, nowSeconds),
    read: ageSince(sub?.as_of, nowSeconds),
    note,
  };
}

const HEALTH_STATES = { working: "run", idle: "idle", blocked: "warn", down: "bad", unknown: "idle" };

/** What one Agents row shows; an unknown state reads "unknown", a missing time "—". */
export function healthAgentView(agent, nowSeconds) {
  const state = Object.hasOwn(HEALTH_STATES, words(agent?.state)) ? agent.state : "unknown";
  const ago = ageSince(agent?.last_active_at, nowSeconds);
  return {
    name: words(agent?.name) || words(agent?.id) || "?",
    model: words(agent?.model) || "unknown",
    provider: words(agent?.provider),
    login: words(agent?.login) || "—",
    state,
    tone: HEALTH_STATES[state],
    lastActive: ago ? `${ago} ago` : "—",
    note: words(agent?.note).trim(),
  };
}

/** `health.errors` as plain lines: "cursor: no source yet". */
export function healthErrors(errors) {
  return list(errors).map((e) => `${words(e.source) || "?"}: ${words(e.error)}`);
}

/** The brief as plain strings: { title, date, sourceUrl, sourceText, sections: [{ title, lines }] }. */
export function briefView(brief) {
  const source = words(brief?.source).trim();
  const sourceUrl = safeUrl(source);
  return {
    title: words(brief?.title).trim() || "Morning brief",
    date: words(brief?.date).trim(),
    sourceUrl,
    sourceText: sourceUrl ? "" : source,
    sections: list(brief?.sections).map((section) => ({
      title: words(section.title).trim(),
      lines: (Array.isArray(section.lines) ? section.lines : []).map(words).filter((line) => line.trim()),
    })),
  };
}

// ---------------------------------------------------------------- customers (approvals)

/** "3 days", "1 day", "5 hours", "40 min": a customer's wait, from an absolute time. "" when unknown. */
export function waitWords(at, nowSeconds) {
  if (!Number.isFinite(at)) return "";
  const s = Math.max(0, nowSeconds - at);
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (s >= DAY) return plural(Math.floor(s / DAY), "day");
  if (s >= 3600) return plural(Math.floor(s / 3600), "hour");
  return `${Math.floor(s / 60)} min`;
}

export const BUILD_ANSWERS = Object.freeze({ yes: "Build it", no: "Don't build" });
const DRAFT_ID = /^[0-9a-f]{6,64}$/;
const isCustomersError = (e) => words(e?.source) === "customer list";

/** The status chip: { text, tone } (tone red | amb | grn | idle). */
export function customerChip(ticket) {
  const bucket = words(ticket?.bucket);
  if (bucket === "building") return { text: "Being built", tone: "grn" };
  if (bucket === "declined") return { text: "Not building", tone: "idle" };
  if (bucket === "waiting_kelc") {
    if (ticket.decision?.section !== "open" && words(ticket.reply?.draft)) return { text: "Reply to approve", tone: "amb" };
    return { text: "Needs your answer", tone: "amb" };
  }
  return { text: "Nobody owns this", tone: "red" };
}

/**
 * The decision controls: { appliedText, buttons: [{ answer: "yes"|"no", label, recommended }] }. An open
 * decision offers both; an applied one says what was applied and offers only the reversing button; an answered
 * one (or one with no reply template) offers none.
 */
export function decisionControls(decision) {
  if (!isObject(decision)) return { appliedText: "", buttons: [] };
  const applied = decision.section === "applied" && (decision.applied === "yes" || decision.applied === "no") ? decision.applied : null;
  const appliedText = decision.section === "applied"
    ? `Applied on the recommendation: ${applied ? BUILD_ANSWERS[applied].toLowerCase() : "see decision " + words(decision.n)}`
    : decision.section === "answered" ? `Decision ${words(decision.n)} answered` : "";
  if (!isObject(decision.reply) || !["open", "applied"].includes(decision.section)) return { appliedText, buttons: [] };
  const answers = applied ? [applied === "yes" ? "no" : "yes"] : ["yes", "no"];
  return { appliedText, buttons: answers.map((answer) => ({ answer, label: BUILD_ANSWERS[answer], recommended: decision.recommended === answer })) };
}

/**
 * Build it / Don't build for a customer ticket: exactly the Decisions panel's answer (needsYouAnswer, the
 * decision's reply template: `Decision 561: yes` in hq, mentioning Tifa), so buzz-hub's decision-answer path
 * files it. The confirm names the customer and what the answer does.
 */
export function customerDecisionPost(ticket, rooms, answer) {
  const decision = ticket?.decision;
  if (!decisionControls(decision).buttons.some((b) => b.answer === answer)) throw new Error("This ticket takes no such answer here");
  const built = needsYouAnswer({ reply: decision.reply, options: [] }, rooms, answer);
  const who = words(ticket.customer) || "the customer";
  return { ...built, confirm: `Send "${built.content}" to ${words(decision.reply.to) || "Tifa"} (${built.room})? ${BUILD_ANSWERS[answer]}: ${who}'s ${words(ticket.key)}.` };
}

/** Whether this ticket's reply can be approved here: Squall's stored draft (it has a draft_id), not yet sent. */
export function canApproveReply(ticket) {
  const r = ticket?.reply;
  return isObject(r) && r.approvable === true && r.state === "draft" && !!words(r.draft).trim() && DRAFT_ID.test(words(r.draft_id));
}

/**
 * Approve and send: `reply approve SYN3-574 <draft_id>` in the now-board channel. The publisher runs ticket-triage's
 * `reply approve` for Kelc's message only, which sends that exact stored draft and refuses a stale id.
 */
export function replyApprovePost(ticket) {
  if (!canApproveReply(ticket)) throw new Error("This reply cannot be approved here");
  const key = words(ticket.key);
  if (!/^SYN3-\d+$/.test(key)) throw new Error("This ticket has no SYN3 key");
  const who = words(ticket.customer) || "the customer";
  return {
    channel: CHANNEL, room: "now-board", mentions: [],
    content: `reply approve ${key} ${ticket.reply.draft_id}`,
    confirm: `Send this reply to ${who} (${key}) now? It goes to the customer and cannot be taken back.`,
  };
}

/** The reply part of a card: { mode: approve | draft | sending | sent | none, draft, unverified, sentText }. */
export function replyView(ticket, nowSeconds) {
  const r = isObject(ticket?.reply) ? ticket.reply : {};
  const draft = words(r.draft);
  const unverified = (Array.isArray(r.unverified) ? r.unverified : []).map(words).filter((u) => u.trim());
  if (r.state === "sent") {
    const at = finite(r.sent_at);
    return { mode: "sent", draft: "", unverified: [], sentText: at ? `Replied ${etDay(at)} ${etClock(at)} ET (${waitWords(at, nowSeconds)} ago)` : "Replied" };
  }
  if (r.state === "approved") return { mode: "sending", draft, unverified, sentText: "" };
  if (!draft.trim()) return { mode: "none", draft: "", unverified: [], sentText: "" };
  return { mode: canApproveReply(ticket) ? "approve" : "draft", draft, unverified, sentText: "" };
}

/** The tab's state: { available, note, rows, cutDeclined, asOf }. An unavailable list is a note, never "all clear". */
export function customersView(inbox, nowSeconds) {
  const ci = isObject(inbox) ? inbox : {};
  if (ci.available !== true) {
    const since = finite(ci.unavailable_since);
    const why = words(ci.error).trim();
    return { available: false, rows: [], cutDeclined: 0, asOf: null,
             note: `customer list unavailable${since ? ` since ${clockTime(since)}` : ""}${why ? ` (${why})` : ""}` };
  }
  const rows = list(ci.tickets).map((t) => ({
    ticket: t,
    who: [words(t.customer) || "unknown customer", words(t.role)].filter(Boolean).join(SEP),
    wait: waitWords(finite(t.filed_at), nowSeconds),
    chip: customerChip(t),
  }));
  return { available: true, rows, cutDeclined: finite(ci.cut?.declined) ?? 0, asOf: finite(ci.as_of), note: "" };
}

/** The header's Customers waiting stat, or [] when the snapshot has no customers_inbox. */
export function customersStat(snapshot) {
  const ci = snapshot?.customers_inbox;
  if (!isObject(ci)) return [];
  const n = finite(snapshot.now?.customers_waiting);
  if (ci.available !== true || n == null) return [{ key: "customers", label: "Customers waiting", value: "—", tone: "", sub: "customer list unavailable" }];
  const replies = finite(ci.counts?.replies_to_approve) ?? 0;
  return [{ key: "customers", label: "Customers waiting", value: String(n), tone: n ? "amb" : "",
            sub: replies ? `${replies} repl${replies === 1 ? "y" : "ies"} to approve` : "on you or nobody" }];
}

/**
 * The Customers tab's in-page confirm (Buzz desktop's window.confirm returns false without asking): one open
 * question at a time, { owner, question, answer(yes) }; a new ask cancels the open one.
 */
export function createCustomerAsks() {
  let open = null;
  const listeners = new Set();
  const emit = () => listeners.forEach((listener) => listener());
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => open,
    ask(owner, question) {
      open?.answer(false);
      return new Promise((resolve) => {
        const entry = {
          owner,
          question,
          answer(yes) {
            if (open === entry) {
              open = null;
              emit();
            }
            resolve(yes === true);
          },
        };
        open = entry;
        emit();
      });
    },
  };
}

// ---------------------------------------------------------------- theme

export const THEMES = [
  { key: "auto", title: "Auto" },
  { key: "light", title: "Light" },
  { key: "dark", title: "Dark" },
];
// The plugin API has no settings store (`seen` is for one-time experiences), so the choice lives in
// localStorage on this device. Storage can be denied: then the page uses Auto and forgets the pick.
export const THEME_KEY = "highwind.now-board.theme";

/** A stored or picked theme: "light" or "dark", anything else "auto". */
export function themeChoice(value) {
  return value === "light" || value === "dark" ? value : "auto";
}

export function loadTheme(storage) {
  try {
    return themeChoice(storage?.getItem(THEME_KEY));
  } catch {
    return "auto";
  }
}

/** Remember a theme; false when storage is missing or refuses. */
export function saveTheme(storage, choice) {
  try {
    if (!storage) return false;
    storage.setItem(THEME_KEY, themeChoice(choice));
    return true;
  } catch {
    return false;
  }
}

function browserStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- board state

/**
 * In-memory board: the newest accepted event and the last snapshot that parsed.
 * A newer event that does not parse sets `error` and keeps the last good snapshot.
 */
/**
 * The board's own confirm step. Buzz desktop runs plugins inside its Tauri WKWebView, whose UI delegate (wry 0.57)
 * does not implement the JavaScript confirm panel, so window.confirm returns false at once with no dialog and every
 * send read as cancelled (Kelc 11-26). `ask(owner, question)` shows the question in the page next to the button that
 * asked and resolves true or false when Confirm or Cancel is clicked; a new ask cancels the one still open.
 */
export function createAskStore() {
  let current = null;
  const listeners = new Set();
  const set = (value) => {
    current = value;
    for (const listener of [...listeners]) listener();
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => current,
    ask(owner, question) {
      current?.answer(false);
      return new Promise((resolve) => {
        const entry = {
          owner,
          question,
          answer(ok) {
            if (current === entry) set(null);
            resolve(ok === true);
          },
        };
        set(entry);
      });
    },
  };
}

export function createBoardStore() {
  let state = Object.freeze({ snapshot: null, eventId: null, eventAt: null, error: null, readError: null, relay: "starting" });
  let newest;
  const listeners = new Set();
  function publish(next) {
    state = Object.freeze({ ...state, ...next });
    listeners.forEach((listener) => listener());
  }
  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    accept(event) {
      if (!isBoardEvent(event) || !isNewer(event, newest)) return false;
      newest = event;
      const parsed = parseSnapshot(event.content);
      if (parsed.error) publish({ error: parsed.error });
      else publish({ snapshot: parsed.snapshot, eventId: event.id, eventAt: event.created_at, error: null });
      return true;
    },
    status(relay, error) {
      if (relay !== state.relay || (error ?? null) !== state.readError) publish({ relay, readError: error ?? null });
    },
  };
}

async function readBoard(session, store, signal) {
  try {
    const events = await session.read([{ kinds: [CANVAS_KIND], "#h": [CHANNEL], limit: 1 }], {
      signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
    });
    const event = newestBoardEvent(events);
    if (event) store.accept(event);
    store.status("ready", null);
  } catch (error) {
    if (signal.aborted) return;
    console.warn(`${LOG_PREFIX} board not read`, { error });
    store.status("ready", `board not read: ${error?.message ?? String(error)}`);
  }
}

/**
 * Follow the relay: read on ready and on each new session (generation), take live
 * board events, and re-read every minute. Returns a disposer.
 */
export function followBoard(relay, store, timers = globalThis) {
  let current;
  let stopLive;
  let controller;
  function attach() {
    const snap = relay.snapshot();
    if (snap.status !== "ready") {
      store.status(snap.status, snap.error ?? null);
      return;
    }
    if (snap.session === current) return;
    stopLive?.();
    controller?.abort();
    current = snap.session;
    controller = new AbortController();
    const signal = controller.signal;
    stopLive = snap.session.subscribeLive((batch) => {
      for (const event of batch?.events ?? []) if (isBoardEvent(event)) store.accept(event);
    });
    readBoard(snap.session, store, signal);
  }
  attach();
  const stopRelay = relay.subscribe(attach);
  const interval = timers.setInterval(() => {
    const snap = relay.snapshot();
    if (snap.status === "ready" && snap.session === current && controller) readBoard(current, store, controller.signal);
  }, REREAD_MS);
  return () => {
    timers.clearInterval(interval);
    stopRelay();
    stopLive?.();
    controller?.abort();
  };
}

// ---------------------------------------------------------------- rendering

const STYLE = {
  card: { padding: "var(--space-3)", display: "grid", gap: "var(--space-2)", alignContent: "start" },
  muted: { color: "var(--text-muted)", fontSize: "12px" },
  row: { display: "flex", flexWrap: "wrap", gap: "var(--space-2)", alignItems: "baseline", padding: "2px 0" },
  stuck: { color: "var(--danger)", fontWeight: 600 },
  heading: { margin: 0, fontSize: "1.05em" },
  bigHeading: { margin: 0, fontSize: "1.25em" },
  form: { display: "flex", gap: "var(--space-2)", alignItems: "center", flexWrap: "wrap" },
  badge: { padding: "0 var(--space-2)", borderRadius: "var(--radius-card)", background: "var(--surface-control)", fontSize: "12px" },
  rows: { margin: 0, paddingLeft: "1em" },
  // one item, two lines: what it is, then its status words (the same layout on every Shipping row)
  item: { display: "grid", gap: "var(--space-1)", padding: "2px 0" },
};

/**
 * Every colour of the page, one set per mode. The dark set is the mission-control mockup (Kelc 2026-11-23);
 * the light set keeps the same roles. Status text (grn/amb/red/blu) is at least 4.5:1 on each surface it sits
 * on and muted text at least 7:1, in both sets (checked in test.mjs).
 */
export const PALETTES = Object.freeze({
  dark: Object.freeze({
    bg: "#0b0f14", panel: "#111821", panel2: "#16202b", card: "#0e151d", slot: "#18222e", opt: "#111a24", ctl: "#1b2836", sel: "#14304a",
    line: "#223041", "line-soft": "#1c2836", hover: "#3b5673", txt: "#d7e2ee", mut: "#a9b9ca", idle: "#5a6b7e",
    grn: "#3ddc97", amb: "#ffb547", red: "#ff5d6c", blu: "#5cb8ff", vio: "#b18cff",
    "build-bg": "#11301f", "build-line": "#2b6b4b", "held-bg": "#2a2410", "held-line": "#6a5520", "bad-bg": "#2e1218",
    "red-line": "#6a2430", "grn-line": "#1f5a43", "amb-line": "#6a4b17",
    "rec-k": "#173a2c", "sel-bg": "#11261d", "btn-bg": "#1a3d2e", "on-grn": "#062014", glow: "8px",
  }),
  light: Object.freeze({
    bg: "#eef1f5", panel: "#ffffff", panel2: "#f3f5f8", card: "#f8fafc", slot: "#f1f4f8", opt: "#ffffff", ctl: "#f6f8fa", sel: "#dbe9fb",
    line: "#cfd8e2", "line-soft": "#e2e8ef", hover: "#8fa6bf", txt: "#18222d", mut: "#44515f", idle: "#8494a6",
    grn: "#0b6b3e", amb: "#8a5300", red: "#b4232f", blu: "#1a5fb4", vio: "#6b3fc4",
    "build-bg": "#e3f4ea", "build-line": "#7cc4a0", "held-bg": "#fbf0d9", "held-line": "#d9b26a", "bad-bg": "#fbe5e7",
    "red-line": "#e3a1a8", "grn-line": "#7cc4a0", "amb-line": "#d9b26a",
    "rec-k": "#dcf1e5", "sel-bg": "#e8f6ee", "btn-bg": "#e3f4ea", "on-grn": "#ffffff", glow: "0px",
  }),
});

const cssVars = (mode) => `color-scheme:${mode};${Object.entries(PALETTES[mode]).map(([k, v]) => `--${k}:${v};`).join("")}`;

// Theme: Auto follows the Buzz app (the host sets data-color-mode="light|dark" on <html>), or the system
// when the host does not say; Light and Dark force a set. Pure CSS, so a host theme change applies at once.
const THEME_CSS = `.nb-mc{${cssVars("dark")}}
.nb-mc[data-theme="light"],:root[data-color-mode="light"] .nb-mc[data-theme="auto"]{${cssVars("light")}}
@media (prefers-color-scheme:light){:root:not([data-color-mode]) .nb-mc[data-theme="auto"]{${cssVars("light")}}}`;

export const MC_CSS = `
${THEME_CSS}
.nb-mc{--text-muted:var(--mut);--danger:var(--red);--surface-control:var(--panel2);--border:var(--line);--radius-card:8px;--space-1:4px;--space-2:8px;--space-3:12px;--space-4:14px;
background:var(--bg);color:var(--txt);font:13px/1.45 Inter,system-ui,sans-serif;height:100%;overflow:auto;box-sizing:border-box;padding:14px;display:flex;flex-direction:column;gap:12px}
.nb-mc *{box-sizing:border-box}
.nb-mc a{color:var(--blu)}
.nb-mc button,.nb-mc input{font:inherit;font-size:13px;color:var(--txt);background:var(--ctl);border:1px solid var(--line);border-radius:7px;padding:4px 9px}
.nb-mc button{cursor:pointer}
.nb-mc .ui-card{background:var(--panel);border:1px solid var(--line);border-radius:10px}
.nb-mono{font-family:"JetBrains Mono",ui-monospace,monospace}
.nb-top{display:flex;gap:10px;align-items:stretch;flex-wrap:wrap}
.nb-brand{display:flex;flex-direction:column;justify-content:center;gap:4px;padding:0 14px 0 4px;border-right:1px solid var(--line)}
.nb-brand b{font-size:15px;letter-spacing:.08em}
.nb-brand span{color:var(--mut);font-size:12px}
.nb-kpi{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:8px 12px;min-width:128px;flex:1 1 128px}
.nb-kpi .l{color:var(--mut);font-size:12px;text-transform:uppercase;letter-spacing:.06em}
.nb-kpi .v{font-size:19px;font-weight:600;margin-top:2px}
.nb-kpi .v small{color:var(--mut);font-size:13px;font-weight:400}
.nb-kpi .s{font-size:12px;color:var(--mut)}
.nb-t-amb{color:var(--amb)}.nb-t-red{color:var(--red)}.nb-t-grn{color:var(--grn)}
.nb-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:middle;flex:none}
.nb-dot.grn,.nb-dot.run,.nb-dot.build{background:var(--grn);box-shadow:0 0 var(--glow) var(--grn)}
.nb-dot.amb,.nb-dot.warn,.nb-dot.held{background:var(--amb);box-shadow:0 0 var(--glow) var(--amb)}
.nb-dot.red,.nb-dot.bad{background:var(--red);box-shadow:0 0 var(--glow) var(--red)}
.nb-dot.idle,.nb-dot.free{background:var(--idle)}
.nb-note{color:var(--mut);font-size:12px}
.nb-banner{padding:6px 12px;border-radius:8px;background:var(--panel2);color:var(--amb);font-size:13px}
.nb-grid{display:grid;grid-template-columns:minmax(330px,1.15fr) minmax(300px,1fr);gap:12px;align-items:start;flex:1 0 auto}
@media (max-width:900px){.nb-grid{grid-template-columns:1fr}.nb-dec-panel{max-height:75vh}}
.nb-panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}
.nb-ph{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:9px 12px;border-bottom:1px solid var(--line);background:var(--panel2)}
.nb-ph h3{margin:0;font-size:12.5px;letter-spacing:.12em;text-transform:uppercase}
.nb-ph .c{color:var(--mut);font-size:12px}
.nb-tabs{display:flex;gap:4px;flex-wrap:wrap}
.nb-mc .nb-tab{padding:3px 10px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--mut);font-size:12px}
.nb-mc .nb-tab[aria-pressed="true"]{color:var(--txt);border-color:var(--blu);background:var(--sel);font-weight:600}
.nb-dec-panel{display:flex;flex-direction:column;min-height:0;max-height:max(420px,calc(100vh - 150px));position:sticky;top:0}
.nb-dec{flex:1 1 auto;min-height:0;overflow-y:auto;padding:8px;outline:none}
.nb-d{border:1px solid var(--line);border-radius:9px;padding:10px 11px;margin-bottom:8px;background:var(--card)}
.nb-d.foc{border-color:var(--blu)}
.nb-d.done{border-color:var(--line);background:var(--panel)}
.nb-dh{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:4px}
.nb-num{font-weight:700;color:var(--blu)}
.nb-tag{font-size:12px;padding:0 7px;border-radius:999px;border:1px solid var(--line);color:var(--mut)}
.nb-tag.page,.nb-tag.login{color:var(--red);border-color:var(--red-line)}
.nb-age{margin-left:auto;color:var(--mut);font-size:12px}
.nb-q{font-weight:600;margin:2px 0 6px;overflow-wrap:anywhere}
.nb-d details{color:var(--mut);font-size:12.5px;margin-bottom:8px}
.nb-d details summary{color:var(--blu);cursor:pointer}
.nb-full{white-space:pre-wrap;overflow-wrap:anywhere}
.nb-opts{display:grid;gap:6px}
.nb-mc .nb-o{display:flex;gap:9px;align-items:flex-start;text-align:left;width:100%;border:1px solid var(--line);border-radius:7px;padding:7px 9px;background:var(--opt)}
.nb-mc .nb-o:hover{border-color:var(--hover)}
.nb-o .k{flex:none;width:22px;height:22px;border-radius:6px;display:grid;place-items:center;font-weight:700;background:var(--ctl);color:var(--mut)}
.nb-o.rec .k{background:var(--rec-k);color:var(--grn)}
.nb-mc .nb-o.sel{border-color:var(--grn);background:var(--sel-bg)}
.nb-o.sel .k{background:var(--grn);color:var(--on-grn)}
.nb-o .x{flex:1;min-width:0;overflow-wrap:anywhere;white-space:pre-wrap}
.nb-o small{display:block;color:var(--mut);font-size:12px}
.nb-recb{font-size:12px;color:var(--grn);margin-left:6px;white-space:nowrap}
.nb-other{display:flex;gap:9px;align-items:center}
.nb-other input{flex:1;min-width:0}
.nb-codes{display:flex;gap:6px;flex-wrap:wrap}
.nb-foot{flex:none;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border-top:1px solid var(--line);background:var(--panel2)}
.nb-keys{color:var(--mut);font-size:12.5px}
.nb-keys .nb-mono{color:var(--txt)}
.nb-mc .nb-btn{background:var(--btn-bg);border:1px solid var(--grn);color:var(--grn);padding:5px 12px;font-weight:600}
.nb-mc .nb-btn:disabled{opacity:.6;cursor:default}
.nb-right{display:grid;gap:12px;align-content:start;min-width:0}
.nb-agents{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:7px;padding:9px}
.nb-ag{border:1px solid var(--line);border-radius:8px;padding:7px 9px;background:var(--card);min-width:0}
.nb-ag .n{font-weight:600;overflow-wrap:anywhere}
.nb-ag .w{color:var(--mut);font-size:12px;overflow-wrap:anywhere}
.nb-jobs{margin:2px 0 0;padding-left:1em;display:grid;gap:2px;font-size:12px;color:var(--mut);overflow-wrap:anywhere}
.nb-ag.run{border-color:var(--grn-line)}.nb-ag.warn{border-color:var(--amb-line)}.nb-ag.bad{border-color:var(--red-line)}
.nb-ag details summary{color:var(--mut);font-size:12px;cursor:pointer}
.nb-lanes{padding:9px;display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));align-items:start}
.nb-lane{border:1px solid var(--line);border-radius:8px;padding:8px 10px;background:var(--card);display:grid;gap:6px}
.nb-lane .t{display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap}
.nb-lane .t .c{color:var(--mut);font-size:12px}
.nb-slots{display:grid;grid-template-columns:repeat(auto-fill,minmax(70px,1fr));gap:4px}
.nb-pn{min-height:38px;border-radius:5px;background:var(--slot);border:1px solid var(--line);font-size:12px;line-height:1.25;padding:3px 4px;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;color:var(--mut);overflow-wrap:anywhere}
.nb-pn.build{background:var(--build-bg);border-color:var(--build-line);color:var(--grn)}
.nb-pn.held{background:var(--held-bg);border-color:var(--held-line);color:var(--amb)}
.nb-pn.bad{background:var(--bad-bg);border-color:var(--red-line);color:var(--red)}
.nb-pn details{width:100%;color:var(--mut)}
.nb-pn details summary{cursor:pointer;font-size:12px}
.nb-pn-full{display:block;text-align:left;overflow-wrap:anywhere}
.nb-rows{margin:0;padding-left:1em;display:grid;gap:2px;font-size:12.5px}
.nb-rows .bad{color:var(--red);font-weight:600}
.nb-feed{padding:6px 10px;max-height:240px;overflow-y:auto}
.nb-ask{border:1px solid var(--amb);border-radius:8px;margin:6px 9px;padding:8px 10px;background:var(--card);display:grid;gap:6px}
.nb-ask .q{white-space:pre-wrap;overflow-wrap:anywhere}
.nb-ask .b{display:flex;gap:8px;flex-wrap:wrap}
.nb-ev{display:flex;gap:8px;padding:5px 0;border-bottom:1px dashed var(--line-soft);font-size:12.5px}
.nb-ev .tm{color:var(--mut);width:64px;flex:none}
.nb-ev .tx{overflow-wrap:anywhere;min-width:0}
.nb-post{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.nb-post input{flex:1 1 140px;min-width:0}
.nb-empty{color:var(--mut);font-size:12.5px;padding:8px}
.nb-ship{display:grid;gap:12px}
.nb-health{display:grid;gap:12px}
.nb-scroll{overflow-x:auto}
.nb-tbl{width:100%;border-collapse:collapse;font-size:12.5px}
.nb-tbl th{text-align:left;color:var(--mut);font-weight:600;font-size:12px;padding:6px 10px;border-bottom:1px solid var(--line)}
.nb-tbl td{padding:6px 10px;border-bottom:1px solid var(--line-soft);vertical-align:top;overflow-wrap:anywhere}
.nb-tbl tr:last-child td{border-bottom:none}
.nb-subs{list-style:none;margin:0;padding:9px;display:grid;gap:8px}
.nb-sub{border:1px solid var(--line);border-radius:8px;padding:8px 10px;background:var(--card);display:grid;gap:5px;min-width:0}
.nb-sub .t{display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap}
.nb-sub.stale{color:var(--mut)}
.nb-sub.stale .nb-fill{background:var(--idle)}
.nb-bar{height:8px;border-radius:999px;background:var(--slot);border:1px solid var(--line);overflow:hidden}
.nb-fill{height:100%;background:var(--grn)}
.nb-fill.amb{background:var(--amb)}.nb-fill.red{background:var(--red)}
.nb-brief{padding:9px 12px;display:grid;gap:10px}
.nb-brief h4{margin:0 0 4px;font-size:13px}
.nb-theme{margin-top:2px}
.nb-cust{display:grid;gap:10px}
.nb-cc{border:1px solid var(--line);border-radius:9px;padding:10px 12px;background:var(--card);display:grid;gap:7px;min-width:0}
.nb-cc.red{border-color:var(--red-line)}.nb-cc.amb{border-color:var(--amb-line)}
.nb-cc .t{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.nb-cc .who{font-weight:600;overflow-wrap:anywhere}
.nb-cc .ask{font-size:14px;overflow-wrap:anywhere}
.nb-cc .sec{font-size:12.5px;overflow-wrap:anywhere;white-space:pre-wrap}
.nb-cc .sec b{color:var(--mut);font-weight:600}
.nb-chip{font-size:12px;font-weight:600;padding:0 8px;border-radius:999px;border:1px solid var(--line);color:var(--mut)}
.nb-chip.red{color:var(--red);border-color:var(--red-line)}.nb-chip.amb{color:var(--amb);border-color:var(--amb-line)}.nb-chip.grn{color:var(--grn);border-color:var(--grn-line)}
.nb-draft{border:1px solid var(--line);border-radius:7px;padding:8px 10px;background:var(--panel);white-space:pre-wrap;overflow-wrap:anywhere}
.nb-check{color:var(--amb);font-size:12.5px}
.nb-check ul{margin:2px 0 0;padding-left:1.2em}
.nb-acts{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.nb-cask{border:1px solid var(--amb);border-radius:8px;padding:8px 10px;background:var(--panel);display:grid;gap:6px}
.nb-cask .q{white-space:pre-wrap;overflow-wrap:anywhere;font-weight:600}
`;

function createComponents(React, deps) {
  const h = React.createElement;

  function Link({ url, children }) {
    const href = safeUrl(url);
    return href ? h("a", { href, target: "_blank", rel: "noreferrer" }, children) : h("span", null, children);
  }

  function Muted({ children }) {
    return h("span", { style: STYLE.muted }, children);
  }

  // deps.confirm is for tests only; the page asks in place (never a native dialog, see createAskStore).
  const asks = deps.asks ?? createAskStore();
  const confirmFor = (owner) => deps.confirm ?? ((question) => asks.ask(owner, question));

  async function post(build, owner) {
    let built;
    try {
      built = build();
    } catch (error) {
      return { status: "failed", error: error.message };
    }
    return confirmAndPost(deps.relay.snapshot().session, built, confirmFor(owner));
  }

  /** The open question for `owner`, with Confirm and Cancel; nothing when no ask is open there. */
  function ConfirmBar({ owner }) {
    const ask = React.useSyncExternalStore(asks.subscribe, asks.snapshot, asks.snapshot);
    if (!ask || ask.owner !== owner) return null;
    return h(
      "div",
      { className: "nb-ask", role: "alertdialog", "aria-label": "Confirm send" },
      h("div", { className: "q" }, ask.question),
      h(
        "div",
        { className: "b" },
        h("button", { type: "button", className: "nb-btn", onClick: () => ask.answer(true) }, "Confirm send"),
        h("button", { type: "button", onClick: () => ask.answer(false) }, "Cancel"),
      ),
    );
  }

  function statusText(result) {
    if (!result) return null;
    return h(Muted, null, result.error ? `${result.status}: ${result.error}` : result.status);
  }

  /** A one-line box that posts `build(text)` after a confirm. */
  function PostBox({ label, placeholder, build }) {
    const [text, setText] = React.useState("");
    const [result, setResult] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    return h(
      "form",
      {
        "aria-label": label,
        style: STYLE.form,
        async onSubmit(event) {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setResult({ status: "sending…" });
          const outcome = await post(() => build(text), label);
          setBusy(false);
          setResult(outcome);
          if (outcome.status === "sent") setText("");
        },
      },
      h("input", {
        "aria-label": label,
        placeholder,
        value: text,
        maxLength: MAX_POST_CHARS,
        style: { flex: "1 1 160px", minWidth: 0 },
        onChange: (event) => {
          setText(event.target.value);
          setResult(null);
        },
      }),
      h("button", { type: "submit", disabled: busy }, label),
      statusText(result),
      h(ConfirmBar, { owner: label }),
    );
  }

  function Header({ board, now, tabs, active, onSelect, theme, onTheme }) {
    const { snapshot, error, readError, relay, eventAt } = board;
    const generated = Number.isFinite(snapshot?.generated_at) ? snapshot.generated_at : eventAt;
    const stale = snapshot ? staleSince({ generated_at: generated }, now) : null;
    const hasShipping = isObject(snapshot?.shipping);
    const hasCustomers = isObject(snapshot?.customers_inbox);   // its errors show as the tab's grey note
    const errors = list(snapshot?.errors).filter((e) => !(hasShipping && isShippingError(e)) && !(hasCustomers && isCustomersError(e)));
    const stats = snapshot ? [...statCards(snapshot, now), ...customersStat(snapshot)] : [];
    return h(
      React.Fragment,
      null,
      h(
        "header",
        { className: "nb-top" },
        h(
          "div",
          { className: "nb-brand" },
          h("b", null, "KELCEE-OS"),
          h("span", null, `mission control · ${etClock(now)} ET`),
          h("span", null, snapshot ? `updated ${ageSince(generated, now)} ago (${clockTime(generated)})` : relay === "ready" ? "no board yet" : `relay ${relay}`),
          h(Tabs, { tabs, active, onSelect }),
          h("div", { className: "nb-theme" }, h(PanelTabs, { label: "Theme", tabs: THEMES, active: theme, onSelect: onTheme })),
        ),
        stats.map((stat) =>
          h(
            "div",
            { key: stat.key, className: "nb-kpi", "aria-label": stat.label },
            h("div", { className: "l" }, stat.label),
            h(
              "div",
              { className: `v${stat.tone ? ` nb-t-${stat.tone}` : ""}` },
              stat.key === "ci" ? h("span", { className: `nb-dot ${stat.tone}` }) : null,
              stat.value,
              stat.of ? h("small", null, ` / ${stat.of}`) : null,
            ),
            h("div", { className: "s" }, stat.sub),
          ),
        ),
      ),
      stale ? h("div", { role: "status", className: "nb-banner" }, `board stale since ${clockTime(stale)}`) : null,
      error ? h("div", { role: "alert", className: "nb-note" }, snapshot ? `${error}; showing the last good board.` : error) : null,
      readError ? h("div", { className: "nb-note" }, readError) : null,
      errors.length
        ? h("div", { className: "nb-note" }, `Missing parts: ${errors.map((e) => `${words(e.source)} (${words(e.error)})`).join("; ")}`)
        : null,
    );
  }

  function Tabs({ tabs, active, onSelect }) {
    return h(
      "nav",
      { "aria-label": "Board tabs", className: "nb-tabs" },
      tabs.map((tab) =>
        h("button", { key: tab.key, type: "button", className: "nb-tab", "aria-pressed": tab.key === active, onClick: () => onSelect(tab.key) }, tab.title),
      ),
    );
  }

  function PanelTabs({ label, tabs, active, onSelect }) {
    return h(
      "div",
      { className: "nb-tabs", role: "group", "aria-label": label },
      tabs.map((tab) =>
        h("button", { key: tab.key, type: "button", className: "nb-tab", "aria-pressed": tab.key === active, onClick: () => onSelect(tab.key) }, tab.title),
      ),
    );
  }

  function askedText(item, now) {
    const asked = askedLabel(item, now);
    return joinDots([asked && !asked.startsWith("asked") ? `asked ${asked}` : asked, words(item.from)]);
  }

  function OptionRow({ item, option, picked, dispatch }) {
    const [first, ...rest] = option.text.split("\n");
    return h(
      "button",
      {
        type: "button",
        className: `nb-o${option.recommended ? " rec" : ""}${picked ? " sel" : ""}`,
        "aria-pressed": picked,
        title: `(${option.key}) ${option.text}`,
        onClick: () => dispatch({ type: "pick", id: words(item.id), answer: option.key }),
      },
      h("span", { className: "k" }, option.key.toUpperCase()),
      h(
        "span",
        { className: "x" },
        first,
        option.recommended ? h("span", { className: "nb-recb" }, "★ recommended") : null,
        rest.length ? h("small", null, rest.join("\n")) : null,
      ),
    );
  }

  function DecisionCard({ item, now, focused, pick, draft, sent, dispatch }) {
    const options = decisionOptions(item);
    const shown = item.cut === true ? list(item.options) : options;
    const replies = decisionReplies(item);
    const full = words(item.question);
    const answerable = isObject(item.reply);
    const hasDraft = draft != null && draft !== "";
    return h(
      "article",
      { className: `nb-d${focused ? " foc" : ""}`, "data-id": words(item.id), "aria-label": item.num ? `Decision ${words(item.num)}` : words(item.summary) || words(item.question) },
      h(
        "div",
        { className: "nb-dh" },
        item.num ? h("span", { className: "nb-num" }, words(item.num)) : null,
        h("span", { className: `nb-tag ${words(item.kind)}` }, words(item.kind) || "item"),
        h("span", { className: "nb-age" }, askedText(item, now)),
      ),
      h("div", { className: "nb-q" }, words(item.summary) || full),
      sent
        ? h("div", { className: "nb-note" }, `sent ${clockTime(sent.at)}, still open on Tifa's board`)
        : null,
      item.kind === "decision" && (full || shown.length)
        ? h(
            "details",
            null,
            h("summary", null, "full question"),
            full ? h("div", { className: "nb-full" }, full) : null,
            shown.length
              ? h("ul", { style: { margin: 0, paddingLeft: "1.2em" } },
                  shown.map((o) => h("li", { key: words(o.key), className: "nb-full" }, `(${words(o.key)}) ${words(o.text)}${o.recommended === true ? " (recommended)" : ""}`)))
              : null,
          )
        : null,
      item.cut === true
        ? h("div", { className: "nb-note" }, "Cut to fit the board, so no letter buttons: the full text is in Tifa's chat. Answer there, or write the answer out below.")
        : answerable && item.kind === "decision" && !options.length
          ? h("div", { className: "nb-note" }, "No options to pick here: answer in Tifa's chat, or write the answer out below.")
          : null,
      answerable
        ? h(
            "div",
            { className: "nb-opts" },
            options.map((option) => h(OptionRow, { key: option.key, item, option, picked: !hasDraft && pick === option.key, dispatch })),
            replies.length
              ? h("div", { className: "nb-codes" },
                  replies.map((r) =>
                    h("button", {
                      key: r.code, type: "button", className: `nb-o${!hasDraft && pick === r.code ? " sel" : ""}`, style: { width: "auto" },
                      "aria-pressed": !hasDraft && pick === r.code, title: r.hint || undefined,
                      onClick: () => dispatch({ type: "pick", id: words(item.id), answer: r.code }),
                    }, r.code)))
              : null,
            h(
              "label",
              { className: "nb-other" },
              h("span", { className: "nb-note" }, "Other…"),
              h("input", {
                "aria-label": `Your answer to ${item.num ? words(item.num) : words(item.id)}`,
                placeholder: "type an answer",
                value: draft ?? "",
                maxLength: MAX_POST_CHARS,
                onChange: (event) => dispatch({ type: "pick", id: words(item.id), answer: event.target.value, typed: true }),
              }),
            ),
          )
        : null,
    );
  }

  function AnsweredCard({ entry, now }) {
    return h(
      "article",
      { className: "nb-d done" },
      h("div", { className: "nb-dh" }, entry.num ? h("span", { className: "nb-num" }, entry.num) : null, h("span", { className: "nb-age" }, `sent ${ageSince(entry.at, now)} ago`)),
      h("div", { className: "nb-q" }, entry.summary),
      h("div", { className: "nb-note" }, `sent "${entry.content}"`),
    );
  }

  const TYPING = new Set(["INPUT", "TEXTAREA", "SELECT"]);

  function Decisions({ items, rooms, now }) {
    const [state, dispatch] = React.useReducer(decisionsReducer, DECISIONS_START);
    const [view, setView] = React.useState("open");
    const [result, setResult] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const open = items;
    const drafts = state.drafts ?? {};
    const sentBy = new Map();
    for (const entry of state.answered) if (!sentBy.has(entry.id)) sentBy.set(entry.id, entry);
    // The snapshot, not local memory, says what is open: a decision it still lists stays out of Answered.
    const openIds = new Set(open.map((item) => words(item.id)));
    const answered = state.answered.filter((entry) => !openIds.has(entry.id));
    const answerFor = (item) => {
      const id = words(item.id);
      const draft = words(drafts[id]).trim();
      return draft || state.picks[id];
    };
    const picked = open.filter((item) => answerFor(item) != null).length;
    // Only answers the relay took move to Answered; one it did not take stays picked, so Send retries it.
    const send = async () => {
      if (busy) return;
      setBusy(true);
      setResult({ status: "sending…" });
      const answers = {};
      for (const item of open) {
        const answer = answerFor(item);
        if (answer != null) answers[words(item.id)] = answer;
      }
      const outcome = await sendAnswers(deps.relay.snapshot().session, open, rooms, answers, confirmFor("decisions"));
      if (outcome.sent.length) dispatch({ type: "sent", entries: outcome.sent, at: deps.clock() });
      setBusy(false);
      setResult(outcome);
    };
    const onKeyDown = (event) => {
      if (event.target !== event.currentTarget) return;
      if (view !== "open" || TYPING.has(event.target?.tagName) || event.metaKey || event.ctrlKey || event.altKey) return;
      const key = String(event.key || "");
      const focused = open[Math.min(state.focus, open.length - 1)];
      const move = (delta) => {
        dispatch({ type: "move", delta, count: open.length });
        if (!open.length) return;
        const next = open[Math.min(open.length - 1, Math.max(0, state.focus + delta))];
        const id = words(next?.id).replace(/["\\]/g, "\\$&");
        const card = id ? event.currentTarget?.querySelector?.(`[data-id="${id}"]`) : null;
        if (typeof card?.scrollIntoView === "function") card.scrollIntoView({ block: "nearest" });
      };
      let handled = true;
      if (key === "j" || key === "J") move(1);
      else if (key === "k" || key === "K") move(-1);
      else if (key === "r" || key === "R") dispatch({ type: "recommended", items: open });
      else if (key === "Enter") send();
      else if (/^[a-h]$/i.test(key) && focused && decisionOptions(focused).some((o) => o.key === key.toLowerCase()) && isObject(focused.reply)) {
        dispatch({ type: "pick", id: words(focused.id), answer: key.toLowerCase() });
      } else handled = false;
      if (handled) event.preventDefault?.();
    };
    const tabs = [
      { key: "open", title: `Open ${open.length}` },
      { key: "answered", title: `Answered ${answered.length}` },
    ];
    return h(
      "section",
      { className: "nb-panel nb-dec-panel", "aria-label": "Decisions" },
      h("div", { className: "nb-ph" }, h("h3", null, "Decisions"), h(PanelTabs, { label: "Decision view", tabs, active: view, onSelect: setView })),
      h(
        "div",
        { className: "nb-dec", tabIndex: 0, onKeyDown, "aria-label": "Decision list" },
        view === "open"
          ? open.length
            ? open.map((item, i) =>
                h(DecisionCard, {
                  key: words(item.id) || i, item, now, focused: i === state.focus,
                  pick: state.picks[words(item.id)], draft: drafts[words(item.id)], sent: sentBy.get(words(item.id)), dispatch,
                }))
            : h("div", { className: "nb-empty" }, "Nothing needs you.")
          : answered.length
            ? answered.map((entry, i) => h(AnsweredCard, { key: `${entry.id}-${i}`, entry, now }))
            : h("div", { className: "nb-empty" }, "Nothing answered from this board yet. Applied decisions stay in Tifa's chat."),
      ),
      h(ConfirmBar, { owner: "decisions" }),
      h(
        "div",
        { className: "nb-foot" },
        h(
          "span",
          { className: "nb-keys" },
          "Keys: ", h("span", { className: "nb-mono" }, "J/K"), " move · ", h("span", { className: "nb-mono" }, "A–D"), " pick · ",
          h("span", { className: "nb-mono" }, "Enter"), " send · ", h("span", { className: "nb-mono" }, "R"), " take all recs",
        ),
        result ? h("span", { className: "nb-note", role: "status" }, result.error ? `${result.status}: ${result.error}` : result.status) : null,
        h("button", { type: "button", className: "nb-btn", disabled: picked === 0 || busy, onClick: send }, `Send ${picked} answer${picked === 1 ? "" : "s"}`),
      ),
    );
  }

  function AgentTile({ agent, rooms, now }) {
    const tone = agentTone(agent);
    const line = agentLine(agent, now);
    const jobs = agentJobs(agent, now);
    const canNudge = !!agent.room && HEX64.test(words(agent.pubkey));
    return h(
      "div",
      { className: `nb-ag ${tone}`, "aria-label": words(agent.name) },
      h("div", { className: "n" }, h("span", { className: `nb-dot ${tone}` }), words(agent.name)),
      h("div", { className: "w", title: line }, line),
      jobs.length
        ? h("ul", { className: "nb-jobs" }, jobs.map((job, i) => h(
            "li",
            { key: i },
            job.more
              ? job.text
              : h(
                  "span",
                  null,
                  job.ref ? (job.url ? h(Link, { url: job.url }, job.ref) : job.ref) : null,
                  job.ref && (job.title || job.status || job.why) ? " " : null,
                  joinDots([job.title, job.status, job.why]),
                ),
          )))
        : null,
      canNudge
        ? h("details", null, h("summary", null, "nudge"),
            h(PostBox, { label: `Nudge ${words(agent.name)}`, placeholder: "short note", build: (text) => agentNudge(agent, rooms, text) }))
        : null,
    );
  }

  function Agents({ board, rooms, now }) {
    const [view, setView] = React.useState("active");
    const agents = allAgents(board);
    const problems = agents.filter((a) => ["bad", "warn"].includes(agentTone(a)));
    const active = agents.filter((a) => agentTone(a) !== "idle");
    const shown = view === "all" ? agents : view === "problems" ? problems : active;
    const tabs = [
      { key: "active", title: `Active ${active.length}` },
      { key: "all", title: `All ${agents.length}` },
      { key: "problems", title: `Problems ${problems.length}` },
    ];
    return h(
      "section",
      { className: "nb-panel", "aria-label": "Agents" },
      h("div", { className: "nb-ph" }, h("h3", null, "Agents"), h(PanelTabs, { label: "Agent view", tabs, active: view, onSelect: setView })),
      shown.length
        ? h("div", { className: "nb-agents" }, shown.map((agent, i) => h(AgentTile, { key: words(agent.agent) || words(agent.name) || i, agent, rooms, now })))
        : h("div", { className: "nb-empty" }, view === "problems" ? "No problems." : "No agent is working."),
    );
  }

  function PrRow({ pr, now }) {
    return h(
      "li",
      { className: pr.stuck ? "bad" : undefined },
      h(Link, { url: pr.url }, `#${words(pr.number)}`), " ",
      joinDots([words(pr.ticket), words(pr.title)]), " ",
      h("span", { className: "nb-note" }, [`review ${words(pr.review) || "?"}`, `checks ${words(pr.checks) || "?"}`, words(pr.merge), ageSince(pr.since, now)].filter(Boolean).join(" · ")),
      pr.stuck && pr.why ? ` stuck: ${words(pr.why)}` : null,
    );
  }

  function Lane({ lane, now }) {
    const lead = isObject(lane.lead) ? lane.lead : {};
    const counts = isObject(lane.counts) ? lane.counts : {};
    const panes = list(lane.panes);
    const stuckPanes = stuckFirst(panes).filter((p) => p.stuck);
    const prs = stuckFirst(lane.prs);
    const leadUp = ["up", "headless"].includes(lead.state);
    return h(
      "div",
      { className: "nb-lane", "aria-label": words(lane.name) || words(lane.lane) },
      h(
        "div",
        { className: "t" },
        h("b", null, h("span", { className: `nb-dot ${leadUp ? "grn" : "red"}` }), words(lane.name) || words(lane.lane)),
        h("span", { className: "c" }, `${isObject(lane.headless) ? words(lane.headless.text) || "headless running unknown" : `${counts.working ?? "?"}/${counts.panes ?? "?"} panes working`} · ${counts.prs ?? "?"} open PRs · ready ${counts.ready_free ?? "?"} free / ${counts.ready_blocked ?? "?"} blocked`),
      ),
      h(
        "div",
        { className: "nb-note" },
        h("span", { className: leadUp ? undefined : "nb-t-red" }, `lead ${words(lead.state) || "unknown"}`),
        lead.tick_at ? ` · last tick ${ageSince(lead.tick_at, now)} ago` : null,
      ),
      lane.error ? h("div", { className: "nb-note nb-t-red" }, `lane-status: ${words(lane.error)}`) : null,
      panes.length
        ? h(
            "div",
            { className: "nb-slots" },
            panes.map((pane, i) => {
              const slot = laneSlot(pane, now);
              return h("div", { key: `${slot.id}-${i}`, className: `nb-pn ${slot.tone}`, title: slot.title, "aria-label": slot.title },
                h("span", null, slot.id),
                slot.url
                  ? h("a", { href: slot.url, target: "_blank", rel: "noopener noreferrer" }, slot.label)
                  : h("span", null, slot.label),
                h("details", null,
                  h("summary", { "aria-label": `${slot.id} details` }, "details"),
                  h("span", { className: "nb-pn-full" }, slot.title)));
            }),
          )
        : null,
      stuckPanes.length
        ? h("ul", { className: "nb-rows" }, stuckPanes.map((pane, i) => h("li", { key: i, className: "bad" }, laneSlot(pane, now).title)))
        : null,
      prs.length
        ? h("details", null, h("summary", { className: "nb-note" }, `Open PRs (${prs.length})`),
            h("ul", { className: "nb-rows" }, prs.map((pr, i) => h(PrRow, { key: `${words(pr.number)}-${i}`, pr, now }))))
        : null,
      h(PostBox, { label: `Nudge ${words(lane.lane)}`, placeholder: "short note for the lane lead", build: (text) => laneNudge(lane, text) }),
    );
  }

  function Lanes({ lanes, now }) {
    return h(
      "section",
      { className: "nb-panel", "aria-label": "Build lanes" },
      h("div", { className: "nb-ph" }, h("h3", null, "Build lanes"), h("span", { className: "c" }, "green = building · amber = card held, not started · red = stuck")),
      h("div", { className: "nb-lanes" }, lanes.length ? lanes.map((lane, i) => h(Lane, { key: words(lane.lane) || i, lane, now })) : h("div", { className: "nb-empty" }, "No lanes on the board.")),
    );
  }

  function Feed({ snapshot }) {
    const events = feedEvents(snapshot);
    return h(
      "section",
      { className: "nb-panel", "aria-label": "Live feed" },
      h("div", { className: "nb-ph" }, h("h3", null, "Live feed"), h("span", { className: "c" }, "merges · releases · pages")),
      h(
        "div",
        { className: "nb-feed" },
        events.length
          ? events.map((event, i) =>
              h("div", { key: i, className: "nb-ev" },
                h("span", { className: "tm" }, etClock(event.at)),
                h("span", { className: "tx" }, h("span", { className: `nb-dot ${event.tone}` }), event.url ? h(Link, { url: event.url }, event.text) : event.text)))
          : h("div", { className: "nb-empty" }, "Nothing yet today."),
      ),
    );
  }

  function NowTab({ snapshot, now }) {
    const board = snapshot.now;
    const rooms = isObject(snapshot.rooms) ? snapshot.rooms : {};
    return h(
      "div",
      { className: "nb-grid" },
      h(Decisions, { items: list(board.needs_you), rooms, now }),
      h(
        "div",
        { className: "nb-right" },
        h(Lanes, { lanes: list(board.lanes), now }),
        h(Feed, { snapshot }),
        h(Agents, { board, rooms, now }),
      ),
    );
  }

  function TicketLink({ ticket, url }) {
    return ticket ? h(Link, { url: ticketUrl(ticket, url) }, words(ticket)) : null;
  }

  function Badge({ children }) {
    return h("span", { style: STYLE.badge }, children);
  }

  function None() {
    return h(Muted, null, "none");
  }

  function More({ count }) {
    return count ? h(Muted, null, `and ${count} more`) : null;
  }

  // One PR of a release group: #number, title, ticket on the first line; the group's release words always on the second.
  function ShipPrRow({ group, pr, release, now }) {
    const stuck = group === "stuck";
    const label = prReleaseLabel(group, pr, release, now);
    return h(
      "li",
      { style: { ...STYLE.item, ...(stuck ? STYLE.stuck : null) } },
      h(
        "div",
        { style: STYLE.row },
        h(Link, { url: pr.url }, `#${words(pr.number)}`),
        pr.title ? h("span", null, words(pr.title)) : null,
        h(TicketLink, { ticket: pr.ticket }),
      ),
      stuck ? h("div", null, label) : h("div", { style: STYLE.muted }, label),
    );
  }

  function ReleaseGroup({ group, release, now }) {
    const rows = list(release[group.key]);
    const counts = isObject(release.counts) ? release.counts : {};
    const more = moreCount(rows, counts[group.key]);
    const total = rows.length + more;
    return h(
      "div",
      { "aria-label": group.title },
      h("h3", { style: { ...STYLE.heading, ...(group.key === "stuck" && total ? STYLE.stuck : null) } }, `${group.title} (${total})`),
      rows.length
        ? h("ul", { style: STYLE.rows }, rows.map((pr, i) => h(ShipPrRow, { key: `${words(pr.number)}-${i}`, group: group.key, pr, release, now })))
        : more
          ? null
          : h(None),
      h(More, { count: more }),
    );
  }

  function Release({ release, now }) {
    const labels = releaseLabels(release, now);
    return h(
      "section",
      { className: "ui-card", style: STYLE.card, "aria-label": "Release" },
      h("h2", { style: STYLE.bigHeading }, "Release"),
      h("div", { style: STYLE.row }, h("strong", null, labels.last), labels.next ? h("span", null, labels.next) : null),
      RELEASE_GROUPS.map((group) => h(ReleaseGroup, { key: group.key, group, release, now })),
    );
  }

  function PartsList({ parts }) {
    const items = list(parts?.items);
    if (!items.length && !parts?.more) return null;
    return h(
      "details",
      null,
      h("summary", null, "parts"),
      h(
        "ul",
        { style: STYLE.rows },
        items.map((item, i) =>
          h(
            "li",
            { key: `${words(item.ticket)}-${i}`, style: STYLE.row },
            h(TicketLink, { ticket: item.ticket, url: item.url }),
            h("span", null, words(item.title)),
            h(Muted, null, joinDots([item.done === true ? "shipped" : "not shipped", Number.isFinite(item.pr) ? `#${item.pr}` : "", partLiveLabel(item)])),
          ),
        ),
      ),
      h(More, { count: Number.isFinite(parts?.more) ? parts.more : 0 }),
    );
  }

  // One customer ticket: who and what on the first line; status words on the second, as inline text (not flex
  // items) joined by SEP, so a wrap never strands a dot at a line's start or end.
  function CustomerRow({ item, now }) {
    const opened = ageSince(item.opened_at, now);
    const status = [
      h(Muted, null, partsText(item.parts)),
      h(Badge, null, liveLabel(item.live)),
      h(Badge, null, repliedLabel(item.replied)),
      stageText(item) ? h("span", null, stageText(item)) : null,
      opened ? h(Muted, null, `opened ${opened} ago`) : null,
    ].filter(Boolean);
    return h(
      "li",
      { style: STYLE.item },
      h(
        "div",
        { style: STYLE.row },
        h(TicketLink, { ticket: item.ticket, url: item.url }),
        h("strong", null, words(item.customer) || "unknown customer"),
        h("span", null, words(item.ask)),
      ),
      h("div", null, ...status.flatMap((node, i) => (i ? [SEP, node] : [node]))),
      h(PartsList, { parts: item.parts }),
    );
  }

  function Customers({ customers, now }) {
    return h(
      "section",
      { className: "ui-card", style: STYLE.card, "aria-label": "Customers" },
      h("h2", { style: STYLE.bigHeading }, `Customers (${customers.length})`),
      customers.length
        ? h("ul", { style: { ...STYLE.rows, display: "grid", gap: "var(--space-2)" } }, customers.map((item, i) => h(CustomerRow, { key: `${words(item.ticket)}-${i}`, item, now })))
        : h(None),
    );
  }

  function HealthAgents({ agents }) {
    const head = ["Agent", "Model", "Login", "State", "Last active"];
    return h(
      "section",
      { className: "nb-panel", "aria-label": "Agents" },
      h("div", { className: "nb-ph" }, h("h3", null, "Agents"), h("span", { className: "c" }, `${agents.length}`)),
      agents.length
        ? h(
            "div",
            { className: "nb-scroll" },
            h(
              "table",
              { className: "nb-tbl" },
              h("thead", null, h("tr", null, head.map((title) => h("th", { key: title, scope: "col" }, title)))),
              h(
                "tbody",
                null,
                agents.map((a, i) =>
                  h(
                    "tr",
                    { key: `${a.name}-${i}`, "aria-label": a.name },
                    h("td", null, h("span", { className: `nb-dot ${a.tone}` }), h("b", null, a.name)),
                    h("td", { className: "nb-mono", title: a.provider || undefined }, a.model),
                    h("td", null, a.login),
                    h("td", { className: a.tone === "bad" ? "nb-t-red" : a.tone === "warn" ? "nb-t-amb" : undefined },
                      a.state, a.note ? h("div", { className: "nb-note" }, a.note) : null),
                    h("td", null, a.lastActive),
                  ),
                ),
              ),
            ),
          )
        : h("div", { className: "nb-empty" }, "No agents in the health part."),
    );
  }

  function SubscriptionRow({ view }) {
    const usage = [
      view.pct == null ? null : h("span", { className: view.stale ? undefined : `nb-t-${view.tone}` }, `${view.pct}%`),
      view.amount || null,
      view.resets || null,
    ].filter(Boolean);
    return h(
      "li",
      { className: `nb-sub${view.stale ? " stale" : ""}`, "aria-label": view.name },
      h("div", { className: "t" }, h("b", null, view.name), view.who ? h("span", { className: "nb-note" }, view.who) : null),
      view.pct == null
        ? null
        : h(
            "div",
            { className: "nb-bar", role: "progressbar", "aria-label": `${view.name} use`, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": view.pct },
            h("div", { className: `nb-fill ${view.tone}`, style: { width: `${view.width}%` } }),
          ),
      usage.length ? h("div", null, ...usage.flatMap((node, i) => (i ? [SEP, node] : [node]))) : null,
      view.note ? h("div", { className: "nb-note" }, view.note) : null,
      view.stale ? h("div", { className: "nb-note" }, `stale: read ${view.read} ago`) : null,
    );
  }

  function HealthTab({ snapshot, now }) {
    const health = isObject(snapshot.health) ? snapshot.health : {};
    const agents = list(health.agents).map((agent) => healthAgentView(agent, now));
    const subs = subscriptionsClosestFirst(health.subscriptions).map((sub) => subscriptionView(sub, now));
    const errors = healthErrors(health.errors);
    return h(
      "div",
      { className: "nb-health" },
      h(HealthAgents, { agents }),
      h(
        "section",
        { className: "nb-panel", "aria-label": "Subscriptions" },
        h("div", { className: "nb-ph" }, h("h3", null, "Subscriptions"), h("span", { className: "c" }, "closest to the limit first")),
        subs.length
          ? h("ul", { className: "nb-subs" }, subs.map((view, i) => h(SubscriptionRow, { key: `${view.name}-${i}`, view })))
          : h("div", { className: "nb-empty" }, "No subscriptions in the health part."),
      ),
      errors.length ? h("div", { className: "nb-note", "aria-label": "Health errors" }, errors.map((line, i) => h("div", { key: i }, line))) : null,
    );
  }

  // Plain text only: every value is a React text child, so markup in the snapshot shows as written.
  function BriefTab({ snapshot }) {
    const brief = briefView(snapshot.brief);
    return h(
      "section",
      { className: "nb-panel", "aria-label": brief.title },
      h(
        "div",
        { className: "nb-ph" },
        h("h3", null, brief.title),
        h("span", { className: "c" }, brief.date, brief.date && (brief.sourceUrl || brief.sourceText) ? SEP : null,
          brief.sourceUrl ? h(Link, { url: brief.sourceUrl }, "source") : brief.sourceText ? `source: ${brief.sourceText}` : null),
      ),
      h(
        "div",
        { className: "nb-brief" },
        brief.sections.length
          ? brief.sections.map((section, i) =>
              h(
                "div",
                { key: `${section.title}-${i}`, "aria-label": section.title || undefined },
                section.title ? h("h4", null, section.title) : null,
                section.lines.length
                  ? h("ul", { className: "nb-rows" }, section.lines.map((line, j) => h("li", { key: j, className: "nb-full" }, line)))
                  : h(None),
              ),
            )
          : h("div", { className: "nb-empty" }, "The brief is empty."),
      ),
    );
  }

  function ShippingTab({ snapshot, now }) {
    const shipping = isObject(snapshot.shipping) ? snapshot.shipping : {};
    const notes = shippingErrors(snapshot.errors);
    return h(
      React.Fragment,
      null,
      notes.length ? h("div", { style: STYLE.muted }, notes.join("; ")) : null,
      h(Release, { release: isObject(shipping.release) ? shipping.release : {}, now }),
      h(Customers, { customers: list(shipping.customers), now }),
    );
  }

  // ---- Customers tab: one card per open customer ticket, Kelc's approvals in place
  const customerAsks = deps.customerAsks ?? createCustomerAsks();

  /** The open question for this card, with Confirm send and Cancel; nothing when none is open here. */
  function CardConfirm({ owner }) {
    const ask = React.useSyncExternalStore(customerAsks.subscribe, customerAsks.snapshot, customerAsks.snapshot);
    if (!ask || ask.owner !== owner) return null;
    return h(
      "div",
      { className: "nb-cask", role: "alertdialog", "aria-label": "Confirm send" },
      h("div", { className: "q" }, ask.question),
      h(
        "div",
        { className: "nb-acts" },
        h("button", { type: "button", className: "nb-btn", onClick: () => ask.answer(true) }, "Confirm send"),
        h("button", { type: "button", onClick: () => ask.answer(false) }, "Cancel"),
      ),
    );
  }

  function CustomerCard({ row, rooms, now }) {
    const t = row.ticket;
    const key = words(t.key);
    const [result, setResult] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const controls = decisionControls(t.decision);
    const reply = replyView(t, now);
    const builds = list(t.build_tickets);

    // Ask in the card, then post as Kelc and wait for the relay (postAndConfirm: "sent" only once it took it).
    async function act(build) {
      if (busy) return;
      let built;
      try {
        built = build();
      } catch (error) {
        setResult({ status: "failed", error: error.message });
        return;
      }
      setBusy(true);
      if (!(await customerAsks.ask(key, built.confirm))) {
        setBusy(false);
        setResult({ status: "cancelled: you did not confirm" });
        return;
      }
      setResult({ status: "sending…" });
      const outcome = await postAndConfirm(deps.relay.snapshot().session, built, deps.timers ?? globalThis);
      setBusy(false);
      setResult(outcome.ok ? { status: "sent" } : { status: outcome.status, error: outcome.error });
    }

    return h(
      "li",
      { className: `nb-cc ${row.chip.tone}`, "aria-label": `${key} ${words(t.customer)}` },
      h(
        "div",
        { className: "t" },
        h("span", { className: "who" }, row.who),
        h("span", { className: `nb-chip ${row.chip.tone}` }, row.chip.text),
        row.wait ? h("span", { className: "nb-age" }, `waiting ${row.wait}`) : null,
      ),
      h("div", { className: "ask" }, words(t.ask) || words(t.title)),
      words(t.triage_summary)
        ? h("div", { className: "sec" }, h("b", null, "Squall found: "), words(t.triage_summary), t.summary_cut ? h(Muted, null, " (cut to fit; the ticket has it all)") : null)
        : null,
      words(t.decision?.recommendation) ? h("div", { className: "sec" }, h("b", null, "Recommendation: "), words(t.decision.recommendation)) : null,
      controls.appliedText ? h("div", { className: "sec" }, controls.appliedText) : null,
      builds.length
        ? h("div", { className: "sec" }, h("b", null, "Build tickets: "),
            ...builds.flatMap((b, i) => [i ? SEP : null, h(TicketLink, { key: `${words(b.key)}-${i}`, ticket: b.key, url: b.url }), b.state ? ` ${words(b.state)}` : ""]).filter((n) => n != null && n !== ""))
        : null,
      controls.buttons.length
        ? h(
            "div",
            { className: "nb-acts", role: "group", "aria-label": `Decision ${words(t.decision.n)}` },
            controls.buttons.map((b) =>
              h(
                "button",
                { key: b.answer, type: "button", className: b.recommended ? "nb-btn" : undefined, disabled: busy,
                  onClick: () => act(() => customerDecisionPost(t, rooms, b.answer)) },
                b.label,
                b.recommended ? h("span", { className: "nb-recb" }, "recommended") : null,
              ),
            ),
          )
        : null,
      reply.mode === "sent" ? h("div", { className: "sec" }, reply.sentText) : null,
      reply.mode === "sending" ? h("div", { className: "nb-check" }, "A send of this reply started and did not finish: check the CRM thread before anything else.") : null,
      reply.draft && reply.mode !== "sent"
        ? h(
            "div",
            { className: "sec", "aria-label": "Draft reply" },
            h("b", null, "Draft reply to the customer:"),
            reply.unverified.length
              ? h("div", { className: "nb-check" }, "Check before sending:", h("ul", null, reply.unverified.map((u, i) => h("li", { key: i }, u))))
              : null,
            h("div", { className: "nb-draft" }, reply.draft),
            reply.mode === "draft" ? h(Muted, null, "Closeout's draft: it is approved and sent through Quistis's closeout, not here.") : null,
          )
        : null,
      reply.mode === "approve"
        ? h("div", { className: "nb-acts" },
            h("button", { type: "button", className: "nb-btn", disabled: busy, onClick: () => act(() => replyApprovePost(t)) }, "Approve and send"))
        : null,
      h(CardConfirm, { owner: key }),
      result
        ? h(Muted, null, result.error ? `${result.status}: ${result.error}` : result.status === "sent"
            ? "sent: Cid answers in the now-board channel with ok or error within a minute"
            : result.status)
        : null,
      h("div", { className: "sec" }, h(TicketLink, { ticket: key, url: t.url }), words(t.title) ? ` ${words(t.title)}` : ""),
    );
  }

  function CustomersTab({ snapshot, now }) {
    const view = customersView(snapshot.customers_inbox, now);
    return h(
      "section",
      { className: "nb-panel", "aria-label": "Customers" },
      h(
        "div",
        { className: "nb-ph" },
        h("h3", null, "Customers"),
        h("span", { className: "c" }, view.available ? `${view.rows.length} open${view.asOf ? ` · list as of ${clockTime(view.asOf)}` : ""}` : ""),
      ),
      !view.available
        ? h("div", { className: "nb-empty", role: "status" }, view.note)
        : h(
            "div",
            { style: { padding: "9px" } },
            view.rows.length
              ? h("ul", { className: "nb-cust", style: { listStyle: "none", margin: 0, padding: 0 } },
                  view.rows.map((row, i) => h(CustomerCard, { key: `${words(row.ticket.key)}-${i}`, row, rooms: snapshot.rooms, now })))
              : h("div", { className: "nb-empty" }, "No open customer ticket older than a day."),
            view.cutDeclined ? h("div", { className: "nb-note" }, `and ${view.cutDeclined} declined tickets not shown (board size)`) : null,
          ),
    );
  }

  function useNow() {
    const [now, setNow] = React.useState(() => deps.clock());
    React.useEffect(() => {
      const id = setInterval(() => setNow(deps.clock()), TICK_MS);
      return () => clearInterval(id);
    }, []);
    return now;
  }

  return function NowPage() {
    const board = React.useSyncExternalStore(deps.store.subscribe, deps.store.snapshot, deps.store.snapshot);
    const [tab, setTab] = React.useState("now");
    const [theme, setTheme] = React.useState(() => loadTheme(deps.storage));
    const onTheme = (choice) => {
      saveTheme(deps.storage, choice);
      setTheme(themeChoice(choice));
    };
    const now = useNow();
    const tabs = tabsFor(board.snapshot);
    const active = tabs.some((t) => t.key === tab) ? tab : "now";
    return h(
      "div",
      { className: "nb-mc", "data-theme": theme },
      h("style", null, MC_CSS),
      h(Header, { board, now, tabs, active, onSelect: setTab, theme, onTheme }),
      !board.snapshot
        ? h(Muted, null, "Waiting for the first board from the publisher.")
        : active === "now"
          ? h(NowTab, { snapshot: board.snapshot, now })
          : active === "customers_inbox"
          ? h(CustomersTab, { snapshot: board.snapshot, now })
          : active === "shipping"
            ? h("div", { className: "nb-ship" }, h(ShippingTab, { snapshot: board.snapshot, now }))
            : active === "health"
              ? h(HealthTab, { snapshot: board.snapshot, now })
              : active === "brief"
                ? h(BriefTab, { snapshot: board.snapshot })
                : h(Muted, null, "This tab comes in a later phase."),
    );
  };
}

/** The page component, built from injected services; exported for tests. */
export function createNowPage(React, deps) {
  return createComponents(React, {
    clock: () => Math.floor(Date.now() / 1000),
    ...deps,
    storage: deps.storage === undefined ? browserStorage() : deps.storage,
  });
}

export function apply(ctx) {
  const store = createBoardStore();
  ctx.effect(() => followBoard(ctx.relay, store));
  ctx.pages.register({
    id: "now",
    title: "Now",
    primary: true,
    component: createNowPage(ctx.react, { store, relay: ctx.relay }),
  });
}
