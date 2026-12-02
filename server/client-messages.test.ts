import { describe, expect, it } from 'vitest'
import {
  MAX_INPUT_BYTES,
  MAX_PASTE_BYTES,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  type SpecialKey,
} from '../shared/protocol.js'
import { PaneResetGate, parseClientMessage } from './client-messages.js'

describe('client message validation', () => {
  it('accepts only the fixed special-key set', () => {
    const keys: SpecialKey[] = [
      'Enter',
      'Backspace',
      'Tab',
      'Escape',
      'Up',
      'Down',
      'Left',
      'Right',
      'Home',
      'End',
      'Insert',
      'Delete',
      'PageUp',
      'PageDown',
      'F1',
      'F2',
      'F3',
      'F4',
      'F5',
      'F6',
      'F7',
      'F8',
      'F9',
      'F10',
      'F11',
      'F12',
      'C-c',
      'C-d',
      'C-z',
      'C-l',
    ]
    for (const key of keys) {
      expect(
        parseClientMessage({
          type: 'key',
          paneId: '%1',
          key,
          requestId: `key-${key}`,
        }).ok,
      ).toBe(true)
    }
    expect(
      parseClientMessage({
        type: 'key',
        paneId: '%1',
        key: 'run-shell',
        requestId: 'key-2',
      }).ok,
    ).toBe(false)
  })

  it('accepts an ask dismissal for an agent or block key only', () => {
    expect(parseClientMessage({ type: 'dismiss_ask', paneId: '%1', key: 'push-1', requestId: 'd1' }))
      .toEqual({ ok: true, message: { type: 'dismiss_ask', paneId: '%1', key: 'push-1', requestId: 'd1' } })
    expect(parseClientMessage({ type: 'dismiss_ask', paneId: '%1', key: 'ui:storage', requestId: 'd2' }).ok).toBe(true)
    for (const invalid of [{ key: 'bad key' }, { key: '' }, { paneId: 'nope' }, { requestId: undefined }]) {
      expect(parseClientMessage({ type: 'dismiss_ask', paneId: '%1', key: 'push-1', requestId: 'd3', ...invalid }).ok).toBe(false)
    }
  })

  it('accepts one bounded paste message and rejects empty, null, and oversized data', () => {
    const data = 'é'.repeat(MAX_PASTE_BYTES / 2)
    expect(
      parseClientMessage({
        type: 'paste',
        paneId: '%1',
        data,
        requestId: 'paste-1',
      }),
    ).toMatchObject({ ok: true, message: { type: 'paste', data } })

    for (const invalidData of ['', 'bad\0paste', `${data}x`]) {
      expect(
        parseClientMessage({
          type: 'paste',
          paneId: '%1',
          data: invalidData,
          requestId: 'paste-invalid',
        }).ok,
      ).toBe(false)
    }
  })

  it('rejects unstable pane ids, null bytes, and oversized literal input', () => {
    expect(
      parseClientMessage({
        type: 'input',
        paneId: '1',
        data: 'hello',
        requestId: 'input-1',
      }).ok,
    ).toBe(false)
    expect(
      parseClientMessage({
        type: 'input',
        paneId: '%1',
        data: 'hello\0world',
        requestId: 'input-2',
      }).ok,
    ).toBe(false)
    expect(
      parseClientMessage({
        type: 'input',
        paneId: '%1',
        data: 'x'.repeat(MAX_INPUT_BYTES + 1),
        requestId: 'input-3',
      }).ok,
    ).toBe(false)
  })

  it('accepts canonical base64 byte input and preserves arbitrary decoded bytes', () => {
    const bytes = Buffer.from([0x00, 0x41, 0x80, 0xff])
    const data = bytes.toString('base64')

    expect(parseClientMessage({
      type: 'input_bytes',
      paneId: '%7',
      data,
      encoding: 'base64',
      requestId: 'bytes-1',
    })).toEqual({
      ok: true,
      message: {
        type: 'input_bytes',
        paneId: '%7',
        data,
        encoding: 'base64',
        requestId: 'bytes-1',
        bytes,
      },
    })
  })

  it('accepts one decoded byte at the lower bound', () => {
    const bytes = Buffer.from([0x00])
    expect(parseClientMessage({
      type: 'input_bytes',
      paneId: '%7',
      data: bytes.toString('base64'),
      encoding: 'base64',
      requestId: 'bytes-min',
    })).toMatchObject({
      ok: true,
      message: { bytes },
    })
  })

  it('enforces the decoded byte input bound', () => {
    const maximum = Buffer.alloc(MAX_INPUT_BYTES, 0xff).toString('base64')
    const oversized = Buffer.alloc(MAX_INPUT_BYTES + 1, 0xff).toString('base64')

    expect(parseClientMessage({
      type: 'input_bytes',
      paneId: '%1',
      data: maximum,
      encoding: 'base64',
      requestId: 'bytes-max',
    }).ok).toBe(true)
    expect(parseClientMessage({
      type: 'input_bytes',
      paneId: '%1',
      data: oversized,
      encoding: 'base64',
      requestId: 'bytes-oversized',
    }).ok).toBe(false)
  })

  it('rejects empty, malformed, noncanonical, and incorrectly encoded byte input', () => {
    for (const [data, encoding] of [
      ['', 'base64'],
      ['T Q==', 'base64'],
      ['_w==', 'base64'],
      ['TQ', 'base64'],
      ['TQ=', 'base64'],
      ['TQ===', 'base64'],
      ['=TQ=', 'base64'],
      ['T!Q=', 'base64'],
      ['TR==', 'base64'],
      ['TWF=', 'base64'],
      ['TQ==', 'BASE64'],
    ]) {
      expect(parseClientMessage({
        type: 'input_bytes',
        paneId: '%1',
        data,
        encoding,
        requestId: 'bytes-invalid',
      }).ok).toBe(false)
    }
  })

  it('validates correlated pane reset requests', () => {
    expect(parseClientMessage({
      type: 'request_pane_reset',
      paneId: '%7',
      requestId: 'reset-1',
    })).toEqual({
      ok: true,
      message: { type: 'request_pane_reset', paneId: '%7', requestId: 'reset-1' },
    })
    expect(parseClientMessage({
      type: 'request_pane_reset',
      paneId: '7',
      requestId: 'reset-2',
    }).ok).toBe(false)
    expect(parseClientMessage({
      type: 'request_pane_reset',
      paneId: '%7',
      requestId: '',
    }).ok).toBe(false)
  })

  it('correlates workspace loads with a validated request id', () => {
    expect(
      parseClientMessage({
        type: 'load_workspace',
        sessionId: '$1',
        requestId: 'load-1',
      }),
    ).toMatchObject({
      ok: true,
      message: { sessionId: '$1', requestId: 'load-1' },
    })
    expect(
      parseClientMessage({ type: 'load_workspace', sessionId: '$1' }).ok,
    ).toBe(false)
  })

  it('accepts bounded pane resize leases and correlated releases', () => {
    expect(parseClientMessage({
      type: 'resize_pane',
      paneId: '%7',
      cols: 120,
      rows: 40,
      requestId: 'resize-1',
    })).toMatchObject({
      ok: true,
      message: { paneId: '%7', cols: 120, rows: 40 },
    })
    expect(parseClientMessage({
      type: 'release_resize',
      paneId: '%7',
      requestId: 'resize-release-1',
    })).toMatchObject({ ok: true, message: { paneId: '%7' } })

    for (const [cols, rows] of [
      [MIN_TERMINAL_COLS - 1, 40],
      [MAX_TERMINAL_COLS + 1, 40],
      [120, MIN_TERMINAL_ROWS - 1],
      [120, MAX_TERMINAL_ROWS + 1],
      [120.5, 40],
    ]) {
      expect(parseClientMessage({
        type: 'resize_pane',
        paneId: '%7',
        cols,
        rows,
        requestId: 'resize-invalid',
      }).ok).toBe(false)
    }
  })

  it('validates window layout specs', () => {
    const spec = {
      kind: 'split',
      direction: 'row',
      children: [
        { kind: 'pane', paneId: '%3', cols: 80, rows: 24 },
        {
          kind: 'split',
          direction: 'column',
          children: [
            { kind: 'pane', paneId: '%4', cols: 80, rows: 12 },
            { kind: 'pane', paneId: '%5', cols: 80, rows: 11 },
          ],
        },
      ],
    }
    for (const type of ['apply_window_layout', 'set_window_layout'] as const) {
      expect(parseClientMessage({
        type,
        windowId: '@2',
        spec,
        requestId: 'layout-1',
      })).toMatchObject({
        ok: true,
        message: { type, windowId: '@2', spec },
      })
    }

    const invalidSpecs: unknown[] = [
      { kind: 'pane', paneId: 'nope', cols: 80, rows: 24 },
      { kind: 'pane', paneId: '%1', cols: 0, rows: 24 },
      { kind: 'split', direction: 'row', children: [] },
      {
        kind: 'split',
        direction: 'row',
        children: [{ kind: 'pane', paneId: '%1', cols: 80, rows: 24 }],
      },
      {
        kind: 'split',
        direction: 'diagonal',
        children: [
          { kind: 'pane', paneId: '%1', cols: 80, rows: 24 },
          { kind: 'pane', paneId: '%2', cols: 80, rows: 24 },
        ],
      },
      {
        kind: 'split',
        direction: 'row',
        children: [
          { kind: 'pane', paneId: '%1', cols: 80, rows: 24 },
          { kind: 'pane', paneId: '%1', cols: 80, rows: 24 },
        ],
      },
    ]
    for (const invalid of invalidSpecs) {
      expect(parseClientMessage({
        type: 'apply_window_layout',
        windowId: '@2',
        spec: invalid,
        requestId: 'layout-invalid',
      }).ok).toBe(false)
    }
    expect(parseClientMessage({
      type: 'release_all_resizes',
      requestId: 'layout-release-1',
    }).ok).toBe(true)
  })
})

