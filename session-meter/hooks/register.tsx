import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionContextBreakdown } from 'claude-code'

import type { MeterBreakdown, MeterItem, MeterLane, MeterNote, MeterReading, MeterRequest, MeterReset, MeterResume, MeterSample, MeterSpan, MeterTurn } from '../types'

const PANE = 'ctx'
// The dock asks for 36 body columns, about 28% of a 128-column terminal: the transcript keeps the room,
// as an editor's side rail does. The engine caps the dock at 45% of the terminal and floors it at 24.
const COLUMNS = 36
// A level fires again only once its figure has fallen this far below it: a window reset or a /compact.
const REARM = 10
// Pace needs this much history in the current window before it projects anything.
const PACE_MIN_MS = 10 * 60_000
const EIGHTHS = ' ▏▎▍▌▋▊▉'
const KEEP = 30
// Spans kept per turn; a long agentic turn keeps its latest ones.
const SPANS = 400

export const levels = (contextAt: number) => [
  { id: 'five_hour:80', kind: 'five_hour', at: 80 },
  { id: 'seven_day:80', kind: 'seven_day', at: 80 },
  { id: 'seven_day:90', kind: 'seven_day', at: 90 },
  { id: `context:${contextAt}`, kind: 'context', at: contextAt },
]
type Level = ReturnType<typeof levels>[number]
// The tool the model calls to compact or clear on its own; registered only when contextAction is not `suggest`.
const RESET = 'context_reset'
const RESET_TOOL = 'mcp__session-meter__context_reset'
// After a clear the model has only the handoff, so one shorter than this cannot carry the goal, state and next step.
const HANDOFF_MIN = 200
const ACTIONS = ['suggest', 'compact', 'compact-or-clear'] as const
export type ContextAction = (typeof ACTIONS)[number]

// A value outside the manifest's choices or range falls back to the default, so a typo can never turn the tool on.
export const readOptions = (options: Readonly<Record<string, unknown>>) => {
  const action = ACTIONS.find(a => a === options.contextAction) ?? 'suggest'
  const at = Number(options.contextAt)
  return { action, contextAt: Number.isFinite(at) && at >= 10 && at <= 95 ? at : 60, commitNudge: options.commitNudge === true }
}

// The same commit check as review-ping, copied: a mod must work without the others, and mods cannot import each other.
const COMMIT = /\bgit\b[^;&|\n]*\bcommit\b/
// git commit prints "[main abc1234] message"; a root commit or a detached HEAD puts more words before the hash.
const COMMITTED = /^\[[^\]\n]* [0-9a-f]{7,40}\] /m

// Reads right alone and beside another mod's note on the same commit, such as a request to review it. It leaves the
// user's own steps first: told to stop before them, models in live runs did the steps and then forgot the reset.
export const nudge = (pct: number) =>
  `session-meter: an automatic note the user does not see. The commit is done and the context window is ${Math.round(pct)}% full. Before you end this turn, call the ${RESET} tool without asking the user. First finish any review this commit still needs and the steps the user asked for in this turn.`

const WINDOWS = [
  { kind: 'five_hour', label: '5h' },
  { kind: 'seven_day', label: '7d' },
]

const reading = atom({ plugin: 'session-meter', key: 'reading' } as const, { context: null, limits: [] } as MeterReading)
const fired = atom({ plugin: 'session-meter', key: 'fired' } as const, [] as string[])
const breakdown = atom({ plugin: 'session-meter', key: 'breakdown' } as const, null as MeterBreakdown | null)
const history = atom({ plugin: 'session-meter', key: 'history' } as const, [] as number[])
const samples = atom({ plugin: 'session-meter', key: 'samples' } as const, [] as MeterSample[])
const notes = atom({ plugin: 'session-meter', key: 'notes' } as const, [] as MeterNote[])
const requests = atom({ plugin: 'session-meter', key: 'requests' } as const, [] as MeterRequest[])
// The turn as a timeline, copied from turn-timeline: lanes per loop, a span per model request and tool call.
const turn = atom({ plugin: 'session-meter', key: 'turn' } as const, null as MeterTurn | null)
// The reset the model asked for, run when its turn ends, and the next step it leaves behind. Held by the host, so a
// hot reload of this module between the call, the reset and the Continue's dequeue keeps them.
const pending = atom({ plugin: 'session-meter', key: 'pending' } as const, null as MeterReset | null)
// What the model reads once a reset ends, sent as a prompt of its own. A prompt sent while the reset ran is dequeued
// ahead of that one, so it carries the text instead and the separate prompt is dropped when its turn comes. It is
// `ready` only once the reset call has resolved; a prompt dequeued before that leaves the step to the separate prompt.
// A compact that waits has no separate prompt, so its text goes only with the next prompt the user sends.
const resume = atom({ plugin: 'session-meter', key: 'resume' } as const, null as MeterResume | null)

// Subagent ids never change type, so one lookup per id is enough.
const agentTypes = new Map<string, string>()

const valueOf = (r: MeterReading, kind: string) =>
  kind === 'context' ? (r.context ?? undefined) : r.limits.find(l => l.kind === kind)?.percentUsed

export const cross = (r: MeterReading, firedIds: readonly string[], list = levels(60)) => {
  const kept = firedIds.filter(id => {
    const level = list.find(l => l.id === id)
    const value = level && valueOf(r, level.kind)
    return level !== undefined && (value === undefined || value >= level.at - REARM)
  })
  const fresh = list.filter(l => !kept.includes(l.id) && (valueOf(r, l.kind) ?? 0) >= l.at)
  return { fired: [...kept, ...fresh.map(l => l.id)], fresh }
}

export const duration = (ms: number) => {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min >= 1440) return `${Math.floor(min / 1440)}d${Math.floor((min % 1440) / 60)}h`
  if (min >= 60) return `${Math.floor(min / 60)}h${min % 60}m`
  return `${min}m`
}

export const elapsed = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return ms < 60_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : `${Math.floor(s / 60)}m${s % 60}s`
}

const resetsIn = (resetsAt: string | undefined, now: number) => (resetsAt ? Date.parse(resetsAt) - now : 0)

export const note = (r: MeterReading, fresh: readonly Level[], now: number, action: ContextAction = 'suggest') => {
  const kinds = [...new Set(fresh.map(l => l.kind))]
  const lines = kinds.map(kind => {
    const pct = Math.round(valueOf(r, kind) ?? 0)
    const resets = duration(resetsIn(r.limits.find(l => l.kind === kind)?.resetsAt, now))
    if (kind === 'five_hour')
      return `- The 5-hour usage window is at ${pct}% (resets in ${resets}). Tell the user in one short line. Do not stop or slow down: the session continues automatically at the usage limit, so hitting it only pauses work until the reset.`
    if (kind === 'seven_day')
      return `- The 7-day usage window is at ${pct}% (resets in ${resets}). Warn the user clearly: if it runs out, work stops and does NOT resume on its own when the reset is over 24 hours away. Before starting any large new task, ask the user whether to proceed.`
    if (action !== 'suggest')
      return `- The context window is ${pct}% full. At the next natural break, call the ${RESET} tool yourself, as its description says. Do not ask the user first.`
    return `- The context window is ${pct}% full. From now on, when a request starts new work: if it continues the current work, suggest /compact at a natural break; if it is unrelated and needs nothing from this conversation, suggest a fresh session (/clear or a new terminal); if it is new but needs a few facts from here, suggest a short handoff and then a fresh session. If the current request already starts new work, apply this now. Suggest it once; the user decides.`
  })
  return ['session-meter: an automatic note the user does not see. Mention it once; do not repeat it in later replies.', ...lines].join('\n')
}

const noteLabel = (fresh: readonly Level[]) => {
  const top = new Map(fresh.map(l => [l.kind, l.at]))
  const name: Record<string, string> = { five_hour: '5h window', seven_day: '7d window', context: 'context' }
  return [...top].map(([kind, at]) => `${name[kind]} crossed ${at}%`).join(', ')
}

// Projects when a window fills, from the samples taken since its last reset; idle time counts, so it errs late, not early.
export const pace = (list: readonly MeterSample[], kind: string, now: number) => {
  const mine = list.filter(s => s.kind === kind)
  const last = mine.at(-1)
  if (!last) return { kind: 'measuring' as const }
  const first = mine.find(s => s.resetsAt === last.resetsAt)
  if (!first || now - first.at < PACE_MIN_MS || last.pct <= first.pct) return { kind: 'measuring' as const }
  const perMs = (last.pct - first.pct) / (now - first.at)
  const fullIn = (100 - last.pct) / perMs
  const resets = resetsIn(last.resetsAt, now)
  return fullIn < resets ? { kind: 'full' as const, inMs: fullIn } : { kind: 'fine' as const }
}

