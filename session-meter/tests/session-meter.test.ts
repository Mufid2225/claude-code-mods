import { expect, mock, test, type Engine } from 'claude-code/testing'
import type { On, RenderSurface } from 'claude-code'

import { braille, categoryColor, cells, checkReset, cross, duration, elapsed, fit, heaviest, levels, meter, note, nudge, PALETTE, pace, readOptions, target, tokens, toolName } from '../hooks/register'
import type { MeterResume } from '../types'

const at = (context: number | null, fiveHour?: number, sevenDay?: number) => ({
  context,
  limits: [
    ...(fiveHour === undefined ? [] : [{ kind: 'five_hour', percentUsed: fiveHour, resetsAt: '2026-10-02T10:00:00Z' }]),
    ...(sevenDay === undefined ? [] : [{ kind: 'seven_day', percentUsed: sevenDay, resetsAt: '2026-10-04T21:00:00Z' }]),
  ],
})

test('a level fires once, stays quiet, and re-arms only after a real drop', () => {
  const first = cross(at(30, 82, 40), [])
  expect(first.fresh.map(l => l.id)).toEqual(['five_hour:80'])
  expect(cross(at(30, 95, 40), first.fired).fresh).toEqual([])
  const afterReset = cross(at(30, 5, 40), first.fired)
  expect(afterReset.fired).toEqual([])
  expect(cross(at(30, 81, 40), afterReset.fired).fresh.map(l => l.id)).toEqual(['five_hour:80'])
  expect(cross(at(30, 75, 40), first.fired).fired).toEqual(['five_hour:80'])
  expect(cross(at(30, undefined, 40), first.fired).fired).toEqual(['five_hour:80'])
})

test('both 7-day levels crossing at once make one line; context gets the compact vs fresh-session rule', () => {
  const now = Date.parse('2026-10-02T08:30:00Z')
  const crossed = cross(at(64, 10, 92), [])
  expect(crossed.fresh.map(l => l.id)).toEqual(['seven_day:80', 'seven_day:90', 'context:60'])
  const text = note(at(64, 10, 92), crossed.fresh, now)
  expect(text.split('\n').length).toBe(3)
  expect(text).toContain('7-day usage window is at 92% (resets in 2d12h)')
  expect(text).toContain('context window is 64% full')
  expect(text).toContain('/compact')
  expect(duration(90 * 60_000)).toBe('1h30m')
  expect(duration(-5)).toBe('0m')
})

test('contextAt moves the context level, and contextAction turns the note into a call to context_reset', () => {
  const now = Date.parse('2026-10-02T08:30:00Z')
  expect(cross(at(64), [], levels(70)).fresh).toEqual([])
  const crossed = cross(at(72), [], levels(70))
  expect(crossed.fresh.map(l => l.id)).toEqual(['context:70'])
  const text = note(at(72), crossed.fresh, now, 'compact')
  expect(text).toContain('context window is 72% full')
  expect(text).toContain('call the context_reset tool yourself')
  expect(text).not.toContain('suggest /compact')
})

test('checkReset takes an optional next for a compact and needs a full handoff for a clear, and clear only when allowed', () => {
  const handoff = 'Goal: ship the parser. Done: tokenizer and tests. Decisions: no new dependency. Files: src/parse.ts, tests/parse.test.ts. Next: wire the parser into the CLI and run the full test suite before the commit.'
  expect(checkReset({ mode: 'compact', next: ' run the tests ' }, 'compact')).toEqual({ mode: 'compact', next: 'run the tests' })
  expect(checkReset({ mode: 'compact' }, 'compact')).toEqual({ mode: 'compact' })
  expect(checkReset({ mode: 'compact', next: '  ' }, 'compact')).toEqual({ mode: 'compact' })
  expect(checkReset({ mode: 'compact', next: 'the user picks A or B', wait: true }, 'compact')).toEqual({ mode: 'compact', next: 'the user picks A or B', wait: true })
  expect(checkReset({ mode: 'compact', wait: true }, 'compact')).toEqual({ mode: 'compact' })
  expect(checkReset({ mode: 'clear', handoff }, 'compact')).toBe('mode must be "compact".')
  expect(checkReset({ mode: 'clear', handoff: 'do the rest' }, 'compact-or-clear')).toContain('at least 200 characters')
  expect(checkReset({ mode: 'clear', handoff }, 'compact-or-clear')).toEqual({ mode: 'clear', handoff })
})

test('readOptions falls back to suggest and 60 for values outside the manifest', () => {
  expect(readOptions({ contextAction: 'compact-or-clear', contextAt: 75, commitNudge: true })).toEqual({ action: 'compact-or-clear', contextAt: 75, commitNudge: true })
  expect(readOptions({ contextAction: 'compat', contextAt: 'x', commitNudge: 'yes' })).toEqual({ action: 'suggest', contextAt: 60, commitNudge: false })
  expect(readOptions({ contextAt: 5 })).toEqual({ action: 'suggest', contextAt: 60, commitNudge: false })
  expect(readOptions({})).toEqual({ action: 'suggest', contextAt: 60, commitNudge: false })
})

test('cells, braille chart, meter and token format', () => {
  expect(cells(50, 100, 16)).toBe(8)
  expect(cells(5, 0, 16)).toBe(0)
  expect(braille([8, 4], 8, 4, 2)).toEqual(['⡇', '⣿'])
  expect(braille([0, 8], 8, 4, 2)).toEqual(['⢸', '⢸'])
  expect(braille([1, 2, 3, 4, 5, 6], 6, 2, 1)).toEqual(['⣴⣾'])
  expect(meter(50, 4).map(s => s.t).join('')).toBe('██··')
  expect(meter(100, 10).map(s => s.c)).toEqual([PALETTE.green, PALETTE.amber, PALETTE.red])
  // The unfilled cells take the dark baseline, not the theme's dim text.
  // Consecutive cells of one colour merge into one run, so an empty meter is one dark segment.
  expect(meter(0, 4)).toEqual([{ t: '····', c: PALETTE.baseline }])
  expect(meter(5, 10).map(s => s.t).join('')).toBe('▌·········')
  expect(elapsed(1234)).toBe('1.2s')
  expect(elapsed(65_000)).toBe('1m5s')
  expect(tokens(12_345)).toBe('12.3k')
  expect(tokens(162_900)).toBe('163k')
  expect(tokens(800)).toBe('800')
})