describe('mark_panes_seen messages', () => {
  it('accepts unique pane ids and rejects anything else', () => {
    expect(parseClientMessage({ type: 'mark_panes_seen', paneIds: ['%1', '%1', '%2'] })).toEqual({
      ok: true,
      message: { type: 'mark_panes_seen', paneIds: ['%1', '%2'] },
    })
    expect(parseClientMessage({ type: 'mark_panes_seen', paneIds: ['$1'] })).toMatchObject({ ok: false })
    expect(parseClientMessage({ type: 'mark_panes_seen' })).toMatchObject({ ok: false })
  })
})

describe('subscribe messages', () => {
  it('defaults statusPaneIds to an empty list and dedupes both sets', () => {
    expect(parseClientMessage({ type: 'subscribe', paneIds: ['%1', '%1'] })).toEqual({
      ok: true,
      message: { type: 'subscribe', paneIds: ['%1'], statusPaneIds: [] },
    })
    expect(
      parseClientMessage({
        type: 'subscribe',
        paneIds: ['%1'],
        statusPaneIds: ['%2', '%2', '%3'],
      }),
    ).toEqual({
      ok: true,
      message: { type: 'subscribe', paneIds: ['%1'], statusPaneIds: ['%2', '%3'] },
    })
  })

  it('rejects malformed statusPaneIds', () => {
    expect(
      parseClientMessage({ type: 'subscribe', paneIds: [], statusPaneIds: ['nope'] }).ok,
    ).toBe(false)
    expect(
      parseClientMessage({ type: 'subscribe', paneIds: [], statusPaneIds: 'x' }).ok,
    ).toBe(false)
  })
})