// A bar chart in braille, two values per cell and four dots of height per row, bottom row first in the dot math.
export const braille = (values: readonly number[], max: number, cols: number, rows: number) => {
  const LEFT = [0x40, 0x04, 0x02, 0x01]
  const RIGHT = [0x80, 0x20, 0x10, 0x08]
  const heights = values.slice(-cols * 2).map(v => Math.round((Math.min(v, max) / Math.max(1, max)) * rows * 4))
  if (heights.length % 2) heights.unshift(0)
  return Array.from({ length: rows }, (_, r) => {
    const floor = (rows - 1 - r) * 4
    let line = ''
    for (let i = 0; i < heights.length; i += 2) {
      const dots = (h: number, bits: number[]) => bits.slice(0, Math.max(0, Math.min(4, h - floor))).reduce((a, b) => a | b, 0)
      line += String.fromCharCode(0x2800 + dots(heights[i] ?? 0, LEFT) + dots(heights[i + 1] ?? 0, RIGHT))
    }
    return line
  })
}

export const cells = (part: number, whole: number, width: number) => (whole > 0 ? Math.round((part / whole) * width) : 0)

export const tokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n)

export const heaviest = (b: Pick<SessionContextBreakdown, 'memoryFiles' | 'mcpTools' | 'skills' | 'slashCommands' | 'agents'>) => {
  const servers = new Map<string, number>()
  for (const t of b.mcpTools) if (t.isLoaded) servers.set(t.serverName, (servers.get(t.serverName) ?? 0) + t.tokens)
  const items: MeterItem[] = [
    ...b.memoryFiles.map(f => ({ name: f.path.split('/').pop() ?? f.path, tokens: f.tokens })),
    ...[...servers].map(([name, n]) => ({ name: `${name} MCP`, tokens: n })),
    ...(b.skills ? [{ name: 'Skills listing', tokens: b.skills.tokens }] : []),
    ...(b.slashCommands ? [{ name: 'Slash commands', tokens: b.slashCommands.tokens }] : []),
    ...b.agents.map(a => ({ name: `${a.agentType} agent`, tokens: a.tokens })),
  ]
  return items.sort((x, y) => y.tokens - x.tokens).slice(0, 3)
}

// What a tool call is about, in a few words: the command, the file's name, the pattern, the URL.
export const target = (input: Record<string, unknown>) => {
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'description', 'query', 'prompt', 'skill']) {
    const value = input[key]
    if (typeof value !== 'string' || !value) continue
    const text = key === 'file_path' || key === 'path' ? (value.split('/').pop() ?? value) : value
    return text.replace(/\s+/g, ' ').trim()
  }
  return ''
}

export const toolName = (tool: string) => (tool.startsWith('mcp__') ? (tool.split('__').at(-1) ?? tool) : tool)

// --- the turn as a timeline, copied from turn-timeline -----------------------------------
// Two mods cannot import each other, so what the Timeline, Where time went and Slowest boxes draw is carried here.
// A span is one model request or tool call on a loop's lane; a turn holds the lanes opened so far.

export const clock = (ms: number) => {
  const s = Math.max(0, ms / 1000)
  if (s < 10) return `${s.toFixed(1)}s`
  if (s < 60) return `${Math.round(s)}s`
  const r = Math.round(s)
  return r % 60 ? `${Math.floor(r / 60)}m${r % 60}s` : `${r / 60}m`
}

const live = (s: MeterSpan, now: number) => s.end ?? now

// One lane's cells: a tool call wins a cell over a model request, and any overlap counts, so a short call still shows.
export const laneCells = (spans: readonly MeterSpan[], start: number, end: number, cols: number, now: number) => {
  const step = Math.max(1, end - start) / Math.max(1, cols)
  return Array.from({ length: cols }, (_, i) => {
    const t0 = start + i * step
    const t1 = t0 + step
    const hits = spans.filter(s => s.start < t1 && live(s, now) > t0)
    const tool = hits.find(s => s.kind === 'tool')
    if (tool) return tool.ok === false ? 'failed' : 'tool'
    return hits.length ? 'model' : 'idle'
  })
}

// Where the main loop's wall-clock went, sampled: at each instant the oldest running tool, else a model request, else idle.
export const breakdownOf = (spans: readonly MeterSpan[], start: number, end: number, now: number, samples = 600) => {
  const totals = new Map<string, number>()
  const span = Math.max(1, end - start)
  const step = span / samples
  for (let i = 0; i < samples; i++) {
    const t = start + (i + 0.5) * step
    const running = spans.filter(s => s.start <= t && live(s, now) > t)
    const tool = running.filter(s => s.kind === 'tool').sort((a, b) => a.start - b.start)[0]
    const key = tool ? tool.name : running.length ? 'model' : 'idle'
    totals.set(key, (totals.get(key) ?? 0) + step)
  }
  return [...totals].map(([name, ms]) => ({ name, ms, pct: span > 0 ? (ms / span) * 100 : 0 })).sort((a, b) => b.ms - a.ms)
}

// An axis row with a few round labels, each left-aligned at its column and never overlapping the last.
export const axis = (duration: number, cols: number) => {
  const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].map(s => s * 1000)
  const step = STEPS.find(s => duration / s <= 3) ?? 3_600_000
  let row = ''
  for (let t = 0; t <= duration; t += step) {
    const col = Math.round((t / Math.max(1, duration)) * Math.max(0, cols - 1))
    const label = t === 0 ? '0' : clock(t)
    if (col < row.length + 1 && row.length) continue
    if (col + label.length > cols) break
    row = row.padEnd(col) + label
  }
  return row
}

// Consecutive cells of one colour as one part of a real bar.
const runs = (cells: readonly Seg[]) =>
  cells.reduce<{ n: number; c?: string }[]>((out, s) => {
    const last = out.at(-1)
    if (last && last.c === s.c) last.n += s.t.length
    else out.push({ n: s.t.length, c: s.c })
    return out
  }, [])

// A name column that keeps a blank cell before what follows: "general-purpose" reads "general-…",
// and a numbered lane keeps its number: "general-purpose 2" reads "genera… 2".
export const column = (text: string, w: number) => {
  if (text.length < w) return text.padEnd(w)
  const n = / \d+$/.exec(text)?.[0] ?? ''
  return `${text.slice(0, Math.max(0, w - 2 - n.length))}…${n} `
}

// Opens a span on its loop's lane, adding the lane on first sight; returns the span id to close it with.
const openSpan = async ($: EngineInterface, agentId: string | undefined, kind: MeterSpan['kind'], name: string, detail: string) => {
  const at = await $.clock.now()
  const lane = agentId ?? 'main'
  const label = agentId ? await agentLabel($, agentId) : 'main'
  const id = `${lane}:${kind}:${at}:${Math.random().toString(36).slice(2, 6)}`
  await update($, turn, t => {
    const base = t ?? { start: at, lanes: [{ id: 'main', label: 'main' }], spans: [] }
    const same = base.lanes.filter(l => l.label === label || l.label.startsWith(`${label} `)).length
    const lanes = base.lanes.some(l => l.id === lane) ? base.lanes : [...base.lanes, { id: lane, label: same ? `${label} ${same + 1}` : label }]
    return { ...base, lanes, spans: [...base.spans, { id, lane, kind, name, detail, start: at }].slice(-SPANS) }
  })
  return id
}

const closeSpan = async ($: EngineInterface, id: string, ok?: boolean) => {
  const end = await $.clock.now()
  await update($, turn, t => (t ? { ...t, spans: t.spans.map(s => (s.id === id ? { ...s, end, ok } : s)) } : t))
}

