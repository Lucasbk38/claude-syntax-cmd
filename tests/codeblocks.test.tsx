import { expect, test } from 'claude-code/testing'

// real tokenize.mjs output for HEAT (One Dark Modern, heat grammar)
const TOKENS = {"editor":"vscode","theme":"One Dark Modern","themeSource":"installed VS Code theme","language":"heat","lines":[[{"t":"func","fg":"#c792ea","b":false,"i":false,"u":false},{"t":" ","fg":null,"b":false,"i":false,"u":false},{"t":"greet","fg":"#61afef","b":false,"i":false,"u":false},{"t":"(","fg":null,"b":false,"i":false,"u":false},{"t":"name","fg":"#db7079","b":false,"i":true,"u":false},{"t":":","fg":"#56b6c2","b":false,"i":false,"u":false},{"t":" ","fg":null,"b":false,"i":false,"u":false},{"t":"String","fg":"#dbb979","b":false,"i":false,"u":false},{"t":") ","fg":null,"b":false,"i":false,"u":false},{"t":"->","fg":"#56b6c2","b":false,"i":false,"u":false},{"t":" ","fg":null,"b":false,"i":false,"u":false},{"t":"String","fg":"#dbb979","b":false,"i":false,"u":false},{"t":" {","fg":null,"b":false,"i":false,"u":false}],[{"t":"    ","fg":null,"b":false,"i":false,"u":false},{"t":"return","fg":"#c792ea","b":false,"i":false,"u":false},{"t":" ","fg":null,"b":false,"i":false,"u":false},{"t":"\"hi \"","fg":"#92d69e","b":false,"i":false,"u":false},{"t":" ","fg":null,"b":false,"i":false,"u":false},{"t":"+","fg":"#56b6c2","b":false,"i":false,"u":false},{"t":" ","fg":null,"b":false,"i":false,"u":false},{"t":"name","fg":"#db7079","b":false,"i":false,"u":false}],[{"t":"}","fg":null,"b":false,"i":false,"u":false}]]}
const HEAT = 'func greet(name: String) -> String {\n    return "hi " + name\n}'

const message = (text: string, extra: Record<string, unknown> = {}, surface: 'terminal' | 'desktop' = 'terminal') => ({
  plugin: 'syntax-cmd',
  surface,
  component: 'AssistantMessage',
  requestId: 'm1',
  props: { text, isFirstOfReply: true, ...extra },
}) as const

