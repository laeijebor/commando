import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native'

import { useTheme } from '../theme'

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace'

/** A fenced block: one unwrapped line per source line, scrolled sideways. */
export function CodeBlock({ code, lang }: { code: string; lang?: string | undefined }): React.JSX.Element {
  const theme = useTheme()
  return (
    <View style={[styles.code, { backgroundColor: theme.terminalBg, borderColor: theme.border }]}>
      {lang ? <Text style={[styles.codeLang, { color: theme.textDim }]}>{lang}</Text> : null}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator
        contentContainerStyle={styles.codeContent}
        testID="chat-code-scroll"
        accessibilityLabel={lang ? `${lang} code` : 'Code'}
      >
        <Text selectable style={[styles.codeText, { color: theme.textSoft }]}>{code}</Text>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  code: { borderWidth: 1, borderRadius: 10, overflow: 'hidden' },
  codeLang: { fontSize: 11, fontFamily: MONO, paddingHorizontal: 10, paddingTop: 6 },
  codeContent: { paddingHorizontal: 10, paddingVertical: 8 },
  codeText: { fontFamily: MONO, fontSize: 12.5, lineHeight: 18 },
})
