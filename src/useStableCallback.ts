import { useCallback, useInsertionEffect, useMemo, useRef } from 'react'

/**
 * A function whose identity never changes but always runs the latest `callback`,
 * so a memoised child that gets it does not re-render each time its parent does.
 * Call it from event handlers and effects, not during render: a render sees the
 * previous callback until the commit.
 */
export function useStableCallback<Args extends unknown[], Result>(callback: (...args: Args) => Result): (...args: Args) => Result {
  const latest = useRef(callback)
  useInsertionEffect(() => { latest.current = callback })
  return useCallback((...args: Args) => latest.current(...args), [])
}

/** `ids`, or an earlier array with the same ids in the same order, so an equal list keeps memoised children quiet. */
export function useStableIds(ids: readonly string[]): readonly string[] {
  const key = ids.join('\u0000')
  // The key stands for the ids: equal ids, same array.
  return useMemo(() => ids, [key])
}