test('pace projects a fill only with enough history in the current window', () => {
  const resetsAt = '2026-10-02T12:00:00Z'
  const t0 = Date.parse('2026-10-02T08:00:00Z')
  const s = (min: number, pct: number, r = resetsAt) => ({ kind: 'five_hour', at: t0 + min * 60_000, pct, resetsAt: r })
  expect(pace([s(0, 10), s(5, 20)], 'five_hour', t0 + 5 * 60_000).kind).toBe('measuring')
  const fast = pace([s(0, 10), s(30, 40)], 'five_hour', t0 + 30 * 60_000)
  expect(fast).toEqual({ kind: 'full', inMs: 60 * 60_000 })
  expect(pace([s(0, 10), s(60, 12)], 'five_hour', t0 + 60 * 60_000).kind).toBe('fine')
  expect(pace([s(0, 90, 'old'), s(30, 5)], 'five_hour', t0 + 30 * 60_000).kind).toBe('measuring')
})

test('tool targets, names and row fitting', () => {
  expect(target({ command: 'npm   test\n --watch' })).toBe('npm test --watch')
  expect(target({ file_path: '/a/b/register.tsx', old_string: 'x' })).toBe('register.tsx')
  expect(target({ todos: [] })).toBe('')
  expect(toolName('mcp__claude-in-chrome__navigate')).toBe('navigate')
  expect(fit([{ t: 'abcdef' }, { t: 'gh' }], 4)).toEqual([{ t: 'abc…' }])
  expect(fit([{ t: 'ab' }], 4)).toEqual([{ t: 'ab' }, { t: '  ' }])
})

test('heaviest groups MCP tools by server and keeps the top three', () => {
  const top = heaviest({
    memoryFiles: [{ path: '/Users/a/.claude/CLAUDE.md', type: 'User', tokens: 3000 }],
    mcpTools: [
      { name: 'a', serverName: 'chrome', tokens: 2500, isLoaded: true },
      { name: 'b', serverName: 'chrome', tokens: 2500, isLoaded: true },
      { name: 'c', serverName: 'docs', tokens: 9000, isLoaded: false },
    ],
    skills: { totalSkills: 1, includedSkills: 1, tokens: 9900, skillFrontmatter: [] },
    agents: [{ agentType: 'Plan', source: 'built-in', tokens: 200 }],
  })
  expect(top).toEqual([
    { name: 'Skills listing', tokens: 9900 },
    { name: 'chrome MCP', tokens: 5000 },
    { name: 'CLAUDE.md', tokens: 3000 },
  ])
})

// The plugin's $.state, kept in memory for the hook tests; a `held` given in stands for what the host kept across a reload.
// `stored` runs once a write is held, before the write returns.
const memoryState = (on: On, held = new Map<string, unknown>(), stored?: (key: string, value: unknown) => Promise<void> | undefined) => {
  let version = 0
  on('state.get', (_$, e) => ({ value: { value: held.get(e.key), version } }))
  on('state.set', async (_$, e) => {
    held.set(e.key, e.value)
    version += 1
    const at = version
    await stored?.(e.key, e.value)
    return { value: { isSet: true as const, version: at } }
  })
}

test('prompt.submit attaches the note only on the turn a level is crossed', async ($, on) => {
  mock.clock(on)
  memoryState(on)
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  const seen: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_$, e) => {
    seen.push(e.context)
    return { text: e.text, context: e.context }
  })
  let rateLimits = [{ kind: 'five_hour', percentUsed: 0 }]
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, percent: 20 }, rateLimits } }))
  const measure = (fiveHour: number) => {
    rateLimits = [{ kind: 'five_hour', percentUsed: fiveHour }]
    return $.session.measure({ context: { window: 200_000, percent: 20 }, rateLimits, changed: ['rateLimits'] })
  }
  const submit = () => $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  await measure(50)
  await submit()
  await measure(85)
  await submit()
  await submit()

  expect(seen[0]).toBeUndefined()
  expect(seen[1]?.[0]).toContain('5-hour usage window is at 85%')
  expect(seen[2]).toBeUndefined()
})

// Where a reset waits for `until`: a queued command in the queue, behind prompts queued before it; inside
// the compaction; after the compaction or clear, while its call is still pending; or once the call has
// resolved and the step is stored as ready, before the continue prompt.
type Hold = { at: 'queue' | 'compaction' | 'after' | 'resolved'; until: Promise<void> }

// The model's first step of a turn, then its context_reset call: the step shows the person `step.text`.
const callReset = async ($: Engine, input: Record<string, unknown>, index = 0) => {
  for await (const chunk of $.turn.step({ turnId: 't', index, model: 'opus', messageCount: 2 })) void chunk
  return $.tool.call({ tool: 'mcp__session-meter__context_reset', ...input })
}

// A session at 80% context whose engine calls the reset path makes are recorded. A queued /compact or
// /clear runs as the person's would. `running` settles once the reset waits at `hold`.
const resetSession = ($: Engine, on: On, hold?: Hold, held = new Map<string, unknown>()) => {
  mock.clock(on)
  const isReady = (key: string, value: unknown) => key === 'resume' && (value as MeterResume | null)?.ready === true && !(value as MeterResume).taken
  memoryState(on, held, (key, value) => (isReady(key, value) ? wait('resolved') : undefined))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.attach', (_$, e) => ({ clientId: e.clientId }))
  const surfaces: RenderSurface[] = []
  on('session.surfaces', () => ({ value: surfaces }))
  // As the host does, every plugin's $.state is emptied once the session.end hooks have run, a /clear's included.
  on('session.end', (_$, e) => (held.clear(), { sessionId: e.sessionId }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  const tools: string[] = []
  on('tool.register', (_$, e) => (tools.push(e.name), { value: { tool: e.name } }))
  const fill = { percent: 80 }
  const step = { text: 'Here is the table.' }
  on('turn.step', async function* (_$, e) {
    if (step.text) yield { kind: 'text' as const, index: 0, text: step.text }
    return { turnId: e.turnId, index: e.index, answer: step.text, toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, percent: fill.percent }, rateLimits: [] } }))
  let begin = () => {}
  const running = new Promise<void>(resolve => (begin = resolve))
  const wait = async (at: Hold['at']) => {
    if (hold?.at !== at) return
    begin()
    await hold.until
  }
  const compacts: unknown[] = []
  on('session.compact', async (_$, e) => {
    compacts.push(e.instructions)
    await wait('compaction')
    return { messages: [{ role: 'user' as const, text: 'summary', toolUses: [] }] }
  })
  const submits: { text: string; context?: readonly string[] }[] = []
  on('prompt.submit', (_$, e) => (submits.push({ text: e.text, context: e.context }), { text: e.text }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  const toasts: string[] = []
  on('ui.toast', (_$, e) => (toasts.push(e.text), { value: undefined }))
  const runs: string[] = []
  on('command.run', async (_$, e) => {
    runs.push(`/${e.command} ${e.args}`.trim())
    await wait('queue')
    if (e.command === 'compact') await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'go', toolUses: [] }], ...(e.args ? { instructions: e.args } : {}) })
    if (e.command === 'clear') await $.session.end({ reason: 'clear', sessionId: 'abcdef1234', resume: { id: 'abcdef1234' } })
    await wait('after')
    return { text: '' }
  })
  return { tools, compacts, submits, toasts, runs, running, fill, step, surfaces }
}