// the engine beneath: the tokenizer (fails for language "zzz") and the built-in row, which echoes and records its text
const engine = (on: any, gate?: Promise<void>) => {
  const seen: { text: string; isFirstOfReply: boolean }[] = []
  on('process.run', async (_: unknown, e: { init?: { stdin?: string } }) => {
    if (gate) await gate
    const input = JSON.parse(e.init?.stdin ?? '{}')
    return { value: input.language === 'zzz'
      ? { exitCode: 1, stdout: '', stderr: 'no grammar', isStdoutTruncated: false, isStderrTruncated: false }
      : { exitCode: 0, stdout: JSON.stringify({ ...TOKENS, language: input.language }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.render', ($: any, e: any) => {
    seen.push({ text: e.props.text, isFirstOfReply: e.props.isFirstOfReply })
    const { Text } = $.ui.resolve(e)
    return <Text>engine: {e.props.text}</Text>
  })
  return seen
}

const fence = (lang: string, code = HEAT) => '```' + lang + '\n' + code + '\n```'

test('a heat block is drawn with theme colours once tokenized, the prose around it by the engine', async ($, on) => {
  const seen = engine(on)
  const ui = await $.ui.mount(message(`Here is the function:\n\n${fence('heat')}\n\nand the maths:\n\n$$x^2 + y^2$$`))
  // tokens arrive, the plugin invalidates, the row is drawn again from the cache
  await ui.redraw()
  const kw = await ui.find({ type: 'Text', text: /^func$/ })
  expect(kw?.props.color).toBe('#c792ea')
  expect((await ui.find({ type: 'Text', text: /^String$/ }))?.props.color).toBe('#dbb979')
  // the markdown parts went through next(e), the $$ part on its own and without the bullet
  expect(await ui.find({ type: 'Text', text: 'engine: Here is the function:' })).toBeDefined()
  const maths = seen.filter(s => s.text === 'and the maths:\n\n$$x^2 + y^2$$')
  expect(maths.length).toBeGreaterThan(0)
  expect(maths.every(s => s.isFirstOfReply === false)).toBe(true)
  expect(seen.some(s => s.text === 'Here is the function:' && s.isFirstOfReply)).toBe(true)
  // the fence itself never reaches the engine once highlighted
  expect(await ui.find({ type: 'Text', text: /engine: .*```heat/s })).toBeUndefined()
  await ui.unmount()
})

test('while tokens are pending the built-in row draws the whole reply', async ($, on) => {
  let release: () => void = () => {}
  const seen = engine(on, new Promise<void>(r => { release = r }))
  const text = `Pending:\n\n${fence('heat', 'let pending = 1')}`
  const ui = await $.ui.mount(message(text))
  expect(seen[0]?.text).toBe(text)
  expect(await ui.find({ type: 'Text', text: `engine: ${text}` })).toBeDefined()
  release()
  await ui.unmount()
})

test('a block the tokenizer fails on goes back to the built-in drawing; the other stays highlighted', async ($, on) => {
  const seen = engine(on)
  const ui = await $.ui.mount(message(`A:\n\n${fence('zzz', 'weird stuff')}\n\nB:\n\n${fence('heat')}`))
  await ui.redraw()
  expect(seen.some(s => s.text === 'A:\n\n```zzz\nweird stuff\n```\n\nB:' && s.isFirstOfReply)).toBe(true)
  expect((await ui.find({ type: 'Text', text: /^func$/ }))?.props.color).toBe('#c792ea')
  await ui.unmount()
})

test('a reply that opens on a code block keeps its bullet', async ($, on) => {
  engine(on)
  const ui = await $.ui.mount(message(`${fence('heat')}\n\nThat is all.`))
  await ui.redraw()
  expect(await ui.find({ type: 'Text', text: /^⏺ $/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^func$/ }))?.props.color).toBe('#c792ea')
  await ui.unmount()
})

test('bare and unclosed fences, other surfaces and summaries are left to the engine', async ($, on) => {
  const seen = engine(on)
  for (const [text, extra, surface] of [
    [`plain\n\n${fence('')}`, {}, 'terminal'],
    ['open\n\n```heat\nfunc f() {', {}, 'terminal'],
    [fence('heat'), {}, 'desktop'],
    [fence('heat'), { isSummary: true }, 'terminal'],
    ['1. Run it:\n   ```heat\n   func f() {}\n   ```\n2. Then check.', {}, 'terminal'],
  ] as const) {
    const ui = await $.ui.mount(message(text, extra, surface))
    await ui.redraw()
    expect(await ui.find({ type: 'Text', text: `engine: ${text}` })).toBeDefined()
    await ui.unmount()
  }
  expect(seen.length).toBeGreaterThan(0)
})

test('a new file written by Write is drawn with theme colours (its patch is empty)', async ($, on) => {
  engine(on)
  const ui = await $.ui.mount({
    plugin: 'syntax-cmd',
    surface: 'terminal',
    component: 'ToolResult',
    requestId: 't1',
    props: { tool: 'Write', tool_use_id: 't1', isErrored: false, isExpanded: false, output: { type: 'create', filePath: '/tmp/a.ht', content: `${HEAT}\n`, structuredPatch: [] } },
  } as never)
  await ui.redraw()
  expect((await ui.find({ type: 'Text', text: /^func$/ }))?.props.color).toBe('#c792ea')
  expect(await ui.find({ type: 'Text', text: 'Wrote 3 lines' })).toBeDefined()
  await ui.unmount()
})
