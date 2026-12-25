import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import { useTheme } from '../theme'

export type PickerRow = {
  key: string
  label: string
  /** A second line: a path, or what a model is for. */
  detail?: string
  /** `detail` is a path or another literal. */
  mono?: boolean
  /** Short text at the end of the row, such as a profile or a branch. */
  tag?: string
  selected: boolean
  onPick: () => void
}

export type PickerGroup = { label?: string; rows: readonly PickerRow[] }

/** One choice from a grouped list, in a sheet over the form. Picking closes it. */
export function PickerSheet({ title, groups, note, visible, onClose }: {
  title: string
  groups: readonly PickerGroup[]
  note?: string | undefined
  visible: boolean
  onClose: () => void
}): React.JSX.Element {
  const theme = useTheme()
  return (
    <Modal animationType="slide" onRequestClose={onClose} transparent visible={visible}>
      <Pressable accessibilityLabel="Dismiss" onPress={onClose} style={styles.backdrop} />
      <View style={[styles.sheet, { backgroundColor: theme.surface, borderColor: theme.borderMid }]}>
        <View style={[styles.grab, { backgroundColor: theme.borderStrong }]} />
        <Text style={[styles.title, { color: theme.text }]}>{title}</Text>
        <ScrollView contentContainerStyle={styles.body}>
          {groups.map((group, index) => group.rows.length ? (
            <View key={group.label ?? index} style={styles.group}>
              {group.label ? <Text style={[styles.groupLabel, { color: theme.muted }]}>{group.label}</Text> : null}
              {group.rows.map((row) => (
                <Pressable
                  accessibilityLabel={row.tag ? `${row.label}, ${row.tag}` : row.label}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: row.selected }}
                  key={row.key}
                  onPress={() => {
                    onClose()
                    row.onPick()
                  }}
                  style={[styles.row, { backgroundColor: theme.surfaceRaised, borderColor: row.selected ? theme.accent : theme.border }]}
                >
                  <View style={styles.text}>
                    <Text style={[styles.label, { color: theme.text }]}>{row.label}</Text>
                    {row.detail ? (
                      <Text numberOfLines={row.mono ? 1 : 2} style={[styles.detail, row.mono && styles.mono, { color: theme.muted }]}>{row.detail}</Text>
                    ) : null}
                  </View>
                  {row.tag ? <Text numberOfLines={1} style={[styles.tag, { color: theme.muted }]}>{row.tag}</Text> : null}
                  {row.selected ? <Feather color={theme.accent} name="check" size={16} /> : null}
                </Pressable>
              ))}
            </View>
          ) : null)}
          {note ? <Text style={[styles.detail, { color: theme.muted }]}>{note}</Text> : null}
        </ScrollView>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet: {
    maxHeight: '75%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: 1,
    borderBottomWidth: 0,
    paddingTop: 8,
    paddingBottom: 28,
    paddingHorizontal: 16,
    gap: 10,
  },
  grab: { width: 36, height: 5, borderRadius: 3, alignSelf: 'center' },
  title: { fontSize: 18, fontWeight: '800' },
  body: { gap: 14, paddingBottom: 12 },
  group: { gap: 8 },
  groupLabel: { fontSize: 12.5, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 46, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10 },
  text: { flex: 1, gap: 2 },
  label: { fontSize: 15, fontWeight: '600' },
  detail: { fontSize: 12, lineHeight: 17 },
  mono: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
  tag: { fontSize: 13, maxWidth: '45%' },
})