test('a compact with next submits it as the next prompt, and one without next or with wait waits for the user', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  // The REPL's direct compaction readies the step once it resolves.
  const resumes: unknown[] = []
  const held = new (class extends Map<string, unknown> {
    override set(key: string, value: unknown) {
      if (key === 'resume') resumes.push(value)
      return super.set(key, value)
    }
  })()
  const { tools, compacts, submits, toasts } = resetSession($, on, undefined, held)
  const reset = async (input: Record<string, unknown>) => {
    await callReset($, input)
    await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  }

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  expect(tools).toEqual(['context_reset'])
  await reset({ mode: 'compact', next: 'run the tests' })
  expect(compacts).toEqual(['The work continues with: run the tests'])
  expect(submits.map(p => p.text)).toEqual(['session-meter compacted the conversation. Continue: run the tests'])
  expect(resumes).toContainEqual(expect.objectContaining({ ready: true }))

  await reset({ mode: 'compact' })
  expect(compacts).toEqual(['The work continues with: run the tests', undefined])
  expect(submits).toHaveLength(1)
  expect(toasts.at(-1)).toBe('session-meter: compacted; waiting for you')

  // With wait, next steers the summary as a note, not as a step to continue with.
  await reset({ mode: 'compact', next: 'the user picks A or B', wait: true })
  expect(compacts.at(-1)).toBe("Keep in mind for the user's next message: the user picks A or B")
  expect(submits).toHaveLength(1)
  expect(toasts.at(-1)).toBe('session-meter: compacted; waiting for you')
})

test('a compact that hands the turn back is refused until the turn has shown the person text, since thinking cannot carry a reply', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { compacts, step, toasts } = resetSession($, on)
  const end = () => $.turn.complete({ answer: '', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })

  step.text = ''
  const refused = await callReset($, { mode: 'compact' })
  expect(refused.isError).toBe(true)
  expect(String(refused.result)).toContain('Your reply is in a `thinking` block')
  expect(String(refused.result)).toContain('end your turn with your whole reply as a `text` block')
  await end()
  expect(compacts).toEqual([])
  expect(toasts.at(-1)).toBe('session-meter: compaction skipped: the turn ended without text')

  step.text = 'Here is the table.'
  expect((await callReset($, { mode: 'compact' })).isError).toBeUndefined()
  await end()
  expect(compacts).toEqual([undefined])

  // Text from an earlier step of the turn still counts.
  await callReset($, { mode: 'compact' })
  step.text = ''
  expect((await callReset($, { mode: 'compact' }, 1)).isError).toBeUndefined()
  await end()

  // The next turn starts unshown again.
  step.text = ' \n'
  expect((await callReset($, { mode: 'compact' })).isError).toBe(true)
  // A next step given with wait is only a note: the turn is still the person's.
  expect((await callReset($, { mode: 'compact', next: 'the user picks A or B', wait: true })).isError).toBe(true)
  // A compact with a next step goes on alone, so it needs no text.
  expect((await callReset($, { mode: 'compact', next: 'run the tests' })).isError).toBeUndefined()
})

test('a compact refused for want of text runs after the turn when its last message shows text, as models write text only without a tool call', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { compacts, step, toasts } = resetSession($, on)
  const end = (answer: string, reason: 'answer' | 'aborted' = 'answer') => $.turn.complete({ answer, durationMs: 1_000, isAborted: reason !== 'answer', reason, turnId: 't' })
  const lastStep = async () => {
    for await (const chunk of $.turn.step({ turnId: 't', index: 1, model: 'opus', messageCount: 2 })) void chunk
  }
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })

  step.text = ''
  expect((await callReset($, { mode: 'compact', next: 'the user picks A or B', wait: true })).isError).toBe(true)
  step.text = 'Here is the table. Pick A or B.'
  await lastStep()
  await end('Here is the table. Pick A or B.')
  expect(compacts).toEqual(["Keep in mind for the user's next message: the user picks A or B"])

  // The turn's answer decides, so a reload that forgets the text shown since the refusal still compacts.
  step.text = ''
  expect((await callReset($, { mode: 'compact' })).isError).toBe(true)
  await end('Here is the table.')
  expect(compacts).toHaveLength(2)

  // Text shown mid-turn does not count once the turn ends in thinking.
  expect((await callReset($, { mode: 'compact' })).isError).toBe(true)
  step.text = 'Checking one more file.'
  await lastStep()
  await end('')
  expect(compacts).toHaveLength(2)
  expect(toasts.at(-1)).toBe('session-meter: compaction skipped: the turn ended without text')

  // An interrupted turn still runs nothing.
  step.text = ''
  expect((await callReset($, { mode: 'compact' })).isError).toBe(true)
  step.text = 'Here is the table.'
  await lastStep()
  await end('Here is the table.', 'aborted')
  expect(compacts).toHaveLength(2)
})

test('in the desktop app a compact that waits sends no prompt, and its next goes only with the user\'s next message', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const held = new Map<string, unknown>()
  const { submits, runs, toasts } = resetSession($, on, undefined, held)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect((await callReset($, { mode: 'compact', next: 'Branch fix/x holds the change; the user picks A or B', wait: true })).isError).toBeUndefined()
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  expect(runs).toEqual(['/compact'])
  expect(submits).toEqual([])
  expect(toasts.at(-1)).toBe('session-meter: compacted; waiting for you')

  await $.prompt.submit({ text: 'A', wait: false, origin: { kind: 'composer' } })
  await $.prompt.submit({ text: 'and now?', wait: false, origin: { kind: 'composer' } })
  expect(submits.map(p => p.text)).toEqual(['A', 'and now?'])
  const carried = submits[0]?.context?.join('\n') ?? ''
  expect(carried).toContain('Branch fix/x holds the change; the user picks A or B')
  expect(carried).not.toContain('go on with that step')
  expect(submits[1]?.context?.join('\n') ?? '').not.toContain('fix/x')
  expect(held.get('resume')).toBeNull()
})

