import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useIsFocused, useRouter } from 'expo-router'
import Feather from '@expo/vector-icons/Feather'

import { ControlView, hasControlPreview, type ControlTheme } from '../../modules/commando-control'
import { isDemoHost } from '../demo/flags'
import { usePollingQuery } from '../daemon/usePollingQuery'
import { reportTokenRejected, socketAuthHeaders } from '../hosts/access'
import { useHostsStore } from '../hosts/store'
import type { Host } from '../hosts/types'
import { useRouteParams } from '../layout/routeParams'
import { useTheme, type Theme } from '../theme'
import { Button } from '../ui/primitives'
import { describeAvailability, fetchControlAvailability } from './status'

/** How often a blocked screen looks again, so fixing it on the Mac continues here by itself. */
const RECHECK_MS = 3_000
const NO_HEADERS = {}

/**
 * The remote-control route. The interface itself is native and covers this
 * screen; what is drawn here is only seen when there is something to explain.
 *
 * The route is a hidden tab and stays mounted after it is left, so everything
 * live hangs off focus: leaving, by any way including a tapped notification,
 * unmounts the native view and the Mac puts itself back.
 */
export function ControlScreen(): React.JSX.Element {
  const router = useRouter()
  const focused = useIsFocused()
  const { hostId } = useRouteParams<{ hostId: string }>()
  const host = useHostsStore((state) => state.hosts.find((candidate) => candidate.id === hostId))

  const leave = (): void => {
    if (router.canGoBack()) router.back()
    else router.replace({ pathname: '/(host)/[hostId]/sessions', params: { hostId } })
  }

  if (!host) return <Explanation body="It was removed from this device." onBack={leave} title="Unknown host" />
  if (!ControlView) {
    return (
      <Explanation
        body="This version of the app was built before remote control. Install the latest build, then come back."
        onBack={leave}
        title="Update Commando to control this Mac"
      />
    )
  }
  if (isDemoHost(host) && !hasControlPreview) {
    return <Explanation body="The demo host has no Mac behind it. Add your own Mac to control it from here." onBack={leave} title="Nothing to control in the demo" />
  }
  if (!focused) return <Blank />
  if (isDemoHost(host)) return <PreviewControl host={host} onLeave={leave} view={ControlView} />
  return <LiveControl host={host} onLeave={leave} view={ControlView} />
}

type NativeControlProps = { host: Host; onLeave: () => void; view: NonNullable<typeof ControlView> }

/** The demo host in a debug build: the real interface over the kit's stand-in Mac. */
function PreviewControl({ host, onLeave, view: NativeControl }: NativeControlProps): React.JSX.Element {
  const theme = useTheme()
  return <Blank><NativeControl baseUrl={host.baseUrl} headers={NO_HEADERS} hostName={host.name} onClose={onLeave} preview theme={controlTheme(theme)} /></Blank>
}

function LiveControl({ host, onLeave, view: NativeControl }: NativeControlProps): React.JSX.Element {
  const theme = useTheme()
  const cookie = useHostsStore((state) => state.cookies[host.id])
  // Once started, the session belongs to the native screen: later status checks must not end it.
  const [started, setStarted] = useState(false)
  const status = usePollingQuery(`control:${host.id}`, () => fetchControlAvailability(host), !started, RECHECK_MS)
  const availability = status.data
  // An unreachable Mac is for the native screen to explain; it keeps trying to connect.
  const start = availability?.kind === 'ready' || (!availability && status.error !== undefined)
  useEffect(() => { if (start) setStarted(true) }, [start])

  if (started || start) {
    return (
      <Blank>
        <NativeControl
          baseUrl={host.baseUrl}
          headers={socketAuthHeaders(host, cookie)}
          hostName={host.name}
          onClose={onLeave}
          onPhase={({ nativeEvent }) => {
            if (nativeEvent.reason === 'unauthorized') reportTokenRejected(host)
          }}
          theme={controlTheme(theme)}
        />
      </Blank>
    )
  }
  if (!availability) return <Blank><ActivityIndicator color={theme.muted} /></Blank>
  const { title, body } = describeAvailability(availability)
  return (
    <Explanation body={body} onBack={onLeave} title={title}>
      {availability.kind === 'in-use' ? <Button label="Take over" onPress={() => setStarted(true)} variant="primary" /> : null}
    </Explanation>
  )
}

/** The chosen theme in the native screen's terms, so its keyboard and bars match the app. */
function controlTheme(theme: Theme): ControlTheme {
  return {
    background: theme.bg,
    deck: theme.surface,
    key: theme.surfaceHover,
    keyQuiet: theme.surfaceSoft,
    border: theme.borderMid,
    text: theme.text,
    textSoft: theme.textSoft,
    muted: theme.muted,
    accent: theme.accent,
    accentInk: theme.accentInk,
    good: theme.green,
    warning: theme.amber,
    bad: theme.red,
  }
}

function Blank({ children }: { children?: React.ReactNode }): React.JSX.Element {
  const theme = useTheme()
  return <View style={[styles.centre, { backgroundColor: theme.bg }]}>{children}</View>
}

function Explanation({ title, body, onBack, children }: {
  title: string
  body: string
  onBack: () => void
  children?: React.ReactNode
}): React.JSX.Element {
  const theme = useTheme()
  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.bg }]}>
      <Pressable accessibilityLabel="Back" accessibilityRole="button" hitSlop={8} onPress={onBack} style={styles.back}>
        <Feather color={theme.accent} name="chevron-left" size={20} />
        <Text style={[styles.backLabel, { color: theme.accent }]}>Back</Text>
      </Pressable>
      <View style={styles.centre}>
        <View style={styles.message}>
          <Feather color={theme.muted} name="monitor" size={36} />
          <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>{title}</Text>
          <Text style={[styles.body, { color: theme.textSoft }]}>{body}</Text>
          {children}
        </View>
      </View>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  back: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', minHeight: 44, paddingHorizontal: 12 },
  backLabel: { fontSize: 15, fontWeight: '600' },
  centre: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  message: { maxWidth: 380, padding: 24, gap: 14, alignItems: 'center' },
  title: { fontSize: 20, fontWeight: '700', textAlign: 'center' },
  body: { fontSize: 15, lineHeight: 22, textAlign: 'center' },
})
