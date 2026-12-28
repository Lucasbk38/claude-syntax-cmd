import { expect, test } from 'claude-code/testing'

const row = {
  plugin: 'syntax-cmd', surface: 'terminal', component: 'ToolUse', requestId: 't1',
  props: { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' }, isRunning: false, isErrored: false, isInterrupted: false, isExpanded: true },
} as never

for (const [name, hasBun, expected] of [['bun colours when it is there', true, 'bun'], ['node colours when there is no bun', false, 'node']] as const) {
  test(name, async ($, on) => {
    const programs: string[] = []
    on('process.run', (_: any, e: any) => {
      if (e.argv[1] === '--version') {
        if (!hasBun) throw new Error('no such program')

        return { value: { exitCode: 0, stdout: '1.3.0', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
      }
      programs.push(e.argv[0])
      const stdout = JSON.stringify({ editor: 'x', theme: 't', lines: [[{ t: 'ls', fg: '#c792ea', b: false, i: false, u: false }]] })

      return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    on('ui.render', ($: any, e: any) => {
      const { Text } = $.ui.resolve(e)
      return <Text>engine</Text>
    })
    const ui = await $.ui.mount(row)
    await ui.redraw()
    expect((await ui.find({ type: 'Text', text: /^ls$/ }))?.props.color).toBeDefined()
    expect(programs.join()).toBe(expected)
    await ui.unmount()
  })
}