test('the first prompt after a compaction is noted by a fresh measure, not the reading from before it', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { submits, fill } = resetSession($, on)

  // The model reaches the threshold mid-turn and resets before any prompt has noted it.
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact' })
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  // What the compaction left; no turn has ended since, so nothing has measured it yet.
  fill.percent = 30
  await $.prompt.submit({ text: 'and now?', wait: false, origin: { kind: 'composer' } })

  expect(submits.map(p => p.text)).toEqual(['and now?'])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('context window is')
})

test('a headless session gets no context_reset tool and the suggest note', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { tools, submits } = resetSession($, on)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  expect(tools).toEqual([])
  const text = submits[0]?.context?.join('\n') ?? ''
  expect(text).toContain('context window is 80% full')
  expect(text).toContain('suggest /compact')
  expect(text).not.toContain('context_reset')
})

// A reset session whose Bash prints `out.stdout`; `run` returns the context the call's result carries.
const commitSession = ($: Engine, on: On) => {
  const { fill } = resetSession($, on)
  const out = { stdout: '[main 1a2b3c4] Add the parser\n 2 files changed, 31 insertions(+), 4 deletions(-)\n' }
  on('tool.call', () => ({ result: { stdout: out.stdout, stderr: '', interrupted: false } }) as never)
  // agentId is not in every build's Bash input type, but it reaches the hook.
  const run = async (command = 'git commit -m "Add the parser"', agentId?: string) => (await $.tool.call({ tool: 'Bash', command, agentId } as never)).context
  return { fill, out, run }
}

test('with commitNudge, every commit while the context is full reminds the model to compact', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { fill, out, run } = commitSession($, on)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  expect(await run()).toEqual([nudge(80)])
  expect(await run()).toEqual([nudge(80)])

  // Not a commit, a subagent's commit, or a commit that did not happen.
  expect(await run('git log -1')).toBeUndefined()
  expect(await run('git commit -m "x"', 'a1')).toBeUndefined()
  out.stdout = 'nothing to commit, working tree clean\n'
  expect(await run()).toBeUndefined()

  // Below the threshold the tool would refuse, so there is nothing to remind.
  out.stdout = '[main 5d6e7f8] Fix a typo\n 1 file changed, 1 insertion(+), 1 deletion(-)\n'
  fill.percent = 30
  expect(await run()).toBeUndefined()
})

test('commitNudge sends nothing when it is off', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { run } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  expect(await run()).toBeUndefined()
})

test('commitNudge sends nothing in a plain headless run, which has no context_reset tool', { options: { contextAction: 'compact', commitNudge: true, autoOpen: false } }, async ($, on) => {
  const { run } = commitSession($, on)
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  expect(await run()).toBeUndefined()
})

test('a headless session the desktop attaches to gets the tool and compacts through a queued /compact', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  const { tools, compacts, submits, runs } = resetSession($, on)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:2' })
  expect(tools).toEqual(['context_reset'])

  await callReset($, { mode: 'compact', next: 'run the tests' })
  await $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  expect(compacts).toEqual([undefined])
  expect(runs).toEqual(['/compact'])
  expect(submits.map(p => p.text)).toEqual(['session-meter compacted the conversation. Continue: run the tests'])
})

test('a module reloaded in a session the desktop already attached to keeps the tool and the compact note', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  // An options change reloads the module: session.start runs again, while the desktop, attached before, raises no attach.
  const { tools, submits, surfaces } = resetSession($, on)
  surfaces.push('desktop')

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: false })
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })

  expect(tools).toEqual(['context_reset'])
  expect(submits[0]?.context?.join('\n') ?? '').toContain('call the context_reset tool yourself')
})

// The prompt the person sends while a reset runs, then the reset's end.
const sendDuringReset = async ($: Engine, running: Promise<void>, release: () => void, text: string) => {
  const turn = $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  // A reset that never reaches its hold sends the prompt after the turn, where the test's checks catch it.
  await Promise.race([running, turn])
  await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
  release()
  await turn
}

const ALONE = 'session-meter compacted the conversation. Continue: run the tests'

test('a prompt whose hook runs before the compaction is done gets no step, and the continue prompt still follows', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'compaction', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'both codes are 200')

  expect(submits.map(p => p.text)).toEqual(['both codes are 200', ALONE])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('in the desktop app a prompt queued ahead of the /compact runs before it without the step, and the continue prompt still follows', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running, runs } = resetSession($, on, { at: 'queue', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'a note from a linked session')

  expect(runs).toEqual(['/compact'])
  expect(submits.map(p => p.text)).toEqual(['a note from a linked session', ALONE])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('in the desktop app a prompt dequeued after the compaction, while the /compact call is pending, gets no step, and the continue prompt still follows', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'after', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'both codes are 200')

  expect(submits.map(p => p.text)).toEqual(['both codes are 200', ALONE])
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('in the desktop app a prompt dequeued once the /compact call resolves carries the step; one sent after it does not', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running, runs } = resetSession($, on, { at: 'resolved', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  await sendDuringReset($, running, release, 'both codes are 200')
  await $.prompt.submit({ text: 'and now?', wait: false, origin: { kind: 'composer' } })

  expect(runs).toEqual(['/compact'])
  expect(submits.map(p => p.text)).toEqual(['both codes are 200', 'and now?'])
  expect(submits[0]?.context?.join('\n')).toContain('Its next step was: run the tests')
  expect(submits[1]?.context?.join('\n') ?? '').not.toContain('run the tests')
})

test('a slash command sent during the compaction leaves the step to the continue prompt', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'compaction', until: new Promise<void>(resolve => (release = resolve)) })

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await callReset($, { mode: 'compact', next: 'run the tests' })
  const turn = $.turn.complete({ answer: 'ok', durationMs: 1_000, isAborted: false, reason: 'answer', turnId: 't' })
  await running
  await $.prompt.submit({ text: '/model', wait: false, origin: { kind: 'composer' }, command: { name: 'model', args: '' } })
  release()
  await turn

  expect(submits.map(p => p.text)).toEqual(['/model', ALONE])
})

const HANDOFF = 'Goal: ship the fix. '.repeat(12)

