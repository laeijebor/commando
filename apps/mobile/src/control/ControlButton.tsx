import { Pressable, StyleSheet, Text } from 'react-native'
import { useRouter } from 'expo-router'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'

import { useTheme } from '../theme'
import { withAlpha } from '../ui/primitives'

/**
 * The way into remote control, in the header of every sessions layout. It is
 * always there and always works: the screen it opens says what is missing.
 */
export function ControlButton({ hostId, label = 'Control this Mac' }: { hostId: string; label?: string }): React.JSX.Element {
  const theme = useTheme()
  const router = useRouter()
  return (
    <Pressable
      accessibilityLabel="Control this Mac"
      accessibilityRole="button"
      hitSlop={8}
      onPress={() => {
        void Haptics.selectionAsync()
        router.push({ pathname: '/(host)/[hostId]/control', params: { hostId } })
      }}
      style={({ pressed }) => [styles.button, { backgroundColor: withAlpha(theme.accent, pressed ? 0.28 : 0.16) }]}
    >
      <Feather color={theme.accent} name="monitor" size={15} />
      <Text style={[styles.label, { color: theme.accent }]}>{label}</Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 32,
    borderRadius: 999,
    paddingHorizontal: 12,
  },
  label: { fontSize: 13.5, fontWeight: '700' },
})
