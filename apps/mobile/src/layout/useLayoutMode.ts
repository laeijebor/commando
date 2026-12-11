import { Platform, useWindowDimensions } from 'react-native'

/**
 * How much room the app has to lay itself out in.
 *
 * - `phone` — one screen at a time, the iPhone behaviour.
 * - `tablet` — two columns: the terminal and the HUD, with the sessions list
 *   as a slide-over. Portrait iPad and the wider Split View columns.
 * - `wide` — the three-column cockpit of mockup 10: sessions, terminal, HUD.
 * - `split` — sessions beside the chat, with the HUD behind the Info button.
 *   An iPhone with a tablet-sized screen: the unfolded iPhone Duo.
 */
export type LayoutMode = 'phone' | 'split' | 'tablet' | 'wide'

/** Three columns need the 300 + 340 side columns plus a usable terminal. */
export const WIDE_BREAKPOINT = 900

/** Below this the terminal and the HUD cannot both stay readable. */
export const TABLET_BREAKPOINT = 700

/**
 * A landscape iPhone is wide but short: iPhone 16 Pro Max is 956 × 440pt, which
 * clears `WIDE_BREAKPOINT` on width alone. Every iPad configuration that should
 * get columns is at least 600pt tall (a half-height Split View column on a
 * 1024pt-tall iPad is 1024 or 768 wide but never under 700 tall).
 */
export const MIN_COLUMN_HEIGHT = 600

/**
 * The narrowest iPhone screen that gets the sessions list beside the chat. No
 * iPhone is this wide in portrait (the Pro Max is 440pt), and landscape fails
 * `MIN_COLUMN_HEIGHT`, so in practice this is the unfolded iPhone Duo: 669 × 951pt
 * in portrait, 951 × 669pt in landscape.
 */
export const SPLIT_BREAKPOINT = 600

export type LayoutSize = {
  width: number
  height: number
  /**
   * iPads keep the cockpit they were designed for; a phone-class device with a
   * big screen gets `split`, because the chat is what it is used for and a
   * 340pt HUD would squeeze it to under 330pt on the Duo.
   */
  isPad: boolean
}

/** Pure so the breakpoints can be tested without a window. */
export function layoutModeFor({ width, height, isPad }: LayoutSize): LayoutMode {
  if (height < MIN_COLUMN_HEIGHT) return 'phone'
  if (!isPad) return width >= SPLIT_BREAKPOINT ? 'split' : 'phone'
  if (width >= WIDE_BREAKPOINT) return 'wide'
  if (width >= TABLET_BREAKPOINT) return 'tablet'
  return 'phone'
}

/** True for the layouts that show the focused pane in a column of the sessions screen. */
export function isCockpitMode(mode: LayoutMode): boolean {
  return mode !== 'phone'
}

/** True for the layouts with a HUD column, where pending questions are answered in place. */
export function hasHudColumn(mode: LayoutMode): boolean {
  return mode === 'tablet' || mode === 'wide'
}

/**
 * The current layout mode. `useWindowDimensions` re-renders on rotation and on
 * a Split View drag, so a resize moves between the modes on its own.
 */
export function useLayoutMode(): LayoutMode {
  const { width, height } = useWindowDimensions()
  return layoutModeFor({ width, height, isPad: Platform.OS === 'ios' && Platform.isPad })
}

/** The cockpit's fixed column widths, straight from the mockup's grid. */
export const SESSIONS_COLUMN_WIDTH = 300
export const HUD_COLUMN_WIDTH = 340

/**
 * The split layout's sessions column: 40% of the screen, kept between a width
 * whose rows still fit a title and preview and the cockpit's own 300pt (plus a
 * little, since there is no HUD to make room for). 268pt on a portrait Duo,
 * leaving the chat about the width of a phone; 320pt in landscape.
 */
export function splitSessionsWidth(screenWidth: number): number {
  return Math.round(Math.min(320, Math.max(260, screenWidth * 0.4)))
}