// A module reloaded mid-session starts with an empty turn, while the requests it logged across the reload stay.
// Those requests already carry a loop, a start and a duration, so the timeline can be rebuilt from them rather
// than sitting at 0.0s: one model span per request, a lane per agent it ran on. Tool and idle time were never
// recorded that way, and are left unknown instead of counted as zero.
export const requestsTurn = (asks: readonly MeterRequest[]): MeterTurn | null => {
  if (!asks.length) return null
  const lanes: MeterLane[] = []
  const spans: MeterSpan[] = []
  // Newest first in the log; the timeline reads oldest first.
  for (const q of [...asks].reverse()) {
    const lane = q.agent === 'main' || !q.agent ? 'main' : `agent:${q.agent}`
    if (!lanes.some(l => l.id === lane)) lanes.push({ id: lane, label: q.agent || 'main' })
    const start = Number.isFinite(q.at) ? q.at : 0
    const end = start + (Number.isFinite(q.ms) ? Math.max(0, q.ms) : 0)
    spans.push({ id: `request:${lanes.length}:${spans.length}`, lane, kind: 'model', name: 'model', detail: '', start, end })
  }
  return { start: Math.min(...spans.map(s => s.start)), end: Math.max(...spans.map(s => s.end ?? s.start)), lanes, spans }
}

// Rows are runs of styled text. The terminal draws them on a grid of cells, so frames pad and cut them exactly.
// Other surfaces draw text in a proportional font, where spaces line nothing up: there a row is a flex line.
// `fill` stretches, `w` is a column that many characters wide (`right` aligns it), `keep` never gives way when
// the line runs short, a Bar draws `parts` as real bars in place of its `cells`, a Spark draws a bar per value,
// and a Group takes an equal share of the line.
export type Seg = { t: string; c?: string; d?: boolean; b?: boolean; fill?: boolean; w?: number; right?: boolean; keep?: boolean }
type Bar = { cells: Seg[]; parts: { n: number; c?: string }[] }
type Spark = { spark: readonly number[]; max: number; c: string }
type Group = { group: Row }
type Row = (Seg | Bar | Spark | Group)[]

// One calm palette for the whole pane, in raw hex so it reads the same on every theme. Borders and baseline
// dots stay dark so the eye lands on the data; the accents are muted rather than the terminal's saturated ANSI.
export const PALETTE = {
  border: '#3f3f46',
  title: '#f4f4f5',
  text: '#f4f4f5',
  secondary: '#71717a',
  baseline: '#3f3f46',
  silver: '#a1a1aa',
  green: '#4ade80',
  lavender: '#a78bfa',
  blue: '#60a5fa',
  amber: '#fbbf24',
  cyan: '#2dd4bf',
  idle: '#52525b',
  red: '#f87171',
  track: '#27272a',
} as const

// What each context category is filled with, by its name as the engine reports it: system in blue, MCP in
// amber, memory and skills in cyan, agents and messages in lavender, anything else a soft silver.
export const categoryColor = (name: string) => {
  const n = name.toLowerCase()
  if (n.includes('system')) return PALETTE.blue
  if (n.includes('mcp')) return PALETTE.amber
  if (n.includes('memory') || n.includes('skill')) return PALETTE.cyan
  if (n.includes('agent') || n.includes('message')) return PALETTE.lavender
  return PALETTE.silver
}

// The empty part of a bar where the surface draws real bars.
const TRACK = PALETTE.track
// The name column of a lane, a tool or a model share row, shared by the Timeline and Where time went.
const LABEL_W = 10
// Each lane cell as the timeline draws it: a running tool, a failed one, a model request, an idle gap.
const CELL: Record<'tool' | 'failed' | 'model' | 'idle', Seg> = {
  tool: { t: '█', c: PALETTE.green },
  failed: { t: '█', c: PALETTE.red },
  model: { t: '▒', c: PALETTE.lavender },
  idle: { t: '·', c: PALETTE.idle },
}

const segs = (row: Row): Seg[] => row.flatMap(s => ('t' in s ? [s] : 'cells' in s ? s.cells : 'group' in s ? segs(s.group) : []))

const width = (row: Row) => segs(row).reduce((n, s) => n + s.t.length, 0)

export const fit = (row: Row, w: number): Seg[] => {
  const out: Seg[] = []
  let n = 0
  for (const s of segs(row)) {
    const room = w - n
    if (room <= 0) break
    if (s.t.length <= room) {
      out.push(s)
      n += s.t.length
    } else {
      out.push({ ...s, t: `${s.t.slice(0, room - 1)}…` })
      n = w
    }
  }
  if (n < w) out.push({ t: ' '.repeat(w - n) })
  return out
}

// The left half gives way first, so a long name or target never pushes a duration off the box.
// `cut` is off where the surface draws a proportional font and cuts the text itself.
const spread = (left: Row, right: Row, w: number, cut = true): Row => {
  const room = Math.max(0, w - width(right) - 1)
  const kept = cut && width(left) > room ? fit(left, room) : left
  return [...kept, { t: ' '.repeat(Math.max(1, w - width(kept) - width(right))), fill: true }, ...right]
}

// A calm green as the window fills, amber past 60%, coral past 80%.
export const zone = (pct: number) => (pct >= 80 ? PALETTE.red : pct >= 60 ? PALETTE.amber : PALETTE.green)

// The meter's fill split at the zone edges, so a real bar warms as it fills, as the terminal's cells do.
export const zoneParts = (pct: number) => {
  const p = Math.min(100, Math.max(0, pct))
  return [{ n: Math.min(p, 60), c: PALETTE.green }, { n: Math.min(Math.max(p - 60, 0), 20), c: PALETTE.amber }, { n: Math.max(p - 80, 0), c: PALETTE.red }, { n: 100 - p }]
}

// A meter with eighth-cell precision; filled cells take the colour of the zone they sit in, so the bar warms as it fills.
export const meter = (pct: number, w: number): Seg[] => {
  const eighths = Math.round((Math.min(100, Math.max(0, pct)) / 100) * w * 8)
  const out: Seg[] = []
  for (let i = 0; i < w; i++) {
    const left = eighths - i * 8
    const ch = left >= 8 ? '█' : left > 0 ? (EIGHTHS[left] ?? ' ') : '·'
    const seg: Seg = left > 0 ? { t: ch, c: zone(((i + 1) / w) * 100) } : { t: ch, c: PALETTE.baseline }
    const prev = out.at(-1)
    if (prev && prev.c === seg.c && prev.d === seg.d) prev.t += ch
    else out.push(seg)
  }
  return out
}

export type Reset = MeterReset

// Reads the model's context_reset call: the reset to run after the turn, or why it is refused.
export const checkReset = (input: Record<string, unknown>, action: ContextAction): Reset | string => {
  const next = typeof input.next === 'string' ? input.next.trim() : ''
  const handoff = typeof input.handoff === 'string' ? input.handoff.trim() : ''
  if (input.mode === 'compact') return next ? { mode: 'compact', next, ...(input.wait === true ? { wait: true as const } : {}) } : { mode: 'compact' }
  if (input.mode !== 'clear' || action !== 'compact-or-clear') return `mode must be ${action === 'compact-or-clear' ? '"compact" or "clear"' : '"compact"'}.`
  if (handoff.length < HANDOFF_MIN)
    return `A clear needs a \`handoff\` of at least ${HANDOFF_MIN} characters: the new session sees nothing else. Give the goal, what is done, the decisions taken, the files that matter and the next step.`
  return { mode: 'clear', handoff }
}

const resetSpec = (action: ContextAction) => {
  const canClear = action === 'compact-or-clear'
  return {
    name: RESET,
    description: [
      'Compacts this conversation after your turn ends, then sends `next` back to you as a new prompt, so the work goes on without the user.',
      'Set `wait` to true when the next step is the user\'s, such as a decision or an answer: the compaction then runs and waits for the user, and `next`, if given, is what to remember; it reaches you with the user\'s next message.',
      'Call it yourself, without asking, once session-meter has said the context is full and you reach a natural break: a step is done and nothing is half-edited. Never call it in the middle of a step.',
      ...(canClear
        ? ['Use mode "clear" instead when the next work does not build on this conversation. The conversation is cleared and the new session sees only your `handoff`, so it must carry the goal, what is done, the decisions taken, the files that matter and the next step.']
        : []),
      'Write your whole reply as a `text` block before the call, including any question or choice you put to the user: a `thinking` block is hidden or summarized, so it cannot carry a reply. After the call, end your turn with one short line, or, if it answered "Not run yet", with your whole reply.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: canClear ? ['compact', 'clear'] : ['compact'] },
        next: { type: 'string', description: 'For compact: the step the work continues with. With `wait`: what to remember until the user\'s next message.' },
        wait: { type: 'boolean', description: 'For compact: true when the next step is the user\'s. No prompt is sent; the compaction waits for them.' },
        ...(canClear ? { handoff: { type: 'string', description: 'For clear: everything the new session needs, in full.' } } : {}),
      },
      required: ['mode'],
    },
    isDeferred: false as const,
  }
}