// A desktop session the model clears: the handoff file is written, then the queued /clear runs.
const startClear = async ($: Engine, on: On) => {
  on('session.id', () => ({ value: 'abcdef1234' }))
  on('session.cwd', () => ({ value: '/repo' }))
  mock.env(on, { HOME: '/home/me' })
  on('fs.write', () => ({ value: undefined }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await callReset($, { mode: 'clear', handoff: HANDOFF })
}

test('in the desktop app a prompt dequeued once the /clear call resolves carries the handoff, though the clear emptied the state, and the handoff is not sent again', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const held = new Map<string, unknown>()
  const { submits, running, runs } = resetSession($, on, { at: 'resolved', until: new Promise<void>(resolve => (release = resolve)) }, held)

  await startClear($, on)
  await sendDuringReset($, running, release, 'a note from a linked session')

  expect(runs).toEqual(['/clear'])
  expect(submits.map(p => p.text)).toEqual(['a note from a linked session'])
  expect(submits[0]?.context?.join('\n')).toContain(HANDOFF.trim())
  expect(held.get('resume')).toBeNull()
})

test('in the desktop app a prompt queued ahead of the /clear runs before it without the handoff, and the handoff still follows', { options: { contextAction: 'compact-or-clear', autoOpen: false } }, async ($, on) => {
  let release = () => {}
  const { submits, running } = resetSession($, on, { at: 'queue', until: new Promise<void>(resolve => (release = resolve)) })

  await startClear($, on)
  await sendDuringReset($, running, release, 'a note from a linked session')

  expect(submits.map(p => p.text)).toHaveLength(2)
  expect(submits[0]?.context?.join('\n') ?? '').not.toContain(HANDOFF.trim())
  expect(submits[1]?.text).toContain(HANDOFF.trim())
})

test('a module reloaded after the reset still carries the step on the next prompt and drops its own continue', { options: { contextAction: 'compact', autoOpen: false } }, async ($, on) => {
  // What the module wrote before the reload: the compaction ran and the continue prompt waits in the queue.
  const alone = 'session-meter compacted the conversation. Continue: run the tests'
  const armed: MeterResume = { alone, carried: 'session-meter compacted the conversation just before this message. Its next step was: run the tests', ready: true }
  const held = new Map<string, unknown>([['resume', armed]])
  const { submits } = resetSession($, on, undefined, held)

  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  await $.prompt.submit({ text: 'both codes are 200', wait: false, origin: { kind: 'composer' } })
  await $.prompt.submit({ text: alone, wait: false, origin: { kind: 'plugin', name: 'session-meter' } })

  expect(submits.map(p => p.text)).toEqual(['both codes are 200'])
  expect(submits[0]?.context?.join('\n')).toContain('Its next step was: run the tests')
  expect(held.get('resume')).toBeNull()
})

const PANE = { title: 'Context', isFocused: false, bodyColumns: 40, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} } as const

test('off the terminal only names, targets and labels give way; numbers and titles stay whole', async ($, on) => {
  mock.clock(on, { now: Date.parse('2026-10-02T08:00:00Z') })
  const held: Record<string, unknown> = {
    breakdown: {
      percent: 42,
      tokens: 84_000,
      window: 200_000,
      threshold: 160_000,
      categories: [{ name: 'Messages and tool results of this session', tokens: 60_000, color: 'suggestion', kind: 'used' }],
      heaviest: [{ name: 'A memory file with a long name.md', tokens: 9_000 }],
    },
    reading: at(42, 30),
    requests: [{ at: 0, agent: 'general-purpose', input: 50_000, cached: 40_000, output: 900, ms: 4_200, model: 'claude-a-model-name-long-enough-to-crowd-the-title' }],
    turn: {
      start: 0,
      end: 3_500,
      lanes: [{ id: 'main', label: 'main' }, { id: 'a1', label: 'general-purpose 2' }],
      spans: [
        { id: 's1', lane: 'main', kind: 'tool' as const, name: 'Bash', detail: 'npm run build -- --filter every-package-in-this-workspace --verbose', start: 0, end: 3_500, ok: true },
        { id: 's2', lane: 'a1', kind: 'model' as const, name: 'model', detail: '', start: 100, end: 2_000 },
      ],
    },
  }
  on('state.get', (_$, e) => ({ value: { value: held[e.key], version: 1 } }))
  const ui = await $.ui.mount({ plugin: 'session-meter', surface: 'desktop', component: 'Pane', props: PANE, requestId: 'ctx' })
  const texts = (await ui.findAll({ type: 'Text' })).map(r => r.text)
  const boxes = await ui.findAll({ type: 'Box' })
  const kept = boxes.filter(b => b.props.flexShrink === 0).map(b => b.text)
  const spacers = boxes.filter(b => b.props.flexGrow === 1 && !b.children.length)
  await ui.unmount()
  // A spacer never closes up, so a cut name keeps a gap before the number after it.
  expect(spacers.length).toBeGreaterThan(0)
  for (const b of spacers) expect(b.props.minWidth).toBe(1)
  // The long names, the agent and the model arrive whole for the surface to cut.
  for (const t of ['Messages and tool results of this session', 'A memory file with a long name.md', 'general-purpose', 'a-model-name-long-enough-to-crowd-the-title'])
    expect(texts).toContain(t)
  // A slow step names its lane and its place in the loop, beside the step's own name.
  expect(texts.some(t => t.includes('general-purpose 2') && t.includes('request 1 of 1'))).toBe(true)
  // A slow step's target arrives whole too, after its name.
  expect(texts.some(t => t.includes('npm run build -- --filter every-package-in-this-workspace --verbose'))).toBe(true)
  // Every box draws whether or not it has anything to show, and the figures stay whole.
  for (const t of ['Context', 'Limits', 'Timeline', 'Where time went', 'Slowest', 'Requests', '84.0k', '42%', '60.0k', '160k', '9.0k', '30%'])
    expect(kept).toContain(t)
  // The pace line starts in the limit label's column, not after three spaces.
  expect(texts).toContain('measuring pace…')
  expect(texts.some(t => t.startsWith('   measuring'))).toBe(false)
})

// Each row's own text, as the grid will draw it: a Text element and its string children, in order.
const rowsOf = (tree: any, lines: string[] = []): string[] => {
  if (!tree || typeof tree !== 'object') return lines
  if (tree.type === 'Text') {
    const own = textOf(tree)
    if (own) lines.push(own)
    return lines
  }
  for (const child of Array.isArray(tree.children) ? tree.children : []) rowsOf(child, lines)
  return lines
}
const textOf = (node: any): string =>
  typeof node === 'string' ? node : !node || typeof node !== 'object' ? '' : typeof node.props?.children === 'string' ? node.props.children : (Array.isArray(node.children) ? node.children : []).map(textOf).join('')