describe('interaction answer messages', () => {
  it('accepts an opt-in and an opt-out interaction watch', () => {
    expect(parseClientMessage({
      type: 'watch_interactions',
      enabled: true,
      requestId: 'watch-1',
    })).toEqual({
      ok: true,
      message: { type: 'watch_interactions', enabled: true, requestId: 'watch-1' },
    })
    expect(parseClientMessage({
      type: 'watch_interactions',
      enabled: false,
      requestId: 'watch-1',
    })).toEqual({
      ok: true,
      message: { type: 'watch_interactions', enabled: false, requestId: 'watch-1' },
    })
  })

  it('rejects an interaction watch without a boolean or a request id', () => {
    expect(parseClientMessage({
      type: 'watch_interactions',
      enabled: 'yes',
      requestId: 'watch-1',
    })).toEqual({
      ok: false,
      error: 'Invalid interaction watch request',
      requestId: 'watch-1',
    })
    expect(parseClientMessage({ type: 'watch_interactions', enabled: true }).ok).toBe(false)
  })

  it('accepts permission and question answers', () => {
    expect(parseClientMessage({
      type: 'answer_agent_request',
      paneId: '%12',
      interactionId: 'permission-1',
      answer: { action: 'allow_once' },
      requestId: 'answer-1',
    })).toEqual({
      ok: true,
      message: {
        type: 'answer_agent_request',
        paneId: '%12',
        interactionId: 'permission-1',
        answer: { action: 'allow_once' },
        requestId: 'answer-1',
      },
    })
    expect(parseClientMessage({
      type: 'answer_agent_request',
      paneId: '%12',
      interactionId: 'question-1',
      answer: { action: 'answer', answers: [['macOS', 'iOS']] },
      requestId: 'answer-2',
    })).toEqual({
      ok: true,
      message: {
        type: 'answer_agent_request',
        paneId: '%12',
        interactionId: 'question-1',
        answer: { action: 'answer', answers: [['macOS', 'iOS']] },
        requestId: 'answer-2',
      },
    })
    expect(parseClientMessage({
      type: 'answer_agent_request',
      paneId: '%12',
      interactionId: 'question-1',
      answer: { action: 'reject' },
      requestId: 'answer-3',
    }).ok).toBe(true)
  })

  it('rejects unknown actions, malformed pane ids, and missing ids', () => {
    for (const message of [
      { paneId: '%12', interactionId: 'permission-1', answer: { action: 'maybe' } },
      { paneId: '12', interactionId: 'permission-1', answer: { action: 'deny' } },
      { paneId: '%12', interactionId: '', answer: { action: 'deny' } },
      { paneId: '%12', interactionId: 'permission-1', answer: 'deny' },
      { paneId: '%12', interactionId: 'permission-1' },
    ]) {
      expect(parseClientMessage({
        type: 'answer_agent_request',
        requestId: 'answer-1',
        ...message,
      })).toEqual({
        ok: false,
        error: 'Invalid agent request answer',
        requestId: 'answer-1',
      })
    }
    expect(parseClientMessage({
      type: 'answer_agent_request',
      paneId: '%12',
      interactionId: 'permission-1',
      answer: { action: 'deny' },
    }).ok).toBe(false)
  })

  it('rejects oversized interaction ids and answer payloads', () => {
    const base = {
      type: 'answer_agent_request',
      paneId: '%12',
      requestId: 'answer-1',
    }
    expect(parseClientMessage({
      ...base,
      interactionId: 'x'.repeat(200),
      answer: { action: 'deny' },
    }).ok).toBe(true)
    expect(parseClientMessage({
      ...base,
      interactionId: 'x'.repeat(201),
      answer: { action: 'deny' },
    }).ok).toBe(false)
    expect(parseClientMessage({
      ...base,
      interactionId: 'question-1',
      answer: { action: 'answer', answers: [Array.from({ length: 12 }, () => 'ok')] },
    }).ok).toBe(true)
    expect(parseClientMessage({
      ...base,
      interactionId: 'question-1',
      answer: { action: 'answer', answers: [Array.from({ length: 13 }, () => 'ok')] },
    }).ok).toBe(false)
    expect(parseClientMessage({
      ...base,
      interactionId: 'question-1',
      answer: { action: 'answer', answers: Array.from({ length: 9 }, () => ['ok']) },
    }).ok).toBe(false)
    expect(parseClientMessage({
      ...base,
      interactionId: 'question-1',
      answer: { action: 'answer', answers: [['x'.repeat(300)]] },
    }).ok).toBe(true)
    expect(parseClientMessage({
      ...base,
      interactionId: 'question-1',
      answer: { action: 'answer', answers: [['x'.repeat(301)]] },
    }).ok).toBe(false)
    expect(parseClientMessage({
      ...base,
      interactionId: 'question-1',
      answer: { action: 'answer', answers: [['']] },
    }).ok).toBe(false)
  })
})