// The handoff goes to disk before the clear, so a failed submit cannot lose it.
const saveHandoff = async ($: EngineInterface, handoff: string) => {
  const at = new Date(await $.clock.now())
  const cwd = await $.session.cwd()
  const sessionId = await $.session.id()
  const home = (await $.env.get('HOME')) ?? '.'
  const project = (cwd.split('/').filter(Boolean).pop() ?? 'root').replace(/[^\w.-]+/g, '-')
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`
  const path = `${home}/.claude/handoffs/${stamp}-clear-${project}-${sessionId.slice(0, 8)}.md`
  await $.fs.write(path, `# Handoff before /clear\n\n- Cwd: ${cwd}\n- Session: ${sessionId}\n\n${handoff}\n`)
  return path.replace(home, '~')
}

const refresh = async ($: EngineInterface) => {
  const { context, rateLimits } = await $.session.usage({ breakdown: 'summary' })
  const b = context.breakdown
  // The breakdown measures against the compaction window (CLAUDE_CODE_AUTO_COMPACT_WINDOW when set); `context.percent` uses the model's full window.
  await update($, reading, () => ({ context: b?.percentage ?? context.percent ?? null, limits: [...rateLimits] }))
  if (!b) return
  await update($, breakdown, () => ({
    percent: b.percentage,
    tokens: b.totalTokens,
    window: b.rawMaxTokens,
    threshold: b.isAutoCompactEnabled ? b.autoCompactThreshold : undefined,
    categories: b.categories.filter(c => !c.isDeferred).map(c => ({ name: c.name, tokens: c.tokens, color: c.color, kind: c.kind })),
    heaviest: heaviest(b),
  }))
}

const sample = async ($: EngineInterface, limits: MeterReading['limits']) => {
  const at = await $.clock.now()
  await update($, samples, list => [...list, ...limits.map(l => ({ kind: l.kind, at, pct: l.percentUsed, resetsAt: l.resetsAt }))].slice(-200))
}

const agentLabel = async ($: EngineInterface, id: string | undefined) => {
  if (!id) return 'main'
  // The engine's own forks (compaction, memory) carry ids no list names, so they are never cached.
  const type = agentTypes.get(id) ?? (await $.agent.list()).find(a => a.id === id)?.type
  if (type) agentTypes.set(id, type)
  return type ?? 'fork'
}

