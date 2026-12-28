import type { EngineInterface, Register } from 'claude-code'

type Run = { t: string; fg: string | null; b: boolean; i: boolean; u: boolean }
type Result = { lines: Run[][]; editor: string; theme: string }
type Options = { editor: string; theme: string; strength: number; codeStrength: number; collapsedLines: number }

const SHOW_CODE = 'mcp__syntax-cmd__show_code'
const DIM_TO = '#999999'
const MAX_CACHED = 3000
const MAX_RUNNING = 2
const BATCH = 25
const BATCH_CHARS = 40_000

type Payload = { command?: string; code?: string; language?: string }
type Waiting = { payload: Payload; done: () => void }

const cache = new Map<string, Result | 'pending' | 'failed'>()
const waiting: Waiting[] = []
let running = 0
let options: Options = { editor: 'auto', theme: '', strength: 0.55, codeStrength: 1, collapsedLines: 3 }

const channels = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))

// pulls a theme colour toward grey: strength 1 keeps it, 0 makes it grey
const soften = (hex: string, strength: number) => {
  if (strength >= 1) return hex
  const grey = channels(DIM_TO)
  const mixed = channels(hex).map((c, n) => Math.round(grey[n] + (c - grey[n]) * strength))
  return `#${mixed.map(c => c.toString(16).padStart(2, '0')).join('')}`
}

const keyOf = (payload: { command?: string; code?: string; language?: string }) =>
  payload.code === undefined ? `cmd:${payload.command}` : `code:${payload.language}:${payload.code}`

/** The closed run of the fold mod a call belongs to; undefined without that mod, or while the run goes on. */
const foldOf = async ($: EngineInterface, id = ''): Promise<{ head: string; isOpen: boolean } | undefined> => {
  const isOn: any = await $.state.get({ plugin: 'fold', key: 'isOn' } as any)
  if (isOn?.value === false) return undefined
  const call: any = await $.state.get({ plugin: 'fold', key: 'call', id } as any)
  if (call?.value === undefined) return undefined
  const run: any = await $.state.get({ plugin: 'fold', key: 'run', id: call.value } as any)
  return run?.value
}

// Past the limit the oldest result gives its room but keeps its key: colouring it again would push out another one that
// is still drawn, without end.
const forgetOldest = () => {
  let kept = 0
  for (const value of cache.values()) if (typeof value === 'object') kept++
  if (kept <= MAX_CACHED) return
  for (const [key, value] of cache) if (typeof value === 'object') return void cache.set(key, 'failed')
}

// Starting the helper and loading the theme costs far more than colouring a snippet: what waits is coloured in one go.
const startNext = ($: EngineInterface) => {
  while (running < MAX_RUNNING && waiting.length > 0) {
    // the latest requests first: they are the ones on screen
    const batch: Waiting[] = []
    let room = BATCH_CHARS
    while (waiting.length > 0 && batch.length < BATCH && room > 0) {
      const next = waiting.pop()!
      room -= (next.payload.command ?? next.payload.code ?? '').length
      batch.push(next)
    }
    running++
    void tokenize($, batch.map(one => one.payload)).finally(() => {
      for (const one of batch) one.done()
      running--
      startNext($)
    })
  }
}

const highlight = ($: EngineInterface, payload: Payload) =>
  new Promise<void>(done => {
    cache.set(keyOf(payload), 'pending')
    waiting.push({ payload, done })
    // after what asks in the same turn has asked, so that it goes in the same batch
    if (waiting.length === 1) void Promise.resolve().then(() => startNext($))
  })

let runtime: Promise<'bun' | 'node'> | null = null

// Bun colours in less time than node; node serves whoever has no bun
const findRuntime = async ($: EngineInterface) => {
  try {
    return (await $.process.run(['bun', '--version'], { timeoutMs: 4000 })).exitCode === 0 ? 'bun' : 'node'
  } catch {
    return 'node'
  }
}