describe('pane reset limiting', () => {
  it('coalesces pending resets without consuming the bounded reset quota', () => {
    let now = 0
    const gate = new PaneResetGate(() => now)

    expect(gate.decide('%1', true)).toBe('coalesce')
    expect(gate.decide('%1', true)).toBe('coalesce')
    expect(gate.decide('%1', false)).toBe('allow')
    expect(gate.decide('%1', false)).toBe('allow')
    expect(gate.decide('%1', false)).toBe('rate_limited')

    now = 1_999
    expect(gate.decide('%1', false)).toBe('rate_limited')
    now = 2_000
    expect(gate.decide('%1', false)).toBe('allow')
  })

  it('tracks quota independently for each pane', () => {
    const gate = new PaneResetGate(() => 0)

    expect(gate.decide('%1', false)).toBe('allow')
    expect(gate.decide('%1', false)).toBe('allow')
    expect(gate.decide('%1', false)).toBe('rate_limited')
    expect(gate.decide('%2', false)).toBe('allow')
    expect(gate.decide('%2', false)).toBe('allow')
    expect(gate.decide('%2', false)).toBe('rate_limited')
  })

  it('forgets limiter state when a pane leaves the subscription', () => {
    const gate = new PaneResetGate(() => 0)

    expect(gate.decide('%1', false)).toBe('allow')
    expect(gate.decide('%1', false)).toBe('allow')
    expect(gate.decide('%1', false)).toBe('rate_limited')

    gate.forget('%1')

    expect(gate.decide('%1', false)).toBe('allow')
  })
})

