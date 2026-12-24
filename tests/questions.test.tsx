import { expect, test } from 'claude-code/testing'

const CODE = 'let n = 1'
const ask = (...questions: { question: string; header: string }[]) => ({
  plugin: 'syntax-cmd', surface: 'terminal', component: 'AskUserQuestion', requestId: 'q1',
  props: { tool: 'AskUserQuestion', questions: questions.map(q => ({ ...q, multiSelect: false, options: [{ label: 'a', description: '' }, { label: 'b', description: '' }] })) },
}) as const

// the engine beneath: a tokenizer that colours every line, and a hook that records the questions the dialog is given
const engine = (on: any) => {
  const seen: string[][] = []
  on('process.run', async (_: unknown, e: { init?: { stdin?: string } }) => {
    const input = JSON.parse(e.init?.stdin ?? '{}')
    const lines = String(input.code).split('\n').map(t => [{ t, fg: '#c792ea', b: false, i: false, u: false }])
    return { value: { exitCode: 0, stdout: JSON.stringify({ lines, editor: 'vscode', theme: 'x' }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.render', (_: any, e: any, next: any) => {
    seen.push(e.props.questions.map((q: any) => q.question))
    return next(e)
  })
  return seen
}

test('the code of a question is coloured above the dialog and taken out of it', async ($, on) => {
  const seen = engine(on)
  const ui = await $.ui.mount(ask({ header: 'Kept', question: `Which?\n\n\`\`\`heat\n${CODE}\n\`\`\`` }))
  await ui.redraw()
  expect((await ui.findAll({ type: 'Text', text: CODE })).some(found => found.props.color === '#c792ea')).toBe(true)
  expect(seen[seen.length - 1]).toEqual(['Which?'])
  await ui.unmount()
})

test('code too tall for the terminal stays in the question', async ($, on) => {
  const seen = engine(on)
  const question = `Long?\n\n\`\`\`heat\n${Array.from({ length: 13 }, (_, i) => `let a${i} = 1`).join('\n')}\n\`\`\``
  const ui = await $.ui.mount(ask({ header: 'Long', question }))
  await ui.redraw()
  expect(seen[seen.length - 1]).toEqual([question])
  await ui.unmount()
})

test('a question without code is left alone', async ($, on) => {
  const seen = engine(on)
  const ui = await $.ui.mount(ask({ header: 'Plain', question: 'Yes?' }))
  expect(seen).toEqual([['Yes?']])
  await ui.unmount()
})
