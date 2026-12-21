import { act, render } from '@testing-library/react-native'
import { ActionSheetIOS } from 'react-native'

import { ThemeProvider } from '../theme'
import { Markdown } from './Markdown'
import { AnswerPositionsContext, NO_POSITIONS, ReplyServicesContext, type AnswerPositions, type ReplyServices } from './replyContext'

export const BASE = 'http://mac.local:4310'
export const CWD = '/Users/me/dev/app'

/** A reply's Markdown drawn as the timeline draws it, with the services and positions a test wants. */
export async function renderReply(text: string, reply: Partial<React.ComponentProps<typeof Markdown>> = {}, services: ReplyServices = {}, positions: AnswerPositions = NO_POSITIONS) {
  const tree = (current: ReplyServices) => (
    <ThemeProvider>
      <ReplyServicesContext value={current}>
        <AnswerPositionsContext value={positions}>
          <Markdown text={text} baseUrl={BASE} cwd={CWD} itemId="reply" answerable {...reply} />
        </AnswerPositionsContext>
      </ReplyServicesContext>
    </ThemeProvider>
  )
  const view = render(tree(services))
  await act(async () => undefined)
  /** Draws the same reply with other services, as a new queue or refusal would. */
  const update = async (next: ReplyServices) => {
    view.rerender(tree(next))
    await act(async () => undefined)
  }
  return { ...view, update }
}

/** Spies on the action sheet: `options()` is what the last one offered, `pick(label)` taps one. */
export function actionSheet() {
  const spy = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions')
  spy.mockImplementation(() => undefined)
  const last = () => spy.mock.calls.at(-1)
  return {
    spy,
    title: () => last()?.[0].title,
    options: () => last()?.[0].options.slice(0, -1) ?? [],
    pick: async (label: string) => {
      const call = last()
      if (!call) throw new Error('No action sheet was shown')
      const index = call[0].options.indexOf(label)
      if (index < 0) throw new Error(`"${label}" is not offered: ${call[0].options.join(', ')}`)
      await act(async () => { call[1](index) })
    },
  }
}