// A turn whose model request and tool call have both finished, one tool per loop.
const busyTurn = {
  start: 0,
  end: 10_000,
  lanes: [
    { id: 'main', label: 'main' },
    { id: 'a1', label: 'general-purpose' },
    { id: 'a2', label: 'general-purpose 2' },
  ],
  spans: [
    { id: 's1', lane: 'main', kind: 'tool' as const, name: 'Bash', detail: 'npm run build -- --filter every-package-in-this-workspace --verbose', start: 0, end: 4_000, ok: true },
    { id: 's2', lane: 'main', kind: 'model' as const, name: 'model', detail: '', start: 4_000, end: 6_000 },
    { id: 's3', lane: 'a1', kind: 'tool' as const, name: 'Read', detail: '/repo/src/parse.ts', start: 2_000, end: 7_000, ok: false },
    { id: 's4', lane: 'a2', kind: 'model' as const, name: 'model', detail: '', start: 1_000, end: 9_000 },
  ],
}

test('an active multi-subagent session keeps every border and every fixed row slot', async ($, on) => {
  mock.clock(on, { now: 12_000 })
  const held = {
    breakdown: { percent: 71, tokens: 142_000, window: 200_000, threshold: 160_000, categories: [{ name: 'Messages', tokens: 100_000, color: 'suggestion', kind: 'used' }], heaviest: [{ name: 'CLAUDE.md', tokens: 9_000 }] },
    reading: at(71, 55, 40),
    history: [120_000, 142_000],
    samples: [{ kind: 'five_hour', at: 0, pct: 50, resetsAt: '2026-10-02T10:00:00Z' }],
    notes: [],
    requests: [
      { at: 0, agent: 'main', input: 120_000, cached: 110_000, output: 300, ms: 2_000, model: 'claude-a-model-name-long-enough-to-crowd-the-title' },
      { at: 0, agent: 'general-purpose', input: 40_000, cached: 30_000, output: 1_000, ms: 5_000, model: 'claude-deepseek-v4.1-flash-eco' },
    ],
    turn: busyTurn,
  }
  on('state.get', (_$, e) => ({ value: { value: held[e.key as keyof typeof held], version: 1 } }))
  const ui = await $.ui.mount({ plugin: 'session-meter', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'ctx' })
  const rows = rowsOf(await ui.drawn()).map(r => r.trimEnd())
  await ui.unmount()
  const open = rows.filter(r => r.startsWith('╭─ '))
  const shut = rows.filter(r => r.startsWith('╰'))
  // The limits, drawn only when the machine reports them, make a sixth box; all six pair up.
  expect(open.length).toBe(6)
  expect(shut.length).toBe(6)
  // Every body row holds the same width, so a wrapped row can never break the │ column.
  const width = open[0]?.length ?? 0
  expect(width).toBeGreaterThan(20)
  for (const r of rows) expect(r.length).toBeLessThanOrEqual(width)
  // The three slowest steps fill every slot, each with its duration kept whole on the right.
  const all = rows.join('\n')
  // The lane column shortens names on a pane this narrow, but keeps the last word and its number.
  for (const t of ['general-purpose', 'Bash', 'Read']) expect(all).toContain(t)
  expect(all).toMatch(/gener[a-z…]*…? 2/)
  const slow = rows.slice(rows.findIndex(r => r.startsWith('╭─ Slowest')) + 1)
  expect(slow.filter(r => r.startsWith('│')).slice(0, 3).every(r => /[\d.]+s$/.test(r.replace(/ +│$/, '').trimEnd()) || r.includes('s  │'))).toBe(true)
  // The timeline gains a lane per loop past main, and its legend keeps all four keys even on a narrow pane.
  const timeline = rows.slice(rows.findIndex(r => r.startsWith('╭─ Timeline')), rows.findIndex(r => r.startsWith('╭─ Where time went')))
  const legend = timeline.find(r => r.includes('tool') && r.includes('model')) ?? ''
  for (const t of ['tool', 'model', 'failed', 'idle']) expect(legend).toContain(t)
  // The Requests header keeps all four number columns, and the box holds its own rows.
  const requests = rows.slice(rows.findIndex(r => r.startsWith('╭─ Requests')))
  expect(requests.some(r => ['in', 'out', 'cache', 'time'].every(h => r.includes(h) || h === 'cache'))).toBe(true)
  expect(all).toContain('cache')
  expect(all).toContain('time')
  for (const r of requests) expect(r.length).toBeLessThanOrEqual(width)
})

test('a fresh session still draws all five boxes, with borders that pair up and rows that stay inside them', async ($, on) => {
  mock.clock(on, { now: Date.parse('2026-10-02T08:00:00Z') })
  // Nothing measured, no turn, no requests: the state a session holds before its first reply.
  const empty = { reading: { context: null, limits: [] }, breakdown: null, history: [], samples: [], notes: [], requests: [], turn: null }
  on('state.get', (_$, e) => ({ value: { value: empty[e.key as keyof typeof empty], version: 1 } }))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'session-meter', surface, component: 'Pane', props: PANE, requestId: 'ctx' })
    const rows = rowsOf(await ui.drawn()).map(r => r.trimEnd())
    await ui.unmount()
    if (surface === 'desktop') {
      // Off the grid the surface draws round borders itself: the tree just holds all five titles.
      for (const title of ['Context', 'Timeline', 'Where time went', 'Slowest', 'Requests']) expect(rows).toContain(title)
      continue
    }
    // On the grid the frame is drawn by the mod: every box opens once and closes once, and no row wraps.
    const open = rows.filter(r => r.startsWith('╭─ '))
    const shut = rows.filter(r => r.startsWith('╰'))
    expect(open.length).toBe(5)
    expect(shut.length).toBe(5)
    expect(rows.filter(r => r.startsWith('│')).length).toBeGreaterThanOrEqual(15)
    const width = rows.find(r => r.startsWith('╭'))?.length ?? 0
    for (const r of rows) expect(r.length).toBeLessThanOrEqual(width)
    // The lane, the shares and their legend are all there with nothing to show yet.
    const all = rows.join('\n')
    for (const t of ['main', 'tool', 'model', 'failed', 'idle', 'tools', 'Where time went', 'Slowest']) expect(all).toContain(t)
  }
})

