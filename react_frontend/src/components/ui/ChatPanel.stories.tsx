import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import type { ChatBackend } from '../../api/workspace'
import { createFakeChat } from '../../api/fakeChat'
import { isRunning, useChat, type ChatTurn } from '../../lib/chat'
import { ChatPanel, ChatStart } from './ChatPanel'

const turn = (id: string, part: Partial<ChatTurn>): ChatTurn =>
  ({ id, ask: 'Make it stronger', reply: '', status: 'done', changes: [], files: [], ...part })

const meta: Meta<typeof ChatPanel> = {
  title: 'UI/ChatPanel',
  component: ChatPanel,
  parameters: { layout: 'fullscreen' },
  tags: ['autodocs'],
  args: {
    isRunning: false,
    surfaces: ['DiskSimpleSrf.obj'],
    requiredFiles: 1,
    filesLocked: false,
    turns: [],
    onSend: fn(),
    onStop: fn(),
    onFilesAdd: fn(),
    onFileRemove: fn(),
    onNewChat: fn(),
    onDownload: fn(async () => {}),
  },
  render: args => <div style={{ display: 'grid', width: 408, height: 640 }}><ChatPanel {...args} /></div>,
}

export default meta
type Story = StoryObj<typeof ChatPanel>

export const Start: Story = {
  render: ({ isRunning, surfaces, requiredFiles, filesLocked, onSend, onStop, onFilesAdd, onFileRemove }) => (
    <ChatStart {...{ isRunning, surfaces, requiredFiles, filesLocked, onSend, onStop, onFilesAdd, onFileRemove }} error={null} onManual={() => {}} />
  ),
}

export const Empty: Story = {}

export const Building: Story = {
  args: { isRunning: true, filesLocked: true, turns: [turn('1', { status: 'building' })] },
}

export const Failed: Story = {
  args: { turns: [turn('1', { status: 'failed', error: 'The model did not answer within 60 seconds.' })] },
}

export const Hebrew: Story = {
  args: { turns: [turn('1', { ask: 'יותר תאים בציר Y', reply: 'הגדלתי את מספר התאים בציר Y ל-3.', changes: [{ field: 'nt2', from: 1, to: 3 }] })] },
  play: async ({ canvasElement }) => {
    const message = within(canvasElement).getByText('יותר תאים בציר Y')
    await expect(getComputedStyle(message).direction).toBe('rtl')
  },
}

export const OneOfTwoSurfacesRemoved: Story = {
  args: { requiredFiles: 2, surfaces: ['RuledSrf1.obj'] },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: 'Choose both again' })).toBeVisible()
  },
}

export const OldFileThatExpired: Story = {
  args: {
    turns: [turn('1', { ask: 'Export it', reply: 'Your file is ready.', files: [{ download_token: 't', file_type: 'igs', is_current: false }] })],
    onDownload: fn(async () => { throw new Error('404') }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'Download IGS' }))
    await expect(await canvas.findByRole('alert')).toHaveTextContent('build again')
  },
}

const phoneBackend = createFakeChat(20)

const conversationWith = (backend: ChatBackend): Story['render'] => function Conversation(args) {
  const chat = useChat(backend)
  return (
    <div style={{ display: 'grid', width: 408, height: 640 }}>
      <ChatPanel {...args} turns={chat.turns} isRunning={isRunning(chat.turns.at(-1))} onSend={chat.send} onStop={chat.stop} onNewChat={chat.startNew} />
    </div>
  )
}

/** The fake backend: a normal answer, a stopped one, an error and a file. */
export const SampleConversation: Story = {
  render: conversationWith(createFakeChat(40)),
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const say = (text: string) => userEvent.type(canvas.getByRole('textbox', { name: 'Message' }), `${text}{Enter}`)
    const isReady = () => canvas.findByRole('button', { name: 'Send' }, { timeout: 5000 })

    await say('Thin cross tiles')
    await isReady()
    await expect(canvas.getByText('3 settings changed')).toBeVisible()

    await say('A slow answer')
    await userEvent.click(canvas.getByRole('button', { name: 'Stop' }))
    await isReady()
    await expect(canvas.getByText('Stopped.')).toBeVisible()

    await say('Show an error')
    await isReady()
    await expect(canvas.getAllByText(/did not answer/)[0]).toBeVisible()

    await say('Export it')
    await isReady()
    await userEvent.click(canvas.getByRole('button', { name: 'Download OBJ' }))
    await expect(args.onDownload).toHaveBeenCalledOnce()

    await userEvent.click(canvas.getByRole('button', { name: 'New chat' }))
    await expect(canvas.queryByText('Thin cross tiles')).toBeNull()
    await expect(canvas.getByRole('textbox', { name: 'Message' })).toHaveFocus()
  },
}

/** Stop is pressed before the server has named the new conversation. */
export const StopBeforeFirstEvent: Story = {
  render: conversationWith(createFakeChat(500)),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.type(canvas.getByRole('textbox', { name: 'Message' }), 'A slow answer')
    await userEvent.click(canvas.getByRole('button', { name: 'Send' }))
    await userEvent.click(canvas.getByRole('button', { name: 'Stop' }))
    await expect(canvas.getAllByText('Stopping')[0]).toBeVisible()
    await expect(await canvas.findByText('Stopped.', {}, { timeout: 2000 })).toBeVisible()
  },
}

/** The page scrolls here, not the log. The end of a long answer must stay above the message box. */
export const LongAnswerOnPhone: Story = {
  globals: { viewport: { value: 'mobile1' } },
  render: function Phone(args) {
    const chat = useChat(phoneBackend)
    return (
      <div style={{ paddingTop: 500 }}>
        <ChatPanel {...args} turns={chat.turns} isRunning={isRunning(chat.turns.at(-1))} onSend={chat.send} onStop={chat.stop} onNewChat={chat.startNew} />
      </div>
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.type(canvas.getByRole('textbox', { name: 'Message' }), 'A slow answer{Enter}')
    await canvas.findByRole('button', { name: 'Send' }, { timeout: 10000 })
    const answer = canvas.getAllByText(/on purpose/).find(e => e.closest('.chat-log'))!
    const box = canvas.getByRole('textbox', { name: 'Message' })
    await expect(window.innerWidth).toBeLessThan(900)
    await expect(answer.getBoundingClientRect().bottom).toBeLessThan(box.getBoundingClientRect().top)
  },
}
