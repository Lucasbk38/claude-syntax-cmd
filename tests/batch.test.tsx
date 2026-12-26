import { expect, test } from 'claude-code/testing'

const row = (id: string, command: string) => ({
  plugin: 'syntax-cmd', surface: 'terminal', component: 'ToolUse', requestId: id,
  props: { tool: 'Bash', tool_use_id: id, input: { command }, isRunning: false, isErrored: false, isInterrupted: false, isExpanded: true },
}) as never

test('snippets asked while node runs are coloured in one further run, and each draws its own', async ($, on) => {
  const runs: any[] = []
  const color = (text: string) => ({ editor: 'x', theme: 't', lines: [[{ t: text, fg: '#c792ea', b: false, i: false, u: false }]] })
  on('process.run', (_: any, e: any) => {
    const input = JSON.parse(e.init.stdin)
    runs.push(input)
    const answer = input.items ? { results: input.items.map((one: any) => color(one.command)) } : color(input.command)
    return { value: { exitCode: 0, stdout: JSON.stringify(answer), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const ids = [1, 2, 3, 4, 5, 6]
  const all = await Promise.all(ids.map(n => $.ui.mount(row('t' + n, 'echo ' + n))))
  for (const [i, ui] of all.entries()) {
    await ui.redraw()
    expect((await ui.find({ type: 'Text', text: new RegExp('^echo ' + (i + 1) + '$') }))?.props.color).toBeDefined()
  }
  expect(runs.length).toBeLessThan(ids.length)
  expect(runs.flatMap(r => r.items ?? [r]).map(r => r.command).sort().join()).toBe(ids.map(n => 'echo ' + n).join())
  for (const ui of all) await ui.unmount()
})
