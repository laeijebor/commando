import { useCallback, useEffect, useRef, useState } from 'react'
import { useIsFocused, useRouter } from 'expo-router'
import { newSessionParams, routeParams, useRouteParams } from '../../../src/layout/routeParams'
import { Pressable, StyleSheet, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'

import { pendingRequest, type AgentRow } from '../../../src/agents/selectors'
import { ControlButton } from '../../../src/control/ControlButton'
import { useDaemonConnection } from '../../../src/daemon/useDaemonConnection'
import { useHostsStore } from '../../../src/hosts/store'
import { WideCockpit } from '../../../src/layout/WideCockpit'
import { isCockpitMode, useLayoutMode } from '../../../src/layout/useLayoutMode'
import { useTheme } from '../../../src/theme'
import { Pill, ScreenTitle } from '../../../src/ui/primitives'
import { SessionsPanel, useSessionsView } from '../../../src/ui/SessionsPanel'

/**
 * Screen 02 on the phone, screen 10 on an iPad and the unfolded iPhone Duo: this is the route both form
 * factors land on, so a deep link and a notification behave the same on each.
 * The optional `focus` param is how `/pane/[paneId]` and `/answer/…` hand a
 * pane over when the screen is wide enough for the cockpit.
 */
export default function SessionsScreen(): React.JSX.Element {
  const theme = useTheme()
  const router = useRouter()
  const mode = useLayoutMode()
  const focused = useIsFocused()
  const { hostId, focus } = useRouteParams<{ hostId: string; focus?: string }>()
  const host = useHostsStore((state) => state.hosts.find((candidate) => candidate.id === hostId))
  const refreshReachability = useHostsStore((state) => state.refreshReachability)
  const state = useDaemonConnection(host)

  const [view, changeView] = useSessionsView()
  const [refreshing, setRefreshing] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)

  const openPane = useCallback((paneId: string): void => {
    router.push({
      pathname: '/(host)/[hostId]/pane/[paneId]',
      params: routeParams({ hostId: hostId ?? '', paneId }),
    })
  }, [hostId, router])

  // Folding the iPhone Duo (or narrowing an iPad window) mid-chat keeps that
  // chat open on the phone layout instead of dropping back to the list.
  // Unfolding needs nothing here: the pane route hands its pane to the cockpit.
  const shownPane = useRef<string | undefined>(undefined)
  const rememberShownPane = useCallback((paneId: string | undefined) => { shownPane.current = paneId }, [])
  const previousMode = useRef(mode)
  useEffect(() => {
    const was = previousMode.current
    previousMode.current = mode
    if (!focused || mode !== 'phone' || !isCockpitMode(was) || !shownPane.current) return
    openPane(shownPane.current)
  }, [focused, mode, openPane])

  // A row with a pending question or permission opens the answer screen; every
  // other row opens the pane.
  const openRow = (row: AgentRow): void => {
    const request = pendingRequest(row.status)
    if (!request) {
      openPane(row.paneId)
      return
    }
    router.push({
      pathname: '/(host)/[hostId]/answer/[paneId]/[interactionId]',
      params: routeParams({ hostId: hostId ?? '', paneId: row.paneId, interactionId: request.id }),
    })
  }

  const newSession = (repoRoot?: string): void => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    router.push({ pathname: '/(host)/[hostId]/new-session', params: newSessionParams(hostId ?? '', repoRoot) })
  }

  if (mode !== 'phone') {
    return (
      <WideCockpit
        focusRequest={focus}
        hostId={hostId ?? ''}
        mode={mode}
        onPaneShown={rememberShownPane}
        onSheetOpenChange={setSheetOpen}
        sheetOpen={sheetOpen}
      />
    )
  }

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={[styles.screen, { backgroundColor: theme.bg }]}>
      <View style={[styles.header, { backgroundColor: theme.bg }]}><ScreenTitle
        title="Chats"
        trailing={<View style={styles.headerActions}>
          <ControlButton hostId={hostId ?? ''} label="Control" />
          <Pressable accessibilityRole="button" accessibilityLabel="Show hosts" hitSlop={8} style={styles.hostButton} onPress={() => { useHostsStore.getState().rememberHost(null); router.replace('/') }}><Pill label={host?.name ?? 'host'} tone="mute" /></Pressable>
        </View>}
      /></View>
        <SessionsPanel active={focused} refreshing={refreshing} onRefresh={() => {
          if (!hostId) return
          setRefreshing(true)
          void refreshReachability(hostId).finally(() => setRefreshing(false))
        }} hostId={hostId}
          onChangeView={changeView}
          onNewSession={newSession}
          onSelectPane={openPane}
          onSelectRow={openRow}
          state={state}
          view={view}
        />

      <Pressable
        accessibilityLabel="New session"
        accessibilityRole="button"
        onPress={() => newSession()}
        style={[styles.fab, { backgroundColor: theme.accent }]}
      >
        <Feather color={theme.accentInk} name="plus" size={24} />
      </Pressable>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { zIndex: 2 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 },
  hostButton: { minHeight: 44, justifyContent: 'center', flexShrink: 1 },
  fab: {
    position: 'absolute',
    right: 20,
    bottom: 24,
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.4,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
  },
})
