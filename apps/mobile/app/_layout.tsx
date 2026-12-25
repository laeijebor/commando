import { useEffect } from 'react'
import { Stack } from 'expo-router'
import { LogBox } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { useHostsStore } from '../src/hosts/store'
import { useNotificationRouting, usePushRegistration } from '../src/notifications'
import { ThemeProvider, useTheme } from '../src/theme'

// RN's native animation emitter can deliver a final update after listeners detach.
if (__DEV__) LogBox.ignoreLogs(['Sending `onAnimatedValueUpdate` with no listeners registered.'])

// There is no <StatusBar>: app.json leaves the status bar to view controllers, so the native
// remote-control screen can hide it. The app is always dark, which already makes it light.
function RootStack(): React.JSX.Element {
  const theme = useTheme()
  const hydrate = useHostsStore((state) => state.hydrate)

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  // Push lives at the root so a notification can be handled whatever screen is
  // on top, including the cold start that a tapped notification causes.
  usePushRegistration()
  useNotificationRouting()

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        headerStyle: { backgroundColor: theme.bg },
        headerTintColor: theme.accent,
        headerTitleStyle: { color: theme.text },
        contentStyle: { backgroundColor: theme.bg },
      }}
    >
      <Stack.Screen name="index" options={{ headerShown: false }} />
      <Stack.Screen name="(host)/[hostId]" options={{ headerShown: false }} />
      <Stack.Screen name="settings" options={{ title: 'Settings', headerShown: true }} />
    </Stack>
  )
}

export default function RootLayout(): React.JSX.Element {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <RootStack />
      </ThemeProvider>
    </SafeAreaProvider>
  )
}
