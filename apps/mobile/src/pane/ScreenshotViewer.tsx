import { useCallback, useState } from 'react'
import { Image, Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native'

import type { PaneScreenshotFolder } from '@commando/protocol'

import { fetchScreenshotFolder, screenshotImageSource, type PaneScreenshotListing } from '../daemon/paneApi'
import type { Host } from '../hosts/types'
import { useTheme } from '../theme'
import { Button, Meta } from '../ui/primitives'

/**
 * A pane's screenshot folder, full screen, one image at a time. Opens on the
 * preview files the brief already carries and swaps in the full listing once
 * the daemon returns it. Shared by the Screenshots section, the Recap's and
 * the chat turn cards' screenshot chips.
 */
export function useScreenshotViewer(host: Host): { open: (folder: PaneScreenshotFolder, index?: number) => Promise<void>; viewer: React.JSX.Element } {
  const theme = useTheme()
  const [listing, setListing] = useState<PaneScreenshotListing | null>(null)
  const [index, setIndex] = useState(0)
  const open = useCallback(async (folder: PaneScreenshotFolder, start = 0) => {
    setIndex(start)
    setListing({ ...folder, files: folder.preview })
    try {
      setListing(await fetchScreenshotFolder(host, folder.id))
    } catch {
      // The preview files the brief already carries stay on screen.
    }
  }, [host])
  const file = listing?.files[index]
  const viewer = (
    <Modal animationType="fade" onRequestClose={() => setListing(null)} visible={listing !== null}>
      <View style={[styles.viewer, { backgroundColor: theme.surfaceDeep }]}>
        <View style={styles.head}>
          <Text numberOfLines={1} style={[styles.title, { color: theme.text }]}>
            {file?.name ?? listing?.topic ?? ''}
          </Text>
          <Pressable accessibilityRole="button" onPress={() => setListing(null)}>
            <Text style={[styles.done, { color: theme.accent }]}>Done</Text>
          </Pressable>
        </View>
        {listing && file ? (
          <Image resizeMode="contain" source={screenshotImageSource(host, listing.id, file)} style={styles.image} />
        ) : (
          <View style={styles.image} />
        )}
        <View style={styles.controls}>
          <Button disabled={index <= 0} label="Previous" onPress={() => setIndex((current) => Math.max(0, current - 1))} style={styles.button} />
          <Meta>{listing ? `${Math.min(index + 1, listing.files.length)} / ${listing.files.length}` : ''}</Meta>
          <Button
            disabled={!listing || index >= listing.files.length - 1}
            label="Next"
            onPress={() => setIndex((current) => Math.min((listing?.files.length ?? 1) - 1, current + 1))}
            style={styles.button}
          />
        </View>
      </View>
    </Modal>
  )
  return { open, viewer }
}

const styles = StyleSheet.create({
  viewer: { flex: 1, paddingTop: 52 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingBottom: 10 },
  title: { flex: 1, fontSize: 14, fontWeight: '600', fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
  done: { fontSize: 15, fontWeight: '600' },
  image: { flex: 1, width: '100%' },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingHorizontal: 16, paddingVertical: 20 },
  button: { minWidth: 110 },
})