const tokenize = async ($: EngineInterface, payloads: Payload[]) => {
  try {
    runtime ??= findRuntime($)
    const one = payloads.length === 1 ? payloads[0]! : { items: payloads }
    const done = await $.process.run([await runtime, `${$.plugin.root}/tokenize.mjs`], {
      stdin: JSON.stringify({ ...one, editor: options.editor, theme: options.theme }),
      timeoutMs: 8000 + 200 * payloads.length,
    })
    if (done.exitCode !== 0) throw new Error(done.stderr.slice(0, 300))
    const answer = JSON.parse(done.stdout)
    const results = (payloads.length === 1 ? [answer] : answer.results) as (Result | null)[]
    payloads.forEach((payload, i) => cache.set(keyOf(payload), results[i] ?? 'failed'))
    forgetOldest()
  } catch (error) {
    // one snippet may have sunk the whole run: each gets its own chance
    if (payloads.length > 1) {
      for (const payload of payloads) await tokenize($, [payload])

      return
    }
    cache.set(keyOf(payloads[0]!), 'failed')
    $.ui.log(`syntax-cmd: ${String(error)}`, { to: 'debug' })
  }
  $.ui.invalidate('ui.render')
}

const renderRuns = (Text: any, runs: Run[], strength: number, scope: string) =>
  runs.length === 0
    ? [<Text> </Text>]
    : runs.map(r =>
        r.fg === null && !r.b && !r.i && !r.u ? (
          strength < 1 ? <Text dimColor hover={{ scope, dimColor: false }}>{r.t}</Text> : <Text>{r.t}</Text>
        ) : (
          <Text color={r.fg === null ? undefined : soften(r.fg, strength)} dimColor={r.fg === null && strength < 1} bold={r.b} italic={r.i} underline={r.u}
            hover={{ scope, ...(r.fg === null ? { dimColor: false } : { color: r.fg }) }}>
            {r.t}
          </Text>
        ),
      )