export const register: Register = (on, options) => {
  const { action, contextAt, commitNudge } = readOptions(options)
  const thresholds = levels(contextAt)
  // A plain -p run ends with the turn, so the tool would only stop the work. The desktop app is headless too,
  // but it stays open and attaches as a surface, which a -p run never does.
  let live: ContextAction = 'suggest'
  // Only the REPL can compact from a hook; a headless host compacts through a queued /compact.
  let isRepl = false
  // Whether this main turn has shown the person any text. A model can put its whole reply in thinking, which
  // is hidden or summarized, and then reset; an instruction alone did not stop that (0.4.19). Checked only on a compact
  // that waits (no `next`, or `wait`), which hands the turn to the person; a reset with a next step goes on alone.
  // ponytail: any text counts, a one-line progress note too; compare against the reply if that slips through.
  // A reload of this module mid-turn resets it, which can only refuse wrongly: the refused reset still runs at the end.
  let isTextShown = false

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'ctx', description: 'Show what fills the context window and how fast limits run down' })
    isRepl = e.isInteractive
    // An options change reloads this module and runs session.start again, but an app attached before raises no
    // session.attach, so the reload reads the roster itself. At the app's first start the roster is still empty.
    const isAttached = !isRepl && (await $.session.surfaces()).some(s => s !== 'terminal')
    if ((isRepl || isAttached) && live !== action) {
      live = action
      await $.tool.register(resetSpec(live))
    }
    await refresh($)
    await sample($, (await read($, reading)).limits)
    // Only the terminal REPL: the desktop app runs without one and shows context in its own sidebar.
    // `Meter`, not `Session`: the side panel mod names its pane that too, and the two show as one tab row.
    if (options.autoOpen !== false && e.surface === 'terminal') void $.ui.open({ id: PANE, title: 'Meter', columns: COLUMNS })
    return next(e)
  })

  on('session.attach', async ($, e, next) => {
    if (e.surface !== 'terminal' && live !== action) {
      live = action
      await $.tool.register(resetSpec(live))
    }
    return next(e)
  })

  on('command.run', { command: 'ctx' }, async $ => {
    await refresh($)
    const opened = await $.ui.open({ id: PANE, title: 'Meter', columns: COLUMNS })
    return { text: opened.isPlaced ? 'Session pane opened.' : `Session pane is waiting: ${opened.reason}` }
  })

  on('session.measure', async ($, e, next) => {
    await update($, reading, r => ({ context: r.context, limits: [...e.rateLimits] }))
    if (e.changed.includes('rateLimits')) await sample($, e.rateLimits)
    if (e.changed.includes('context')) {
      if (e.context.tokens !== undefined) await update($, history, list => [...list, e.context.tokens ?? 0].slice(-120))
      await refresh($)
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // Nothing measures between a compaction and the prompt after it, so the stored reading can still be the full
    // window from before it. Measured first: a measure that throws skips the whole hook before a prompt takes the step.
    await refresh($)
    // Queued prompts are dequeued one at a time, each once the session is idle, so these awaits keep their order.
    // A meta prompt takes no context and a slash command may not reach the model, so both leave it to the
    // separate prompt.
    let prompt = e
    let isDropped = false
    if (await read($, resume))
      await update($, resume, r => {
        isDropped = false
        prompt = e
        if (!r) return r
        if (e.origin?.kind === 'plugin' && e.text === r.alone) {
          isDropped = r.taken === true
          return null
        }
        if (!r.ready || r.taken || e.isMeta || e.command) return r
        prompt = { ...e, context: [...(e.context ?? []), r.carried] }
        // With no separate prompt of its own to drop later, the carried text is done.
        return r.alone === undefined ? null : { ...r, taken: true as const }
      })
    if (isDropped) return { drop: 'session-meter: an earlier message already carried the next step; skipped this copy' }
    const r = await read($, reading)
    const crossed = cross(r, await read($, fired), thresholds)
    await update($, fired, () => crossed.fired)
    if (crossed.fresh.length === 0) return next(prompt)
    const now = await $.clock.now()
    await update($, notes, list => [...list, { at: now, text: noteLabel(crossed.fresh) }].slice(-5))
    return next({ ...prompt, context: [...(prompt.context ?? []), note(r, crossed.fresh, now, live)] })
  })

  on('tool.call', { tool: RESET_TOOL }, async ($, e) => {
    // After a /clear no session.start runs, so the stored reading is stale until measured again.
    await refresh($)
    const pct = (await read($, reading)).context ?? 0
    const reset = checkReset(e as unknown as Record<string, unknown>, action)
    if (e.agentId !== undefined) return { isError: true as const, result: 'Only the main conversation can reset its context.' }
    if (pct < contextAt) return { isError: true as const, result: `The context is only ${Math.round(pct)}% full; wait for session-meter's note.` }
    if (typeof reset === 'string') return { isError: true as const, result: reset }
    if (reset.mode === 'compact' && (reset.wait || !reset.next) && !isTextShown) {
      // Told to write text and call again, a model kept writing the reply as thinking before each call (0.4.23): it
      // wrote text only in a message with no tool call. So the reset is kept and runs if the turn's last message shows text.
      await update($, pending, () => ({ ...reset, needsText: true as const }))
      return {
        isError: true as const,
        result: 'Not run yet: this turn has no `text` block. Your reply is in a `thinking` block, which is hidden or summarized, so it cannot carry a reply. Now end your turn with your whole reply as a `text` block (the answer, any table, any question) and no tool call. The compaction then runs after your turn. Do not call context_reset again, and do not tell the user the compaction failed.',
      }
    }
    await update($, pending, () => reset)
    return { result: `The ${reset.mode} runs when this turn ends. If your visible reply left out anything you meant to tell the user, write it now. Then end your turn with one short line.` }
  })

  // Only where the tool exists, and only from the main thread, which owns the reset.
  // shortcut: reads git's own summary, so `git commit -q` gets no reminder; check HEAD before and after if that matters.
  if (commitNudge)
    on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
      const r = await next(e)
      if (live === 'suggest' || r.deny !== undefined || r.isError || e.agentId !== undefined) return r
      if (!COMMIT.test(e.command) || !COMMITTED.test(r.result.stdout)) return r
      await refresh($)
      const pct = (await read($, reading)).context ?? 0
      if (pct < contextAt) return r
      const now = await $.clock.now()
      await update($, notes, list => [...list, { at: now, text: `commit at ${Math.round(pct)}%: asked to compact` }].slice(-5))
      return { ...r, context: [...(r.context ?? []), nudge(pct)] }
    })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    // Nothing of the main loop's own runs past its end: a step whose close never landed ends here.
    const endedAt = await $.clock.now()
    await update($, turn, t => (t ? { ...t, end: endedAt, spans: t.spans.map(s => (s.lane === 'main' && s.end === undefined ? { ...s, end: endedAt } : s)) } : t))
    const job = await read($, pending)
    if (!job) return result
    await update($, pending, () => null)
    // An interrupted turn hands control back to the user: no reset behind their back.
    if (e.reason !== 'answer') return result
    // The turn's answer, not isTextShown: a reload between the refusal and here would reset the flag.
    if (job.mode === 'compact' && job.needsText && !e.answer.trim()) {
      $.ui.toast('session-meter: compaction skipped: the turn ended without text')
      return result
    }
    let saved: string | undefined
    // What the model reads once the reset ends. Kept armed: the prompt.submit hook drops it if a prompt dequeued
    // before it has carried the text.
    let alone: string | undefined
    try {
      if (job.mode === 'compact') {
        const isWaiting = job.wait || !job.next
        $.ui.toast(isWaiting ? 'session-meter: compacting' : 'session-meter: compacting, then continuing')
        const instructions = !job.next ? undefined : job.wait ? `Keep in mind for the user's next message: ${job.next}` : `The work continues with: ${job.next}`
        // A compact that waits sends no prompt of its own: its notes go only with the user's next message.
        if (job.next && job.wait) {
          const carried = `session-meter compacted the conversation just before this message. You asked to remember: ${job.next}`
          await update($, resume, () => ({ carried }))
        } else if (job.next) {
          const armed = {
            alone: `session-meter compacted the conversation. Continue: ${job.next}`,
            carried: `session-meter compacted the conversation just before this message. Its next step was: ${job.next}\nHandle this message first, then go on with that step if it still applies.`,
          }
          alone = armed.alone
          await update($, resume, () => armed)
        }
        // A queued /compact reports no veto, so only the REPL's direct call can come back skipped.
        // It runs bare: its arguments would stay in the conversation, shown and sent beside the Continue that
        // already carries the step, and the summarizer sees the step in the context_reset call anyway.
        let skip: string | undefined
        if (isRepl) skip = (await $.session.compact(instructions === undefined ? undefined : { instructions })).skip
        else await $.command.run({ command: 'compact' })
        if (skip !== undefined) {
          await update($, resume, () => null)
          $.ui.toast(`session-meter: compaction skipped: ${skip}`)
          return result
        }
        if (isWaiting) $.ui.toast('session-meter: compacted; waiting for you')
      } else {
        saved = await saveHandoff($, job.handoff)
        $.ui.toast(`session-meter: clearing; handoff saved to ${saved}`)
        const text = `session-meter cleared the previous conversation. Its handoff, also saved to ${saved}:\n\n${job.handoff}`
        alone = text
        await $.command.run({ command: 'clear' })
        // The host empties every plugin's $.state once a session ends, a /clear's included, so the step is held only
        // once the clear has run: in the conversation it started, which no other session reads.
        await update($, resume, () => ({ alone: text, carried: text }))
      }
      // The REPL's direct call and a queued /compact or /clear behind command.run both resolve once the reset has run.
      // No hook of ours can tell: the host does not run them for an event raised beneath our own pending call.
      await update($, resume, r => r && { ...r, ready: true as const })
      if (alone) await $.prompt.submit({ text: alone })
    } catch (err) {
      await update($, resume, () => null)
      $.ui.toast(`session-meter: ${job.mode} failed: ${String(err)}${saved ? `; handoff saved to ${saved}` : ''}`)
    }
    return result
  })

  on('turn.start', async ($, e, next) => {
    const at = await $.clock.now()
    await update($, turn, () => ({ start: at, lanes: [{ id: 'main', label: 'main' }], spans: [] }))
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    // The timeline is a convenience: a failed write must never block the tool.
    let span: string | undefined
    try {
      span = await openSpan($, e.agentId, 'tool', toolName(e.tool), target(e as unknown as Record<string, unknown>))
    } catch {
      span = undefined
    }
    let ok = false
    try {
      const result = await next(e)
      ok = result.deny === undefined && !result.isError
      return result
    } finally {
      if (span) await closeSpan($, span, ok).catch(() => undefined)
    }
  })

  on('turn.step', async function* ($, e, next) {
    const at = await $.clock.now()
    const isMain = e.agentId === undefined
    if (isMain && e.index === 0) isTextShown = false
    let span: string | undefined
    try {
      span = await openSpan($, e.agentId, 'model', 'model', '')
    } catch {
      span = undefined
    }
    const stream = next(e)
    // Read per chunk, not from the result: the engine can start a tool call before the step's result returns.
    for await (const chunk of stream) {
      if (isMain && chunk.kind === 'text' && chunk.text.trim()) isTextShown = true
      yield chunk
    }
    const result = await stream.result
    if (span) await closeSpan($, span).catch(() => undefined)
    const usage = result.usage
    if (usage) {
      try {
        const ms = (await $.clock.now()) - at
        const agent = await agentLabel($, e.agentId)
        const input = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
        const row = { at, agent, input, cached: usage.cache_read_input_tokens, output: usage.output_tokens, ms, model: usage.model }
        await update($, requests, list => [row, ...list].slice(0, KEEP))
      } catch {
        // The log is a convenience: a failed write must never break the model's response.
      }
    }
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const raw = await read($, breakdown)
    const r = await read($, reading)
    const turns = await read($, history)
    const list = await read($, samples)
    const sent = await read($, notes)
    const asks = await read($, requests)
    const t = (await read($, turn)) ?? null
    const now = await $.clock.now()
    // Two cells short of the body: some surfaces count the rightmost cell in `bodyColumns` but never draw it,
    // so a frame sized to the count loses its │ and its ╮ at the edge.
    const w = Math.max(24, e.props.bodyColumns - 3)
    const inner = w - 6
    // A module reloaded mid-turn keeps the turn it had; one reloaded between turns rebuilds it from the requests
    // it logged, so the timeline and its shares show real durations rather than 0.0s.
    const shownTurn = (await read($, turn)) ?? requestsTurn(asks)
    const isGrid = e.surface === 'terminal'
    // A session before its first measurement still draws every box, with zeros and dim placeholders.
    const b: MeterBreakdown = raw ?? { percent: 0, tokens: 0, window: 0, categories: [], heaviest: [] }

    // Every string that reaches a grid row is cut here, so a long model or lane name can never wrap the │.
    const clip = (s: string, max: number) => (max <= 0 ? '' : s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`)
    const pctText = (p: number) => `${Number.isFinite(p) ? Math.round(Math.min(100, Math.max(0, p))) : 0}%`
    const BLANK: Row = [{ t: '' }]

    const draw = (row: Row, width: number) =>
      fit(row, width).map((s, j) => <Text key={String(j)} color={s.c} dimColor={s.d} bold={s.b}>{s.t}</Text>)
    // A row as a flex line, for surfaces that draw text in a proportional font.
    const items = (row: Row) =>
      row.map((s, j) => {
        if ('group' in s) return <Box flexGrow={1} width={0} alignItems="center">{items(s.group)}</Box>
        if ('cells' in s) {
          // The engine takes a flexGrow up to 10000, so parts are weighed per thousand.
          const total = Math.max(1, s.parts.reduce((n, p) => n + p.n, 0))
          return <Box flexGrow={1} height={0.5}>{s.parts.map(p => <Box flexGrow={(Math.max(0, p.n) / total) * 1000} backgroundColor={p.c ?? TRACK} />)}</Box>
        }
        if ('spark' in s)
          return (
            <Box flexGrow={1} height={2} alignItems="flex-end">
              {s.spark.map(v => <Box flexGrow={1} height={`${Math.max(1, Math.round((Math.min(v, Math.max(1, s.max)) / Math.max(1, s.max)) * 100))}%`} backgroundColor={s.c} />)}
            </Box>
          )
        // As on the grid, a spacer keeps at least a cell, so a cut name never runs into the number after it.
        if (s.fill) return <Box flexGrow={1} minWidth={1} />
        const text = <Text key={String(j)} color={s.c} dimColor={s.d} bold={s.b} wrap="truncate-end">{!s.w ? s.t : s.right ? s.t.trim() : s.t.trimEnd()}</Text>
        return s.w || s.keep ? <Box width={s.w} flexShrink={0} justifyContent={s.right ? 'flex-end' : 'flex-start'}>{text}</Box> : text
      })
    const line = (row: Row) => (row.length ? <Box alignItems="center">{items(row)}</Box> : <Box height={0.5} />)
    const frame = (title: string, tone: string, rows: Row[], right = '', gap = 0) => {
      // On the grid the border row is cut to the room the rule leaves, never left to wrap; elsewhere the
      // title arrives whole and the surface's own truncation does the cutting.
      const label = isGrid ? clip(right, Math.max(0, w - 6 - title.length - 4)) : right
      if (!isGrid)
        return (
          <Box flexDirection="column" marginTop={gap} borderStyle="round" borderColor={PALETTE.border}>
            <Box marginBottom={1}>
              <Box flexShrink={0}>
                <Text color={PALETTE.title} bold>{title}</Text>
              </Box>
              <Box flexGrow={1} minWidth={1} />
              {right ? <Text color={PALETTE.secondary} wrap="truncate-end">{label}</Text> : null}
            </Box>
            {rows.map(line)}
          </Box>
        )
      const rule = Math.max(0, w - 6 - title.length - (label ? label.length + 2 : 0))
      // The frame is one dark grey and the title one bright white, whatever tone the box's own verdict takes:
      // the accent lives in the data, not in the box around it.
      return (
        <Box key={title} flexDirection="column" marginTop={gap}>
          <Text>
            <Text color={PALETTE.border}>╭─ </Text>
            <Text color={PALETTE.title} bold>{title}</Text>
            <Text color={PALETTE.border}> {'─'.repeat(rule)}</Text>
            {label ? <Text color={PALETTE.silver}> {label} </Text> : null}
            <Text color={PALETTE.border}>─╮</Text>
          </Text>
          {rows.map((row, i) => (
            <Text key={String(i)}>
              <Text color={PALETTE.border}>│  </Text>
              {draw(row, inner)}
              <Text color={PALETTE.border}>  │</Text>
            </Text>
          ))}
          <Text color={PALETTE.border}>╰{'─'.repeat(w - 2)}╯</Text>
        </Box>
      )
    }

    // --- Limits: only the windows the machine reports; nothing at all on API billing -----------------
    const limitRows: Row[] = []
    const tones: string[] = []
    const glance: Row = [{ t: 'ctx ', d: true }, { t: pctText(b.percent), c: zone(b.percent), b: true, keep: true }]
    for (const win of WINDOWS) {
      const limit = r.limits.find(l => l.kind === win.kind)
      if (!limit) continue
      const p = pace(list, win.kind, now)
      const tone = limit.percentUsed >= 80 || (p.kind === 'full' && p.inMs < 3_600_000) ? PALETTE.red : p.kind === 'full' ? PALETTE.amber : PALETTE.green
      tones.push(tone)
      const pct = pctText(limit.percentUsed).padStart(4)
      const reset = `↻${duration(resetsIn(limit.resetsAt, now))}`.padEnd(7)
      if (limitRows.length) limitRows.push(BLANK)
      limitRows.push([
        { t: `${win.label} `, b: true, w: 3 },
        { cells: [{ t: '▕', d: true }, ...meter(limit.percentUsed, Math.max(1, inner - 18)), { t: '▏', d: true }], parts: zoneParts(limit.percentUsed) },
        { t: ` ${pct} `, c: tone, b: true, w: 6, right: true },
        { t: reset, d: true, w: 8, right: true },
      ])
      // The pace line starts under the meter: three cells on the grid, the label's column elsewhere.
      const under: Seg = isGrid ? { t: '   ' } : { t: '', w: 3 }
      limitRows.push(
        p.kind === 'measuring'
          ? [under, { t: 'measuring pace…', d: true }]
          : p.kind === 'full'
            ? [under, { t: clip(`full in ~${duration(p.inMs)} at this pace`, inner - 3), c: tone }]
            : [under, { t: 'lasts until the reset at this pace', d: true }],
      )
      glance.push({ t: `   ${win.label} `, d: true }, { t: pctText(limit.percentUsed), c: tone, b: true, keep: true })
    }
    // toTimeString starts with the local HH:MM:SS.
    const hhmm = (ms: number) => new Date(ms).toTimeString().slice(0, 5)
    if (limitRows.length && sent.length) limitRows.push(BLANK, ...sent.map(n => [{ t: `${hhmm(n.at)} `, d: true, keep: true }, { t: clip(`note sent: ${n.text}`, inner - 6) }]))
    const limitTone = tones.includes(PALETTE.red) ? PALETTE.red : tones.includes(PALETTE.amber) ? PALETTE.amber : PALETTE.green

    // --- A row budget counted from what each box really draws, so the tree always fits the pane -------------
    // The backstop: 2 preamble rows, 2 borders per box, then the fewest body rows each box can keep a body with
    // (Context header, bar, chart, one consumer; a lane and its legend; model/tools/idle; three slowest slots;
    // the Requests header and one row). Every extra below is spent in order until the room runs out.
    // The five boxes are the ones the brief locks. Limits is the only optional one, so when the pane is too
    // short for all six it is the one that goes, rather than pushing Slowest and Requests below the fold.
    const bodyRows = Math.max(16, e.props.scroll.bodyRows)
    // A rail shortens the fixed name column; the numbers beside it keep their width, which is what is read.
    // Nine cells keep `general-p… 2` / `general-p…` recognisably whole, one short of the wide layout's ten.
    const labelW = inner >= 44 ? LABEL_W : 9
    const minBodies = (hasLimits: boolean) => 14 + (hasLimits ? limitRows.length : 0)
    if (2 + 5 * 2 + minBodies(true) > bodyRows) limitRows.length = 0
    // Only a pane shorter than the five boxes' own minimum can still overflow; nothing more can give way then.
    const frames = 5 + (limitRows.length ? 1 : 0)
    const gap = bodyRows >= 56 ? 1 : 0
    let spare = bodyRows - 2 - frames * (2 + gap) - minBodies(limitRows.length > 0)
    const take = (n: number) => {
      const got = Math.max(0, Math.min(n, spare))
      spare -= got
      return got
    }
    // The order the room is spent in follows the brief: the three context consumers first, then the Requests
    // table (a request row is the one live view a person reads), then the legend, the axis and second chart
    // row, more lanes, and blank spacers last.
    const consumerSlots = 1 + take(2)
    const askSlots = Math.min(1 + KEEP, 1 + take(5))
    // One key per row on a rail costs a row per category; the legend takes the rows it needs before blanks,
    // and rows past the room fold into one "+N more" line. It is measured from the categories already read.
    const legendRows = 1 + take(Math.max(0, (b.categories.filter(c => c.kind === 'used' && c.tokens > 0).length + (b.threshold === undefined ? 0 : 1)) - 1))
    const axisSlot = take(1)
    const chartSlots = 1 + take(1)
    const laneSlots = 1 + take(2)
    const blankRows = take(3)
    // Fixed by the brief, never spent.
    const shareSlots = 3
    const slowSlots = 3

    // --- Context ------------------------------------------------------------------------------------
    const barWidth = Math.max(1, inner)
    const bar: Seg[] = []
    let room = barWidth
    for (const c of b.categories.filter(x => x.kind === 'used' && x.tokens > 0)) {
      const n = Math.min(room, cells(c.tokens, b.window, barWidth))
      if (n > 0) {
        bar.push({ t: '█'.repeat(n), c: categoryColor(c.name) })
        room -= n
      }
    }
    const filled = barWidth - room
    const mark = b.threshold === undefined || b.window <= 0 ? -1 : Math.min(barWidth - 1, cells(b.threshold, b.window, barWidth))
    for (let i = filled; i < barWidth; i++) bar.push(i === mark ? { t: '┊', c: PALETTE.amber } : { t: '·', c: mark >= 0 && i > mark ? PALETTE.red : PALETTE.baseline })
    const usedTokens = b.categories.filter(x => x.kind === 'used').reduce((n, c) => n + Math.max(0, c.tokens), 0)
    const free = Math.max(0, (b.threshold ?? b.window) - usedTokens)
    const parts = [
      ...b.categories.filter(x => x.kind === 'used' && x.tokens > 0).map(c => ({ n: c.tokens, c: categoryColor(c.name) })),
      { n: free, c: PALETTE.track },
      { n: Math.max(0, b.window - usedTokens - free), c: PALETTE.track },
    ]
    // The legend is one key per row: at a rail's width a two-column grid cut every category to `System p…`,
    // and the token count beside it is what the person is reading. Two columns return only on a wide pane.
    const colW = Math.max(10, Math.floor((inner - 3) / 2))
    const perRow = inner >= 56 && inner >= 2 * colW + 3 ? 2 : 1
    const keyPairs = [
      ...b.categories.filter(c => c.kind === 'used' && c.tokens > 0).map(c => ({ mark: '■', c: categoryColor(c.name), name: c.name, n: tokens(c.tokens) })),
      ...(b.threshold === undefined ? [] : [{ mark: isGrid ? '┊' : '■', c: isGrid ? PALETTE.amber : PALETTE.secondary, name: 'compacts at', n: tokens(b.threshold) }]),
    ]
    const cap = Math.max(1, legendRows) * perRow
    const overflow = Math.max(0, keyPairs.length - cap)
    // `nameKeep` is set on the grid alone: there the marker and the count stay whole and the name is cut,
    // while off the grid the name is whole and the surface cuts it at the pane's edge.
    const pairW = perRow === 2 ? colW : inner
    const keyRow = (k: (typeof keyPairs)[number], nameKeep = false): Row =>
      spread([{ t: `${k.mark} `, c: k.c, keep: true }, { t: k.name, keep: nameKeep }], [{ t: k.n, d: true, keep: true }], pairW, isGrid)
    // A legend line holds one or two key columns; a free column stays a dim placeholder, so the box's
    // height never depends on how many categories the session happens to have.
    const legend: Row[] = []
    for (let i = 0; i < Math.max(1, legendRows); i++) {
      const a = keyPairs[i * perRow]
      const z = keyPairs[i * perRow + 1]
      if (!a) {
        legend.push([{ t: '-', d: true }])
        continue
      }
      const free = i === Math.max(1, legendRows) - 1 && overflow > 0 ? `+${overflow} more` : '-'
      legend.push([{ group: keyRow(a, isGrid) }, ...(perRow === 2 ? [{ t: '   ' }, { group: z ? keyRow(z, isGrid) : [{ t: free, d: true }] } as Group] : [])])
    }
    const last = turns.at(-1)
    const prev = turns.at(-2)
    const delta = last !== undefined && prev !== undefined ? last - prev : 0
    const chartCols = Math.max(1, inner - 12)
    const chart = turns.length < 2 ? [] : braille(turns, b.window, chartCols, 2)
    const change: Seg = { t: `${delta >= 0 ? '+' : '-'}${tokens(Math.abs(delta))}`, b: true }
    // The sparkline slot keeps its first row whether or not there is a chart yet, so nothing moves at turn two.
    const chartRows: Row[] = !chart.length
      ? [[{ t: '·'.repeat(chartCols), c: PALETTE.baseline }], ...(chartSlots > 1 ? [[{ t: 'Size over turns shows after two turns.', d: true }] as Row] : [])]
      : isGrid
        ? [
            [{ t: chart[0] ?? '', c: PALETTE.lavender }, { t: '  ' }, change],
            ...(chartSlots > 1 ? [[{ t: chart[1] ?? '', c: PALETTE.lavender }, { t: '  last turn', c: PALETTE.secondary }] as Row] : []),
          ]
        : [[{ spark: turns.slice(-chartCols * 2), max: Math.max(1, b.window), c: PALETTE.lavender }, { t: '  ' }, change, { t: '  last turn', c: PALETTE.secondary }]]
    // Consumer slots: the missing ones stay as a dim -, so the box never shrinks.
    const consumerRows: Row[] = Array.from({ length: consumerSlots }, (_, i) => {
      const item = b.heaviest[i]
      return spread(
        [{ t: '▸ ', d: true, keep: true }, { t: item ? item.name : '-', d: item === undefined }],
        [{ t: item ? tokens(item.tokens) : '', d: true, keep: true }],
        inner,
        isGrid,
      )
    })
    const contextRows: Row[] = [
      spread([{ t: raw ? tokens(b.tokens) : '-', b: true, keep: true }, { t: raw ? ` of ${tokens(b.window)}` : '', d: true }], [{ t: pctText(b.percent), c: zone(b.percent), b: true, keep: true }], inner),
      ...(blankRows >= 1 ? [BLANK] : []),
      [{ cells: bar, parts }],
      ...legend,
      ...(blankRows >= 2 ? [BLANK] : []),
      ...chartRows,
      ...(blankRows >= 3 ? [BLANK] : []),
      ...consumerRows,
    ]

    // --- Timeline: the same lanes turn-timeline draws, here inside the meter ---------------------------
    const start = shownTurn?.start ?? now
    const isRunning = shownTurn === null || shownTurn.end === undefined || shownTurn.spans.some(s => s.end === undefined)
    const end = shownTurn === null ? now : isRunning ? now : Math.max(shownTurn.end ?? now, shownTurn.spans.length ? Math.max(...shownTurn.spans.map(s => s.end ?? 0)) : 0)
    const turnMs = Math.max(0, end - start)
    const cols = Math.max(1, inner - labelW)
    const lanes = shownTurn?.lanes ?? [{ id: 'main', label: 'main' }]
    const laneRows: Row[] = Array.from({ length: laneSlots }, (_, i) => {
      const lane = lanes[i]
      // An unfilled slot keeps the lane column and a dotted baseline, so the grid never shortens.
      if (!lane) return [{ t: column('-', labelW), d: true, w: labelW }, { t: '·'.repeat(cols), d: true }]
      const cellsArr = laneCells(shownTurn?.spans.filter(s => s.lane === lane.id) ?? [], start, end, cols, now).map(k => CELL[k])
      return [{ t: column(lane.label, labelW), b: lane.id === 'main', d: lane.id !== 'main', w: labelW }, { cells: cellsArr, parts: runs(cellsArr) }]
    })
    // The legend keeps all four keys, with at least one cell of air between a mark and the next key's name:
    // its spacing tightens toward that floor before any key is dropped, so a narrow pane still says what the
    // marks mean and never draws `tool▒model`.
    const keysText = ['tool', 'model', 'failed', 'idle']
    // Each key is `mark + one space + word`, with `gap` cells between keys. The gap shrinks to none before a
    // key is dropped, and only a pane too narrow for all four shortens `failed` to `fail`.
    const marks = isGrid ? ['█', '▒', '█', '·'] : ['■', '■', '■', '□']
    const markTones: (string | undefined)[] = [PALETTE.green, PALETTE.lavender, PALETTE.red, PALETTE.idle]
    const legendRow = (words: string[], gap: number): Row =>
      words.flatMap((w, i): Seg[] => [
        ...(i ? [{ t: ' '.repeat(gap), d: true }] : []),
        { t: marks[i]!, c: markTones[i] },
        { t: ` ${w}`, d: true },
      ])
    const legendFit = (words: string[], gap: number) =>
      words.reduce((s, w) => s + 2 + w.length, 0) + gap * Math.max(0, words.length - 1)
    // One cell of air is the floor, so a mark never runs into the word before it; below that, the words shorten.
    const FALLBACKS = [['tool', 'model', 'failed', 'idle'], ['tool', 'model', 'fail', 'idle'], ['tool', 'mdl', 'fail', 'idle']]
    let legendWords = keysText
    let legendGap = 3
    while (legendGap > 1 && legendFit(legendWords, legendGap) > inner) legendGap--
    // The words keep their full spelling wherever they fit: only a pane too narrow for `failed` shortens it,
    // so the first variant that fits is the one taken.
    legendWords = FALLBACKS.find(words => legendFit(words, legendGap) <= inner) ?? FALLBACKS[FALLBACKS.length - 1]!
    const legendKeys: Row = legendRow(legendWords, legendGap)
    const timelineRows: Row[] = [
      ...laneRows,
      ...(axisSlot > 0
        ? [
            isGrid
              ? [{ t: ' '.repeat(labelW) }, { t: axis(turnMs, cols), d: true }]
              : [{ t: '', w: labelW }, { t: '0', d: true }, { t: '', fill: true }, { t: clock(turnMs), d: true }],
          ]
        : []),
      legendKeys,
    ]
    const timelineTone = shownTurn?.spans.some(s => s.ok === false) ? PALETTE.red : PALETTE.lavender
    const laneLabel = `${lanes.length} ${lanes.length === 1 ? 'loop' : 'loops'}`

    // --- Where time went: exactly model, tools, idle, each against the whole turn ----------------------
    const main = shownTurn?.spans.filter(s => s.lane === 'main') ?? []
    const shares = breakdownOf(main, start, end, now)
    const span = end - start
    // A fresh session has no elapsed time at all; every share is zero rather than undefined.
    const whole = Math.max(0, span)
    const msOf = (name: string) => (Number.isFinite(shares.find(p => p.name === name)?.ms) ? (shares.find(p => p.name === name)?.ms ?? 0) : 0)
    // A turn rebuilt from requests logged only model time: tool and idle were never recorded, so they stay
    // unknown (a dim -) rather than claimed as zero.
    const isRebuilt = shownTurn !== null && t === null
    const modelMs = msOf('model')
    const idleMs = msOf('idle')
    // Tools are the sampled remainder, and an empty span leaves nothing to divide.
    const toolMs = span > 0 ? Math.max(0, span - modelMs - idleMs) : 0
    const shareBar = Math.max(1, inner - labelW - 13)
    const shareRow = (label: string, ms: number, tone: string | undefined, dim: boolean, unknown = false): Row => {
      if (unknown)
        return spread([{ t: column(label, labelW), d: true, w: labelW }, { t: '·'.repeat(shareBar), d: true }], [{ t: '-', d: true, keep: true }], inner, isGrid)
      const pct = whole > 0 && Number.isFinite(ms) ? Math.min(100, Math.max(0, (ms / whole) * 100)) : 0
      const n = Math.round((pct / 100) * shareBar)
      return spread(
        [
          { t: column(label, labelW), d: dim, w: labelW },
          { cells: [{ t: '█'.repeat(n), c: tone, d: dim }, { t: '·'.repeat(Math.max(0, shareBar - n)), d: true }], parts: [{ n, c: tone ?? PALETTE.idle }, { n: Math.max(0, shareBar - n), c: PALETTE.track }] },
        ],
        [{ t: clock(ms).padStart(6), d: true, w: 6, right: true }, { t: pctText(pct).padStart(5), b: true, w: 5, right: true }],
        inner,
        isGrid,
      )
    }
    const shareRows: Row[] = [
      shareRow('model', modelMs, PALETTE.lavender, false, isRebuilt && main.filter(s => s.kind === 'model').length === 0),
      shareRow('tools', toolMs, PALETTE.green, false, isRebuilt),
      shareRow('idle', idleMs, PALETTE.idle, true, isRebuilt),
    ]
    const shareTone = modelMs >= toolMs && modelMs >= idleMs ? PALETTE.lavender : PALETTE.green

    // --- Slowest: the three slowest finished steps, always three slots --------------------------------
    const finished = (shownTurn?.spans ?? []).filter(s => s.end !== undefined)
    const slowest = [...finished].sort((a, z) => (z.end ?? 0) - z.start - ((a.end ?? 0) - a.start)).slice(0, 3)
    // A model request has no target of its own, so it is named by its place in its loop: "request 3 of 5".
    const requestOf = (s: MeterSpan) => {
      const mine = (shownTurn?.spans ?? []).filter(x => x.lane === s.lane && x.kind === 'model')
      return `request ${mine.indexOf(s) + 1} of ${mine.length}`
    }
    const slowRows: Row[] = Array.from({ length: slowSlots }, (_, i) => {
      const s = slowest[i]
      if (!s)
        return spread([{ t: '-', d: true }], [{ t: '', d: true, keep: true }], inner, isGrid)
      const left: Row = [
        { t: s.kind === 'model' ? 'model' : s.name, c: s.kind === 'model' ? PALETTE.lavender : s.ok === false ? PALETTE.red : PALETTE.green, b: true, keep: true },
        { t: `  ${s.lane === 'main' ? '' : `${lanes.find(l => l.id === s.lane)?.label ?? ''}  `}${s.kind === 'model' ? requestOf(s) : s.detail}`, d: true },
      ]
      const took = clock((s.end ?? now) - s.start)
      return spread(left, [{ t: took, b: true, keep: true }], inner, isGrid)
    })

    // --- Requests: a fixed header plus the slots the budget allows ------------------------------------
    // Five columns on one line, each with a single cell of air before it: the loop name, then the four figures.
    // Widths come from what is actually shown, so `17m16s` and a 1.2M count are never clipped into `12…`; only
    // a very long agent name (or a huge count) gives way, and it alone.
    const shown = asks.slice(0, askSlots)
    const widest = (values: string[], floor: number) => Math.max(floor, 0, ...values.map(v => v.length))
    const cacheText = (q: MeterRequest) => (q.input ? Math.round((q.cached / q.input) * 100) : 0)
    // Each figure column holds its header word over its numbers, so none is cut: the header is what names it.
    const need = {
      input: widest(['in', ...shown.map(q => tokens(q.input))], 2),
      output: widest(['out', ...shown.map(q => tokens(q.output))], 3),
      cache: widest(['cache', ...shown.map(q => `${cacheText(q)}%`)], 5),
      time: widest(['time', ...shown.map(q => elapsed(q.ms))], 4),
    }
    // The header words set a floor; the air between them is four cells, one before each figure column.
    const figures = need.input + need.output + need.cache + need.time + 4
    const loopW = Math.max(3, Math.min(10, inner - figures))
    const cell = (text: string, n: number, s: Omit<Seg, 't'> = {}): Seg[] => [{ t: ' ', keep: true }, { ...s, t: clip(text, n).padStart(n), w: n, right: true }]
    // The loop column; off the grid it gives way, so the four numbers stay inside a narrow pane.
    const loop = (text: string): Seg[] => (isGrid ? [{ t: clip(text, loopW).padEnd(loopW), w: loopW }] : [{ t: text }])
    const askRows: Row[] = [
      [...loop('loop'), ...cell('in', need.input, { d: true }), ...cell('out', need.output, { d: true }), ...cell('cache', need.cache, { d: true }), ...cell('time', need.time, { d: true })],
      ...Array.from({ length: askSlots }, (_, i): Row => {
        const q = shown[i]
        // A missing request keeps a dim row, so the box's bottom border never moves up.
        if (!q) return [{ t: '-', d: true }]
        const hit = cacheText(q)
        const cacheTone = hit < 20 ? PALETTE.red : hit < 50 ? PALETTE.amber : PALETTE.green
        return [
          ...loop(q.agent),
          ...cell(tokens(q.input), need.input),
          ...cell(tokens(q.output), need.output),
          ...cell(`${hit}%`, need.cache, { c: cacheTone, d: cacheTone === undefined }),
          ...cell(elapsed(q.ms), need.time, { d: true }),
        ]
      }),
    ]
    const hit = asks[0] && asks[0].input ? asks[0].cached / asks[0].input : 1
    const modelTone = hit < 0.5 ? PALETTE.amber : PALETTE.green
    const modelLabel = asks[0] ? asks[0].model.replace(/^claude-/, '') : ''

    return (
      <Box flexDirection="column" paddingTop={1}>
        {isGrid ? <Text>{draw(glance, w - 3)}</Text> : line(glance)}
        {frame('Context', zone(b.percent), contextRows, '', gap)}
        {limitRows.length ? frame('Limits', limitTone, limitRows, '', gap) : null}
        {frame('Timeline', timelineTone, timelineRows, laneLabel, gap)}
        {frame('Where time went', shareTone, shareRows, '', gap)}
        {frame('Slowest', PALETTE.amber, slowRows, '', gap)}
        {frame('Requests', modelTone, askRows, modelLabel, gap)}
      </Box>
    )
  })
}