describe('usage messages', () => {
  it('parses usage watch requests', () => {
    expect(parseClientMessage({ type: 'watch_usage', enabled: true, requestId: 'r1' })).toEqual({
      ok: true,
      message: { type: 'watch_usage', enabled: true, requestId: 'r1' },
    })
    expect(parseClientMessage({ type: 'watch_usage', enabled: false, requestId: 'r2' })).toEqual({
      ok: true,
      message: { type: 'watch_usage', enabled: false, requestId: 'r2' },
    })
  })

  it('rejects usage watch requests without a boolean flag or request id', () => {
    expect(parseClientMessage({ type: 'watch_usage', enabled: 'yes', requestId: 'r1' })).toEqual({
      ok: false,
      error: 'Invalid usage watch request',
      requestId: 'r1',
    })
    expect(parseClientMessage({ type: 'watch_usage', requestId: 'r1' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'watch_usage', enabled: true }).ok).toBe(false)
    expect(parseClientMessage({ type: 'watch_usage', enabled: true, requestId: 'no spaces' }).ok).toBe(false)
  })

  it('parses usage refresh requests and rejects malformed ids', () => {
    expect(parseClientMessage({ type: 'refresh_usage', requestId: 'r3' })).toEqual({
      ok: true,
      message: { type: 'refresh_usage', requestId: 'r3' },
    })
    expect(parseClientMessage({ type: 'refresh_usage' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'refresh_usage', requestId: 42 }).ok).toBe(false)
  })
  it('accepts agent resume retries for one target or all failed resumes', () => {
    const targetId = '11111111-1111-4111-8111-111111111111'
    expect(parseClientMessage({ type: 'retry_agent_resume', targetId, requestId: 'retry-1' })).toEqual({
      ok: true,
      message: { type: 'retry_agent_resume', targetId, requestId: 'retry-1' },
    })
    expect(parseClientMessage({ type: 'retry_agent_resume', requestId: 'retry-2' })).toEqual({
      ok: true,
      message: { type: 'retry_agent_resume', requestId: 'retry-2' },
    })
    expect(parseClientMessage({ type: 'retry_agent_resume', targetId: '%1', requestId: 'retry-3' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'retry_agent_resume', targetId }).ok).toBe(false)
  })
})