// Reply text cut at its top-level fenced blocks (opening at column 0, so none inside a list item) that name a language;
// a bare, indented or unclosed fence stays in the markdown
type Part = { kind: 'md'; text: string } | { kind: 'code'; language: string; code: string; raw: string }
const OPEN = /^()(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/
const LABELLED_FENCE = /^(`{3,}|~{3,})[ \t]*[^\s`~]/m

const splitFences = (text: string): Part[] => {
  const lines = text.split('\n')
  const parts: Part[] = []
  let md: string[] = []
  const flush = () => {
    const t = md.join('\n').replace(/^\n+|\n+$/g, '')
    if (t.trim() !== '') parts.push({ kind: 'md', text: t })
    md = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const open = OPEN.exec(line)
    if (!open) { md.push(line); continue }
    const [, indent = '', fence = '```', label = ''] = open
    const close = new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`)
    let end = i + 1
    while (end < lines.length && !close.test(lines[end] ?? '')) end++
    if (end >= lines.length) { md.push(...lines.slice(i)); break } // unclosed: the rest is markdown
    const language = label.toLowerCase()
    if (language === '') { md.push(...lines.slice(i, end + 1)); i = end; continue }
    flush()
    const strip = new RegExp(`^ {0,${indent.length}}`)
    parts.push({
      kind: 'code',
      language,
      code: lines.slice(i + 1, end).map(l => l.replace(strip, '')).join('\n'),
      raw: lines.slice(i, end + 1).join('\n'),
    })
    i = end
  }
  flush()
  return parts
}

// a failed block goes back into the markdown around it, for the built-in code block to draw
const mergeFailed = (parts: Part[], failed: (p: Part & { kind: 'code' }) => boolean): Part[] => {
  const out: Part[] = []
  for (const p of parts) {
    const asMd = p.kind === 'code' && failed(p) ? { kind: 'md' as const, text: p.raw } : p
    const last = out[out.length - 1]
    if (asMd.kind === 'md' && last?.kind === 'md') last.text = `${last.text}\n\n${asMd.text}`
    else out.push(asMd.kind === 'md' ? { ...asMd } : asMd)
  }
  return out
}

// What the terminal draws above the question dialog, counted as the engine does: 12 rows of 40 columns
const ASK_ROWS = 12
const rowsOf = (code: string) => code.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 40)), 0)

type Question = { question: string; header?: string }

export const register: Register = (on, userOptions) => {
  options = { ...options, ...(userOptions as Partial<Options>) }

  // the tool Claude calls to show you code in a language of its choice
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'show_code',
      description:
        'Show the user a code snippet, syntax-highlighted in the given language with their editor theme. Use it when the user asks to see code, or when a snippet is the answer. The code is drawn in the terminal; do not repeat it in your reply.',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'The code to show, exactly as it should read.' },
          language: { type: 'string', description: 'Language id or alias, for example python, js, ts, bash, json, rust, sql.' },
          title: { type: 'string', description: 'Optional caption, for example a file name.' },
        },
        required: ['code', 'language'],
      },
      isDeferred: false,
    })

    return next(e)
  })

  on('tool.call', { tool: SHOW_CODE }, ($, e, next) => {
    const input = e as unknown as { code?: string; language?: string }
    const code = (input.code ?? '').trimEnd()
    void highlight($, { code, language: input.language ?? '' })

    return { result: `Showed ${code.split('\n').length} lines of ${input.language} to the user.` }
  }).catch(($, e, next) => ({ deny: 'syntax-cmd: could not show the code.' }))

  // start tokenizing as a Bash call is made, so its row is usually ready when first drawn
  on('tool.call', { tool: 'Bash' }, ($, e, next) => {
    const command = e.command.trimEnd()
    if (command !== '' && !cache.has(keyOf({ command }))) void highlight($, { command })

    return next(e)
  }).catch(($, e, next) => next(e))

  // a group of calls draws one collapsed line ("Running ..."), where Bash commands would stay unhighlighted: unfold it
  // into its own ToolUse rows (drawn below) whenever it holds a Bash call
  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    if (e.props.isExpanded || !e.props.calls.some(call => call.tool === 'Bash')) return next(e)
    // a finished group is one line of the fold mod
    if ((await Promise.all(e.props.calls.map(call => foldOf($, call.tool_use_id)))).some(Boolean)) return next(e)
    return next({ ...e, props: { ...e.props, isExpanded: true } })
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const input = e.props.input as { command?: unknown; code?: unknown; language?: unknown; title?: unknown } | null
    const isShow = e.props.tool === SHOW_CODE
    const isBash = e.props.tool === 'Bash'
    if (!isShow && !isBash) return next(e)

    const payload = isShow
      ? typeof input?.code === 'string' ? { code: input.code.trimEnd(), language: String(input.language ?? '') } : null
      : typeof input?.command === 'string' && input.command.trim() !== '' ? { command: input.command.trimEnd() } : null
    if (payload === null) return next(e)
    const run = isBash && !e.props.isExpanded && !e.props.isRunning ? await foldOf($, e.props.tool_use_id) : undefined
    if (run && (!run.isOpen || run.head === e.props.tool_use_id)) return next(e)

    const done = cache.get(keyOf(payload))
    if (done === undefined) void highlight($, payload)
    if (done === undefined || done === 'pending' || done === 'failed') return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const scope = `syntax-cmd:${String(e.tool_use_id ?? keyOf(payload).length)}`
    const dot = e.props.isErrored || e.props.isInterrupted ? 'error' : e.props.isRunning ? 'inactive' : 'success'

    if (isShow) {
      return (
        <Box flexDirection="column">
          <Text>
            <Text color={dot}>⏺ </Text>
            <Text weight="bold">{typeof input?.title === 'string' && input.title !== '' ? input.title : 'Code'}</Text>
            <Text dimColor>{` (${String(input?.language ?? '')}) · ${done.theme}`}</Text>
          </Text>
          <Box flexDirection="column" borderStyle="round" borderColor="inactive" paddingX={1} marginLeft={2}>
            {done.lines.map(runs => (
              <Text wrap="wrap" hover={{ scope }}>{renderRuns(Text, runs, options.codeStrength, scope)}</Text>
            ))}
          </Box>
        </Box>
      )
    }

    const shown = e.props.isExpanded ? done.lines : done.lines.slice(0, options.collapsedLines)
    const hidden = done.lines.length - shown.length

    return (
      <Box flexDirection="column">
        {shown.map((runs, n) => (
          <Text wrap="wrap" hover={{ scope }}>
            {n === 0 ? <Text color={dot}>⏺ </Text> : <Text>{'  '}</Text>}
            {n === 0 ? <Text weight="bold">Bash</Text> : <Text>{'    '}</Text>}
            <Text dimColor>{n === 0 ? '(' : ' '}</Text>
            {renderRuns(Text, runs, options.strength, scope)}
            {n === shown.length - 1 && hidden === 0 ? <Text dimColor>)</Text> : null}
          </Text>
        ))}
        {hidden > 0 ? <Text dimColor>{`      … +${hidden} line${hidden === 1 ? '' : 's'}) (ctrl+o to expand)`}</Text> : null}
      </Box>
    )
  })

  // Edit / Write results: the engine draws the diff or the new file with its own colours; draw it again with the editor theme
  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if ((e.props.tool !== 'Edit' && e.props.tool !== 'Write') || e.props.isErrored) return next(e)
    if (!e.props.isExpanded && (await foldOf($, e.props.tool_use_id))?.isOpen === false) return next(e)
    const out = e.props.output as { type?: string; content?: string; filePath?: string; structuredPatch?: { oldStart: number; newStart: number; lines: string[] }[] } | null
    // a new file has no patch: its content is drawn as one unmarked hunk
    const created = out?.type === 'create' && out.content ? out.content.replace(/\n$/, '').split('\n') : null
    const hunks = created ? [{ oldStart: 1, newStart: 1, lines: created.map(l => ` ${l}`) }] : out?.structuredPatch
    if (!out || !Array.isArray(hunks) || hunks.length === 0) return next(e)

    // one source for all hunks (markers stripped) so the grammar state flows; separators are blank lines
    const rows: { kind: ' ' | '+' | '-' | '~'; n: number }[] = []
    const text: string[] = []
    hunks.forEach((h, hi) => {
      if (hi > 0) { rows.push({ kind: '~', n: 0 }); text.push('') }
      let o = h.oldStart, nw = h.newStart
      for (const l of h.lines) {
        const k = (l[0] === '+' || l[0] === '-' ? l[0] : ' ') as ' ' | '+' | '-'
        rows.push({ kind: k, n: k === '-' ? o : nw })
        text.push(l.slice(1))
        if (k !== '+') o++
        if (k !== '-') nw++
      }
    })
    const ext = /\.([A-Za-z0-9]+)$/.exec(out.filePath ?? '')?.[1] ?? 'txt'
    const payload = { code: text.join('\n'), language: ext }
    const done = cache.get(keyOf(payload))
    if (done === undefined) void highlight($, payload)
    if (done === undefined || done === 'pending' || done === 'failed') return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const added = rows.filter(r => r.kind === '+').length
    const removed = rows.filter(r => r.kind === '-').length
    const width = String(Math.max(...rows.map(r => r.n))).length
    const shown = e.props.isExpanded ? rows.length : Math.min(rows.length, created ? 10 : 40)
    const header = created
      ? `Wrote ${rows.length} line${rows.length === 1 ? '' : 's'}`
      : `${added > 0 ? `Added ${added} line${added === 1 ? '' : 's'}` : ''}${added > 0 && removed > 0 ? ', ' : ''}${removed > 0 ? `removed ${removed} line${removed === 1 ? '' : 's'}` : ''}`
    const scope = `syntax-cmd:diff:${String(e.props.tool_use_id)}`

    return (
      <Box flexDirection="column" marginLeft={2}>
        <Text dimColor>{header}</Text>
        {rows.slice(0, shown).map((r, n) => {
          if (r.kind === '~') return <Text dimColor>{'  ' + ' '.repeat(width) + ' …'}</Text>
          const bg = r.kind === '+' ? 'diffAdded' : r.kind === '-' ? 'diffRemoved' : undefined
          const runs = done.lines[n] ?? []
          return (
            <Text wrap="wrap">
              <Text dimColor backgroundColor={bg}>{`${String(r.n).padStart(width)} ${created ? '' : `${r.kind} `}`}</Text>
              {runs.length === 0
                ? <Text backgroundColor={bg}> </Text>
                : runs.map(run => (
                    <Text backgroundColor={bg} color={run.fg === null ? undefined : run.fg} bold={run.b} italic={run.i} underline={run.u}>{run.t}</Text>
                  ))}
            </Text>
          )
        })}
        {shown < rows.length ? <Text dimColor>{`  … +${rows.length - shown} lines (ctrl+o to expand)`}</Text> : null}
      </Box>
    )
  }).catch(($, e, next) => { $.ui.toast(`syntax-cmd diff: ${String((e as any)?.message ?? e)}`); return next(e) })

  // fenced code blocks in a question: drawn above the dialog, and taken out of the question. One that does not fit, or
  // that the tokenizer fails on, stays in it as written.
  on('ui.render', { component: 'AskUserQuestion' }, async ($, e, next) => {
    const questions = e.props.questions as Question[]
    if (!questions.some(q => LABELLED_FENCE.test(q.question))) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const drawn = []
    let room = ASK_ROWS
    const asked = questions.map((q, n) => {
      const kept: string[] = []
      for (const p of splitFences(q.question)) {
        if (p.kind === 'md') { kept.push(p.text); continue }
        const payload = { code: p.code, language: p.language }
        const done = cache.get(keyOf(payload))
        if (done === undefined) void highlight($, payload)
        const label = questions.length > 1 && q.header ? 1 : 0
        const rows = rowsOf(p.code) + label
        if (done === undefined || done === 'pending' || done === 'failed' || rows > room) { kept.push(p.raw); continue }
        room -= rows
        if (label) drawn.push(<Text key={`h${n}`} dimColor>{q.header}</Text>)
        done.lines.forEach((runs, i) => drawn.push(
          <Text key={`q${n}:${drawn.length}:${i}`} wrap="wrap">
            {runs.length === 0 ? ' ' : runs.map(r => <Text color={r.fg === null ? undefined : r.fg} bold={r.b} italic={r.i} underline={r.u}>{r.t}</Text>)}
          </Text>,
        ))
      }
      return { ...q, question: kept.join('\n\n') || q.question }
    })
    if (drawn.length === 0) return next(e)
    const dialog = await next({ ...e, props: { ...e.props, questions: asked } })

    return <Box flexDirection="column">{drawn}{dialog}</Box>
  }).catch(($, e, next) => next(e))

  // fenced code blocks in Claude's replies: drawn with the editor theme once tokenized; until then (or if the tokenizer
  // fails) the built-in drawing stands. Every markdown part goes through next(e), so hooks beneath (latex-render's
  // $$ blocks) still see their text.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isSummary || !LABELLED_FENCE.test(e.props.text)) return next(e)
    const parts = splitFences(e.props.text)
    const blocks = parts.filter((p): p is Part & { kind: 'code' } => p.kind === 'code')
    if (blocks.length === 0) return next(e)

    const stateOf = (p: Part & { kind: 'code' }) => cache.get(keyOf({ code: p.code, language: p.language }))
    for (const b of blocks) if (stateOf(b) === undefined) void highlight($, { code: b.code, language: b.language })
    if (blocks.some(b => stateOf(b) === undefined || stateOf(b) === 'pending')) return next(e)

    const ready = mergeFailed(parts, b => stateOf(b) === 'failed')
    if (!ready.some(p => p.kind === 'code')) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const items = []
    for (const [n, p] of ready.entries()) {
      const top = n === 0 ? 0 : 1
      if (p.kind === 'md') {
        const row = await next({ ...e, props: { ...e.props, text: p.text, isFirstOfReply: e.props.isFirstOfReply && n === 0 } })
        items.push(n === 0 ? row : <Box key={`t${n}`} marginTop={top}>{row}</Box>)
        continue
      }
      const done = stateOf(p) as Result
      const scope = `syntax-cmd:md:${String(e.requestId ?? '')}:${n}`
      const code = (
        <Box flexDirection="column">
          {done.lines.map((runs, i) => (
            <Text key={`l${i}`} wrap="wrap" hover={{ scope }}>{renderRuns(Text, runs, options.codeStrength, scope)}</Text>
          ))}
        </Box>
      )
      items.push(n === 0 && e.props.isFirstOfReply
        ? <Box key="b"><Text>⏺ </Text>{code}</Box> // the reply opens on a code block: keep the bullet beside it
        : <Box key={`c${n}`} paddingLeft={2} marginTop={top}>{code}</Box>)
    }
    return <Box flexDirection="column">{items}</Box>
  }).catch(($, e, next) => next(e))
}
