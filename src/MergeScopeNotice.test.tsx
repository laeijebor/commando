// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MergeScopeNotice } from './MergeScopeNotice'

const fix = 'gh auth refresh -h github.com -s workflow'
const classes = { errorClassName: 'error', warningClassName: 'warning' }

afterEach(cleanup)

describe('MergeScopeNotice', () => {
  it('warns before a merge when the gh token lacks the workflow scope, and copies the fix', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    render(<MergeScopeNotice api={{ missingMergeScopes: async () => ['workflow'] }} error="" {...classes} />)
    expect(await screen.findByText(/has no/)).toHaveProperty('className', 'warning')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy fix' })) })
    expect(writeText).toHaveBeenCalledWith(fix)
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy()
  })

  it('stays quiet when nothing is known to be missing', async () => {
    const missingMergeScopes = vi.fn(async () => [])
    const { container } = render(<MergeScopeNotice api={{ missingMergeScopes }} error="" {...classes} />)
    await act(async () => undefined)
    expect(missingMergeScopes).toHaveBeenCalled()
    expect(container.textContent).toBe('')
  })

  it('shows a merge error, with the fix only when the error names it', async () => {
    const api = { missingMergeScopes: async () => ['workflow'] }
    const { rerender } = render(<MergeScopeNotice api={api} error={`Run \`${fix}\` on the daemon host`} {...classes} />)
    await act(async () => undefined)
    expect(screen.getByRole('alert').className).toBe('error')
    expect(screen.getByRole('button', { name: 'Copy fix' })).toBeTruthy()
    expect(screen.queryByText(/has no/)).toBeNull()
    rerender(<MergeScopeNotice api={api} error="Required checks failed" {...classes} />)
    expect(screen.getByRole('alert').textContent).toBe('Required checks failed')
    expect(screen.queryByRole('button')).toBeNull()
  })
})