test('a short pane drops the optional rows, never a box', async ($, on) => {
  mock.clock(on, { now: 12_000 })
  const held = {
    breakdown: { percent: 50, tokens: 100_000, window: 200_000, categories: [{ name: 'Messages', tokens: 100_000, color: 'suggestion', kind: 'used' }], heaviest: [{ name: 'CLAUDE.md', tokens: 9_000 }] },
    reading: at(50),
    history: [],
    samples: [],
    notes: [],
    requests: [],
    turn: busyTurn,
  }
  on('state.get', (_$, e) => ({ value: { value: held[e.key as keyof typeof held], version: 1 } }))
  const ui = await $.ui.mount({ plugin: 'session-meter', surface: 'terminal', component: 'Pane', props: { ...PANE, scroll: { offset: 0, bodyRows: 40 } }, requestId: 'ctx' })
  const rows = rowsOf(await ui.drawn()).map(r => r.trimEnd())
  await ui.unmount()
  const open = rows.filter(r => r.startsWith('╭─ '))
  // Five boxes at the locked minimum, never folded away.
  expect(open.length).toBe(5)
  expect(rows.filter(r => r.startsWith('╰')).length).toBe(5)
  // The optional rows yield to the height: the whole tree fits the 40 rows a standard pane gives it.
  expect(rows.filter(r => r.trim().length > 0).length).toBeLessThanOrEqual(40)
  // With no history the sparkline slot and its status line still take their two rows.
  const context = rows.slice(rows.findIndex(r => r.startsWith('╭─ Context')), rows.findIndex(r => r.startsWith('╭─ Timeline')))
  const body = context.filter(r => r.startsWith('│'))
  expect(body.length).toBeGreaterThanOrEqual(8)
})

const LIVE = { title: 'Meter', isFocused: false, bodyColumns: 45, placement: 'dock', scroll: { offset: 0, bodyRows: 26 }, view: {} } as const

test('with no turn of its own, the timeline shows what Requests already measured', async ($, on) => {
  mock.clock(on, { now: 12_000 })
  const held = {
    breakdown: null,
    reading: { context: null, limits: [] },
    history: [],
    samples: [],
    notes: [],
    requests: [
      { at: 0, agent: 'general-purpose', input: 90_000, cached: 80_000, output: 400, ms: 4_000, model: 'deepseek-v4.1-flash-eco' },
      { at: 0, agent: 'main', input: 120_000, cached: 118_000, output: 900, ms: 6_000, model: 'deepseek-v4.1-flash-eco' },
    ],
    turn: null,
  }
  on('state.get', (_$, e) => ({ value: { value: held[e.key as keyof typeof held], version: 1 } }))
  const ui = await $.ui.mount({ plugin: 'session-meter', surface: 'terminal', component: 'Pane', props: LIVE, requestId: 'ctx' })
  const rows = rowsOf(await ui.drawn()).map(r => r.trimEnd())
  await ui.unmount()
  // A turn with no timeline is rebuilt from the requests the meter did record: their lanes and their durations.
  const timeline = rows.slice(rows.findIndex(r => r.startsWith('╭─ Timeline')))
  expect(timeline.some(r => r.includes('general-purpose'))).toBe(true)
  expect(rows.join('\n')).toContain('4.0s')
  // Where time went names the model and the tools instead of sitting at 0.0s 0%.
  const shares = rows.slice(rows.findIndex(r => r.startsWith('╭─ Where time went')), rows.findIndex(r => r.startsWith('╭─ Slowest')))
  expect(shares.some(r => r.trim().includes('0.0s') && r.trim().endsWith('0%  │'))).toBe(false)
  expect(shares.join('\n')).toMatch(/\d+\.\d+s\s+\d+%/m)
})

test('a live pane as Windows Terminal seats it: the right border survives and every box keeps its body', async ($, on) => {
  mock.clock(on, { now: 12_000 })
  const held = {
    breakdown: {
      percent: 34,
      tokens: 102_000,
      window: 300_000,
      threshold: 267_000,
      categories: [
        { name: 'System prompt', tokens: 3_700, color: 'inactive', kind: 'used' },
        { name: 'MCP server instructions', tokens: 631, color: 'success', kind: 'used' },
        { name: 'Memory files', tokens: 2_600, color: 'error', kind: 'used' },
        { name: 'Messages', tokens: 59_300, color: 'suggestion', kind: 'used' },
      ],
      heaviest: [{ name: 'Skills listing', tokens: 9_900 }, { name: 'CLAUDE.md', tokens: 2_400 }, { name: 'Slash commands', tokens: 1_400 }],
    },
    reading: at(48, 12, 51),
    history: [88_000, 102_000],
    samples: [{ kind: 'five_hour', at: 0, pct: 12, resetsAt: '2026-10-02T10:00:00Z' }],
    notes: [],
    requests: [
      { at: 0, agent: 'main', input: 102_000, cached: 101_000, output: 211, ms: 4_300, model: 'deepseek-v4.1-flash-eco' },
      { at: 4_300, agent: 'main', input: 102_000, cached: 102_000, output: 361, ms: 5_500, model: 'deepseek-v4.1-flash-eco' },
    ],
    turn: null,
  }
  on('state.get', (_$, e) => ({ value: { value: held[e.key as keyof typeof held], version: 1 } }))
  const ui = await $.ui.mount({ plugin: 'session-meter', surface: 'terminal', component: 'Pane', props: LIVE, requestId: 'ctx' })
  const rows = rowsOf(await ui.drawn()).map(r => r.trimEnd())
  await ui.unmount()
  // The tree fits the pane it was given: no row is cut off past the frame, and none is dropped below it.
  expect(rows.length).toBeLessThanOrEqual(LIVE.scroll.bodyRows)
  const open = rows.filter(r => r.startsWith('╭─ '))
  const width = open[0]?.length ?? 0
  for (const r of rows) expect(r.length).toBeLessThanOrEqual(width)
  // Every box that does draw keeps two borders and at least one body row: nothing is sliced at the bottom.
  // Limits, the only optional box, gives way on a pane too short for all six.
  expect(open.length).toBe(5)
  for (const title of ['Context', 'Timeline', 'Where time went', 'Slowest', 'Requests']) {
    const at = rows.findIndex(r => r.startsWith(`╭─ ${title}`))
    expect(at).toBeGreaterThanOrEqual(0)
    const shut = rows.findIndex((r, i) => i > at && r.startsWith('╰'))
    expect(shut - at).toBeGreaterThanOrEqual(3)
  }
  // Slowest always holds its three slots, even with no data and no room to spare.
  const slow = rows.slice(rows.findIndex(r => r.startsWith('╭─ Slowest')))
  const slowBody = slow.slice(1, slow.findIndex(r => r.startsWith('╰')))
  expect(slowBody.length).toBe(3)
  // Every body row ends on the frame's own │, never past it.
  for (const r of slowBody) expect(r.endsWith('│')).toBe(true)
})

const RAIL = { title: 'Meter', isFocused: false, bodyColumns: 36, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } as const