describe('chat pane messages', () => {
  it('accepts sends, interrupts and answers for a pane', () => {
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: 'hello', requestId: 'r1' }))
      .toEqual({ ok: true, message: { type: 'chat_send', paneId: '%4', text: 'hello', requestId: 'r1' } })
    expect(parseClientMessage({ type: 'chat_interrupt', paneId: '%4', requestId: 'r2' }))
      .toEqual({ ok: true, message: { type: 'chat_interrupt', paneId: '%4', requestId: 'r2' } })
    expect(parseClientMessage({ type: 'chat_restart', paneId: '%4', requestId: 'r4' }))
      .toEqual({ ok: true, message: { type: 'chat_restart', paneId: '%4', requestId: 'r4' } })
    expect(parseClientMessage({ type: 'chat_answer', paneId: '%4', chatRequestId: 'abc', answer: { kind: 'approval', decision: 'deny', message: 'no' }, requestId: 'r3' }))
      .toEqual({ ok: true, message: { type: 'chat_answer', paneId: '%4', chatRequestId: 'abc', answer: { kind: 'approval', decision: 'deny', message: 'no' }, requestId: 'r3' } })
  })

  it('accepts picker changes and rejects unknown values', () => {
    expect(parseClientMessage({ type: 'chat_configure', paneId: '%4', settings: { model: 'sonnet', permissionMode: 'plan' }, requestId: 'r5' }))
      .toEqual({ ok: true, message: { type: 'chat_configure', paneId: '%4', settings: { model: 'sonnet', permissionMode: 'plan' }, requestId: 'r5' } })
    expect(parseClientMessage({ type: 'chat_configure', paneId: '%4', settings: { effort: 'ludicrous' }, requestId: 'r5' })).toMatchObject({ ok: false, error: 'Invalid chat settings', requestId: 'r5' })
    expect(parseClientMessage({ type: 'chat_configure', paneId: '%4', settings: {}, requestId: 'r5' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_configure', paneId: '%4', settings: { model: 'x; rm -rf /' }, requestId: 'r5' }).ok).toBe(false)
  })

  it('accepts switches to Claude Code with their draft, returns and taken drafts', () => {
    const image = { id: `${'b'.repeat(64)}.png`, name: 'shot.png' }
    expect(parseClientMessage({ type: 'chat_switch', paneId: '%4', action: 'after_turn', draft: { text: 'half', images: [image] }, requestId: 'r6' }))
      .toEqual({ ok: true, message: { type: 'chat_switch', paneId: '%4', action: 'after_turn', draft: { text: 'half', images: [image] }, requestId: 'r6' } })
    expect(parseClientMessage({ type: 'chat_switch', paneId: '%4', action: 'cancel', requestId: 'r6' }))
      .toEqual({ ok: true, message: { type: 'chat_switch', paneId: '%4', action: 'cancel', requestId: 'r6' } })
    expect(parseClientMessage({ type: 'chat_switch', paneId: '%4', action: 'later', requestId: 'r6' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_switch', paneId: '%4', action: 'now', draft: { text: 'x', images: [{ id: '../etc' }] }, requestId: 'r6' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_return', paneId: '%4', requestId: 'r7' }))
      .toEqual({ ok: true, message: { type: 'chat_return', paneId: '%4', requestId: 'r7' } })
    expect(parseClientMessage({ type: 'chat_carry_taken', paneId: '%4', carryId: 'c1', requestId: 'r8' }))
      .toEqual({ ok: true, message: { type: 'chat_carry_taken', paneId: '%4', carryId: 'c1', requestId: 'r8' } })
    expect(parseClientMessage({ type: 'chat_carry_taken', paneId: '%4', carryId: '', requestId: 'r8' }).ok).toBe(false)
  })

  it('rejects blank sends, bad panes and malformed answers', () => {
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: '   ', requestId: 'r1' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_send', paneId: '4', text: 'hi', requestId: 'r1' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_answer', paneId: '%4', chatRequestId: 'abc', answer: { kind: 'approval', decision: 'maybe' }, requestId: 'r3' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_answer', paneId: '%4', chatRequestId: 'abc', answer: { kind: 'question', answers: { q: 1 } }, requestId: 'r3' }).ok).toBe(false)
  })

  it('accepts image refs on a send, alone or with text, and file searches', () => {
    const id = `${'f'.repeat(64)}.webp`
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: '', images: [{ id, name: 'drop.webp' }], requestId: 'r6' }))
      .toEqual({ ok: true, message: { type: 'chat_send', paneId: '%4', text: '', images: [{ id, name: 'drop.webp' }], requestId: 'r6' } })
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: 'hi', images: [{ id: 'nope' }], requestId: 'r6' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: 'hi', images: Array.from({ length: 11 }, () => ({ id })), requestId: 'r6' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_file_search', paneId: '%4', query: 'src/', requestId: 'r7' }))
      .toEqual({ ok: true, message: { type: 'chat_file_search', paneId: '%4', query: 'src/', requestId: 'r7' } })
    expect(parseClientMessage({ type: 'chat_file_search', paneId: '%4', query: 'x'.repeat(513), requestId: 'r7' }).ok).toBe(false)
  })

  it('validates external agent stop messages through the client parser', () => {
    const message = { type: 'chat_external_stop', paneId: '%1', runId: 'external-00000000-0000-4000-8000-000000000001', requestId: 'stop-1' }
    expect(parseClientMessage({ ...message, extra: 'ignored' })).toEqual({ ok: true, message })
    for (const bad of [{ paneId: '%1;kill' }, { paneId: '1' }, { runId: '50' }, { runId: null }, { requestId: '' }, { requestId: 'bad id' }]) {
      expect(parseClientMessage({ ...message, ...bad })).toMatchObject({ ok: false, error: 'Invalid external agent stop request' })
    }
    expect(parseClientMessage({ ...message, runId: '50' })).toMatchObject({ ok: false, requestId: 'stop-1' })
  })

  it('accepts queue, steer, relay, plan-mode and subagent messages, and rejects malformed ones', () => {
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: 'later', delivery: 'queue', requestId: 'r1' }))
      .toEqual({ ok: true, message: { type: 'chat_send', paneId: '%4', text: 'later', delivery: 'queue', requestId: 'r1' } })
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: 'go', permissionMode: 'acceptEdits', requestId: 'r1' }))
      .toMatchObject({ ok: true, message: { permissionMode: 'acceptEdits' } })
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: 'MANGO', relayTo: { agentId: 'a711', label: 'fruit "waiter"\n' }, requestId: 'r1' }))
      .toMatchObject({ ok: true, message: { relayTo: { agentId: 'a711', label: 'fruit  waiter  ' } } })
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: 'x', delivery: 'later', requestId: 'r1' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_send', paneId: '%4', text: 'x', relayTo: { agentId: 'a b', label: 'w' }, requestId: 'r1' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_queue', paneId: '%4', action: 'edit', id: 'queued-1', text: 'fixed', requestId: 'r2' }))
      .toEqual({ ok: true, message: { type: 'chat_queue', paneId: '%4', requestId: 'r2', action: 'edit', id: 'queued-1', text: 'fixed' } })
    expect(parseClientMessage({ type: 'chat_queue', paneId: '%4', action: 'edit', id: 'queued-1', text: '  ', requestId: 'r2' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_queue', paneId: '%4', action: 'send', id: 'queued-1', requestId: 'r2' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_task', paneId: '%4', action: 'stop', agentId: 'a711', toolUseId: 'toolu_1', requestId: 'r3' }))
      .toEqual({ ok: true, message: { type: 'chat_task', paneId: '%4', action: 'stop', agentId: 'a711', toolUseId: 'toolu_1', requestId: 'r3' } })
    expect(parseClientMessage({ type: 'chat_task', paneId: '%4', action: 'kill', agentId: 'a711', toolUseId: 'toolu_1', requestId: 'r3' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_subagent_transcript', paneId: '%4', agentId: 'a711', requestId: 'r4' }))
      .toEqual({ ok: true, message: { type: 'chat_subagent_transcript', paneId: '%4', agentId: 'a711', requestId: 'r4' } })
    expect(parseClientMessage({ type: 'chat_subagent_transcript', paneId: '%4', agentId: '../x', requestId: 'r4' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_mcp', paneId: '%4', request: { action: 'reconnect', server: 'linear' }, requestId: 'r6' }))
      .toEqual({ ok: true, message: { type: 'chat_mcp', paneId: '%4', request: { action: 'reconnect', server: 'linear' }, requestId: 'r6' } })
    expect(parseClientMessage({ type: 'chat_mcp', paneId: '%4', request: { action: 'status' }, requestId: 'r6' }).ok).toBe(true)
    expect(parseClientMessage({ type: 'chat_mcp', paneId: '%4', request: { action: 'remove', server: 'linear' }, requestId: 'r6' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_mcp', paneId: '%4', request: { action: 'reconnect' }, requestId: 'r6' }).ok).toBe(false)
    expect(parseClientMessage({ type: 'chat_interrupt', paneId: '%4', dropQueued: ['queued-1'], requestId: 'r5' }))
      .toEqual({ ok: true, message: { type: 'chat_interrupt', paneId: '%4', dropQueued: ['queued-1'], requestId: 'r5' } })
    expect(parseClientMessage({ type: 'chat_interrupt', paneId: '%4', dropQueued: 'queued-1', requestId: 'r5' }).ok).toBe(false)
  })
})

describe('tiles_on_screen messages', () => {
  it('accepts up to the tile limit of tile ids, deduplicated', () => {
    expect(parseClientMessage({ type: 'tiles_on_screen', tileIds: ['w-1', 'w-1', 'w-2'] })).toEqual({
      ok: true,
      message: { type: 'tiles_on_screen', tileIds: ['w-1', 'w-2'] },
    })
    expect(parseClientMessage({ type: 'tiles_on_screen', tileIds: [] })).toMatchObject({ ok: true })
  })

  it('rejects malformed or too many ids', () => {
    expect(parseClientMessage({ type: 'tiles_on_screen', tileIds: ['../x'] })).toMatchObject({ ok: false })
    expect(parseClientMessage({ type: 'tiles_on_screen', tileIds: [1] })).toMatchObject({ ok: false })
    expect(parseClientMessage({ type: 'tiles_on_screen', tileIds: Array.from({ length: 65 }, (_, i) => `w-${i}`) })).toMatchObject({ ok: false })
    expect(parseClientMessage({ type: 'tiles_on_screen' })).toMatchObject({ ok: false })
  })
})
