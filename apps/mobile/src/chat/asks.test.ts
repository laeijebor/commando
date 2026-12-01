import type { SessionAsk } from '@commando/protocol'

import { answeredAskKeys, askAnswersMessage, askReplyInsert, keepPicks, pickedAnswer, pickedAnswers, togglePick, type AskPicks } from './asks'

const ask = (key: string, options: string[], extra: Partial<SessionAsk> & { multiple?: boolean } = {}): SessionAsk => ({ key, question: `Which ${key}?`, options, askedAt: 1, ...extra })
const layout = ask('layout', ['Compact', 'Spacious'])
const name = ask('name', ['Atlas', 'Island'])
// A newer daemon marks a multiple-choice ask; the shared type may not know the field yet.
const platforms = ask('platforms', ['iOS', 'Android', 'Web'], { multiple: true })

describe('picking answers in the asks tray', () => {
  it('picks one option per ask, and a second tap on it takes it back', () => {
    let picks: AskPicks = new Map()
    picks = togglePick(picks, layout, 'Compact')
    picks = togglePick(picks, layout, 'Spacious')
    expect(pickedAnswer(layout, picks)).toBe('Spacious')
    picks = togglePick(picks, layout, 'Spacious')
    expect(pickedAnswer(layout, picks)).toBeUndefined()
    expect(picks.size).toBe(0)
  })

  it('collects a multiple-choice ask in option order, joined as the web joins it', () => {
    let picks: AskPicks = new Map()
    picks = togglePick(picks, platforms, 'Web')
    picks = togglePick(picks, platforms, 'iOS')
    expect(pickedAnswer(platforms, picks)).toBe('iOS, Web')
    picks = togglePick(picks, platforms, 'Web')
    expect(pickedAnswer(platforms, picks)).toBe('iOS')
  })

  it('drops a pick when its ask closes or comes back without the option', () => {
    const picks: AskPicks = new Map([['layout', ['Compact']], ['name', ['Atlas']]])
    expect([...keepPicks(picks, [layout, ask('name', ['Island', 'Harbour'])]).keys()]).toEqual(['layout'])
    expect(keepPicks(picks, [layout, name])).toBe(picks)
  })

  it('sends every picked answer as one message closing each ask', () => {
    const picks: AskPicks = new Map([['name', ['Island']], ['layout', ['Compact']]])
    const answers = pickedAnswers([layout, name, platforms], picks)
    expect(askAnswersMessage(answers)).toEqual({
      text: 'Re: Which layout? → Compact\nRe: Which name? → Island',
      options: { answersAsk: ['layout', 'name'] },
    })
    expect(askAnswersMessage(answers.slice(0, 1)).options).toEqual({ answersAsk: 'layout' })
  })
})

describe('replying to an ask in the composer', () => {
  it('carries the answers picked so far above the reply line, and its own pick to start it', () => {
    const insert = askReplyInsert(3, name, [{ ask: layout, answer: 'Compact' }], 'Atlas')
    expect(insert).toEqual({
      id: 3,
      text: 'Re: Which layout? → Compact\nRe: Which name? → Atlas ',
      answersAsk: [{ key: 'layout', prefix: 'Re: Which layout? →' }, { key: 'name', prefix: 'Re: Which name? →' }],
    })
  })

  it('closes only the asks whose line still starts a line of the draft', () => {
    const replying = new Map([['layout', 'Re: Which layout? →'], ['name', 'Re: Which name? →']])
    expect(answeredAskKeys('Re: Which layout? → Compact\r\n  Re: Which name? → Atlas, but shorter', replying)).toEqual(['layout', 'name'])
    expect(answeredAskKeys('Actually, Re: Which name? → never mind\nRe: Which layout? → Compact', replying)).toEqual(['layout'])
    expect(answeredAskKeys('Something else entirely', replying)).toEqual([])
  })
})