test('a rail-width pane keeps every name whole, every figure whole, and every border on the frame', async ($, on) => {
  mock.clock(on, { now: 1_036_000 })
  const held = {
    breakdown: {
      percent: 34,
      tokens: 1_234_000,
      window: 3_000_000,
      threshold: 2_670_000,
      categories: [
        { name: 'System prompt', tokens: 3_700, color: 'inactive', kind: 'used' },
        { name: 'System tools', tokens: 25_900, color: 'success', kind: 'used' },
        { name: 'MCP tools', tokens: 63_100, color: 'error', kind: 'used' },
        { name: 'Memory files', tokens: 2_600, color: 'error', kind: 'used' },
      ],
      heaviest: [{ name: 'System tools', tokens: 25_900 }, { name: 'Skills listing', tokens: 9_900 }, { name: 'Messages', tokens: 59_300 }],
    },
    reading: at(48),
    history: [88_000, 1_234_000],
    samples: [],
    notes: [],
    requests: [
      { at: 0, agent: 'main', input: 1_234_567, cached: 1_200_000, output: 211, ms: 1_036_000, model: 'deepseek-v4.1-flash-eco' },
      { at: 4_300, agent: 'general-purpose', input: 102_000, cached: 102_000, output: 361, ms: 17_000, model: 'deepseek-v4.1-flash-eco' },
    ],
    turn: {
      start: 0,
      end: 1_036_000,
      lanes: [{ id: 'main', label: 'main' }, { id: 'a1', label: 'general-purpose' }, { id: 'a2', label: 'general-purpose 2' }],
      spans: [
        { id: 's1', lane: 'main', kind: 'tool' as const, name: 'Bash', detail: 'npm run build -- --filter every-package-in-this-workspace --verbose', start: 0, end: 600_000, ok: true },
        { id: 's2', lane: 'main', kind: 'model' as const, name: 'model', detail: '', start: 600_000, end: 1_036_000 },
        { id: 's3', lane: 'a1', kind: 'tool' as const, name: 'Read', detail: '/repo/src/parse.ts', start: 200_000, end: 700_000, ok: false },
        { id: 's4', lane: 'a2', kind: 'model' as const, name: 'model', detail: '', start: 100_000, end: 900_000 },
      ],
    },
  }
  on('state.get', (_$, e) => ({ value: { value: held[e.key as keyof typeof held], version: 1 } }))
  const ui = await $.ui.mount({ plugin: 'session-meter', surface: 'terminal', component: 'Pane', props: RAIL, requestId: 'ctx' })
  const rows = rowsOf(await ui.drawn()).map(r => r.trimEnd())
  await ui.unmount()
  // Every frame row ends on the frame; the glance line above it is its own row and carries no border.
  const framed = rows.filter(r => /^[╭│╰]/.test(r))
  for (const r of framed) expect(r.endsWith('│') || r.endsWith('╮') || r.endsWith('╯')).toBe(true)
  expect(rows[0]?.length ?? 0).toBeLessThanOrEqual(RAIL.bodyColumns)
  // The context legend is one key per row at this width, so no category reads `System p…`.
  for (const name of ['System prompt', 'System tools', 'MCP tools', 'Memory files']) expect(rows.join('\n')).toContain(name)
  expect(rows.join('\n')).not.toContain('System p…')
  // The four figures keep their header words and their whole values: 17m16s and 1.2M are not cut.
  const requests = rows.slice(rows.findIndex(r => r.startsWith('╭─ Requests')))
  const header = requests.find(r => r.includes('loop')) ?? ''
  for (const word of ['loop', 'in', 'out', 'cache', 'time']) expect(header).toContain(word)
  const first = requests.find(r => r.includes('main')) ?? ''
  expect(first).toContain('1.2M')
  expect(first).toContain('17m16s')
  // Where time went keeps its durations whole too.
  expect(rows.join('\n')).toContain('7m17s')
  // The slowest step's target is cut, and its duration sits at the right edge, whole.
  const bash = rows.find(r => r.includes('Bash')) ?? ''
  expect(bash).toContain('npm run build --')
  expect(bash.replace(/ *│$/, '')).toMatch(/10m$| 10m$/)
})

test('the pane draws one calm palette: dark frame, bright titles, muted accents', async ($, on) => {
  mock.clock(on, { now: 12_000 })
  const held = {
    breakdown: {
      percent: 71,
      tokens: 142_000,
      window: 200_000,
      threshold: 160_000,
      categories: [
        { name: 'System prompt', tokens: 3_700, color: '', kind: 'used' },
        { name: 'MCP tools', tokens: 6_100, color: '', kind: 'used' },
        { name: 'Memory files', tokens: 2_600, color: '', kind: 'used' },
        { name: 'Messages', tokens: 59_300, color: '', kind: 'used' },
      ],
      heaviest: [{ name: 'CLAUDE.md', tokens: 9_000 }],
    },
    reading: at(71, 55),
    history: [],
    samples: [],
    notes: [],
    requests: [{ at: 0, agent: 'main', input: 120_000, cached: 110_000, output: 300, ms: 2_000, model: 'claude-a-model' }],
    turn: busyTurn,
  }
  on('state.get', (_$, e) => ({ value: { value: held[e.key as keyof typeof held], version: 1 } }))
  const ui = await $.ui.mount({ plugin: 'session-meter', surface: 'terminal', component: 'Pane', props: RAIL, requestId: 'ctx' })
  const texts = await ui.findAll({ type: 'Text' })
  await ui.unmount()
  const colors = new Set(texts.map(t => t.props.color).filter(c => typeof c === 'string'))
  // Every color the pane draws is from the palette: no ANSI theme key survives in a cell.
  for (const c of colors) expect(Object.values(PALETTE)).toContain(c)
  // The frame rules are one dark grey; the titles are the bright text white. A frame row is its parts, so
  // the corner piece and the title are checked where they are drawn.
  const corners = texts.filter(t => t.text === '╭─ ' || t.text === '│  ' || t.text === '  │')
  expect(corners.length).toBeGreaterThan(10)
  expect(corners.every(t => t.props.color === PALETTE.border && !t.props.dimColor)).toBe(true)
  expect(texts.some(t => t.text === 'Context' && t.props.color === PALETTE.title && t.props.bold === true)).toBe(true)
  // The categories take by name: system in blue, MCP in amber, memory in cyan, messages in lavender.
  expect(categoryColor('System prompt')).toBe(PALETTE.blue)
  expect(categoryColor('MCP tools')).toBe(PALETTE.amber)
  expect(categoryColor('Memory files')).toBe(PALETTE.cyan)
  expect(categoryColor('Messages')).toBe(PALETTE.lavender)
})

test('the pane opens on its own only in a terminal session', async ($, on) => {
  resetSession($, on)
  const opened: string[] = []
  on('ui.open', (_$, e) => (opened.push(e.id), { value: { isPlaced: true } }))

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  expect(opened).toEqual([])
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(opened).toEqual(['ctx'])
})
