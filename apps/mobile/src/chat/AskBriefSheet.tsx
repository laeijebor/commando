import { useContext } from 'react'
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'
import { SafeAreaInsetsContext } from 'react-native-safe-area-context'

import type { SessionAsk } from '@commando/protocol'
import type { AskBrief, AskBriefState } from '../../../../shared/ask-briefs'

import { useTheme } from '../theme'
import { Button, withAlpha } from '../ui/primitives'
import { relativeTime } from '../time'
import { briefModelName, briefReadMinutes, canWriteAskBrief } from './askBriefs'
import { takesSeveral } from './asks'

/** Like SignInSheet: a rounded modal over a dismissible backdrop, with decisions outside the scroll. */
export function AskBriefSheet({ ask, state, chosen, disabled, onClose, onPick, onReply, onRegenerate }: {
  ask: SessionAsk
  state: AskBriefState
  chosen: readonly string[]
  disabled: boolean
  onClose: () => void
  onPick: (option: string) => void
  onReply: () => void
  onRegenerate: () => void
}): React.JSX.Element {
  const theme = useTheme()
  const { height } = useWindowDimensions()
  const insets = useContext(SafeAreaInsetsContext)
  const brief = state.state === 'ready' ? state.brief : state.previous
  const options = ask.options.map((option, index) => ({ option, index }))
    .sort((a, b) => Number(b.index === ask.recommend) - Number(a.index === ask.recommend))
  return (
    <Modal animationType="slide" transparent visible onRequestClose={onClose}>
      <View style={styles.modal}>
        <Pressable accessibilityLabel="Close brief" accessibilityRole="button" onPress={onClose} style={styles.backdrop} />
        <View accessibilityViewIsModal testID="ask-brief-sheet" style={[styles.sheet, {
          height: Math.min(height * 0.84, height - (insets?.top ?? 0)), backgroundColor: theme.surface, borderColor: theme.border,
        }]}>
          <View style={[styles.grab, { backgroundColor: theme.borderStrong }]} />
          <View style={styles.header}>
            <Text accessibilityRole="header" style={[styles.title, { color: theme.accent }]}>
              {brief ? `✦ Brief · ${briefReadMinutes(brief)} min read` : '✦ Brief'}
            </Text>
            <Pressable accessibilityLabel="Dismiss brief" accessibilityRole="button" hitSlop={8} onPress={onClose}>
              <Text style={[styles.text, { color: theme.muted }]}>Close</Text>
            </Pressable>
          </View>
          <ScrollView style={styles.scroll} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
            {state.state === 'writing' ? (
              <View accessibilityLiveRegion="polite" style={styles.section}>
                <Text style={[styles.title, { color: theme.cyan }]}>Writing brief…</Text>
                {state.steps.map((step, index) => <Text key={index} style={[styles.text, { color: theme.textSoft }]}>· {step}</Text>)}
              </View>
            ) : null}
            {state.state === 'failed' ? (
              <View accessibilityLiveRegion="polite" style={styles.section}>
                <Text style={[styles.title, { color: theme.red }]}>Brief failed</Text>
                <Text style={[styles.text, { color: theme.textSoft }]}>{state.reason}</Text>
              </View>
            ) : null}
            {brief ? (
              <>
                {state.state !== 'ready' ? <Text style={[styles.text, { color: theme.amber }]}>Outdated: the question changed</Text> : null}
                <View testID="ask-brief-content" style={[styles.section, { opacity: state.state === 'ready' ? 1 : 0.5 }]}>
                  <BriefContent ask={ask} brief={brief} />
                </View>
                <View style={[styles.footer, { borderColor: theme.border }]}>
                  <Text style={[styles.meta, { color: theme.muted }]}>
                    {brief.author.kind === 'agent' ? 'Written by the agent' : briefModelName(brief.author.model)} · {relativeTime(brief.createdAt)}
                  </Text>
                  {canWriteAskBrief(ask) ? <Button disabled={disabled || state.state === 'writing'} label="↻ Regenerate" onPress={onRegenerate} /> : null}
                </View>
              </>
            ) : state.state === 'failed' && canWriteAskBrief(ask) ? <Button disabled={disabled} label="Try again" onPress={onRegenerate} /> : null}
          </ScrollView>
          <View style={[styles.decide, { maxHeight: height * 0.45, borderTopColor: theme.border, paddingBottom: Math.max(16, insets?.bottom ?? 0) }]}>
            <Text style={[styles.meta, { color: theme.muted }]}>Pick here, then Send in the tray.</Text>
            <ScrollView style={styles.decisionScroll} contentContainerStyle={styles.decisions} keyboardShouldPersistTaps="handled">
              {options.map(({ option, index }) => (
                <Pressable
                  accessibilityLabel={`Pick ${option}`}
                  accessibilityHint={index === ask.recommend ? 'Recommended by the agent' : undefined}
                  accessibilityRole={takesSeveral(ask) ? 'checkbox' : 'button'}
                  accessibilityState={{ selected: chosen.includes(option), checked: takesSeveral(ask) ? chosen.includes(option) : undefined, disabled }}
                  disabled={disabled}
                  key={option}
                  onPress={() => { onPick(option); onClose() }}
                  style={[styles.option, index === ask.recommend ? styles.recommendedOption : undefined, {
                    backgroundColor: index === ask.recommend ? theme.accent : theme.surfaceDeep,
                    borderColor: index === ask.recommend ? theme.accent : theme.border,
                    opacity: disabled ? 0.5 : 1,
                  }]}
                >
                  <Text style={[styles.optionText, { color: index === ask.recommend ? theme.accentInk : theme.text }]}>
                    {chosen.includes(option) ? '✓ ' : ''}{option}{index === ask.recommend ? ' ★' : ''}
                  </Text>
                </Pressable>
              ))}
              <Button disabled={disabled} label="Reply…" style={styles.reply} onPress={() => { onClose(); onReply() }} />
            </ScrollView>
          </View>
        </View>
      </View>
    </Modal>
  )
}

function BriefContent({ ask, brief }: { ask: SessionAsk; brief: AskBrief }): React.JSX.Element {
  const theme = useTheme()
  const paragraph = [styles.text, { color: theme.textSoft }]
  return (
    <>
      <Text selectable style={[styles.lede, { color: theme.text }]}>{brief.lede}</Text>
      <Section title="Why you're asked"><Text selectable style={paragraph}>{brief.why}</Text></Section>
      {brief.change ? <Section title="What changes">
        <Text selectable style={[styles.code, { backgroundColor: theme.surfaceDeep, borderColor: theme.border, color: theme.textSoft }]}>{brief.change}</Text>
      </Section> : null}
      <Section title="Your options">
        {brief.options.map(({ option, effect, undo }) => (
          <View key={option} style={styles.optionDetail}>
            <Text style={[styles.optionText, { color: ask.options[ask.recommend ?? -1] === option ? theme.accent : theme.text }]}>
              {option}{ask.options[ask.recommend ?? -1] === option ? ' ★' : ''}
            </Text>
            <Text selectable style={paragraph}>{effect}</Text>
            {undo ? <Text selectable style={[styles.text, { color: theme.muted }]}>Undo: {undo}</Text> : null}
          </View>
        ))}
      </Section>
      <Section title="Worth checking">
        {brief.checks.length ? brief.checks.map((check, index) => (
          <Text selectable key={index} style={[styles.callout, paragraph, { borderLeftColor: theme.amber, backgroundColor: withAlpha(theme.amber, 0.06) }]}>{check}</Text>
        )) : <Text style={paragraph}>No checks listed.</Text>}
      </Section>
      {brief.recommendation ? <Section title="The agent recommends">
        <Text selectable style={[styles.callout, paragraph, { borderLeftColor: theme.accent }]}>{brief.recommendation}</Text>
      </Section> : null}
      <Section title="Not in the conversation">
        {brief.gaps.length ? brief.gaps.map((gap, index) => <Text selectable key={index} style={paragraph}>· {gap}</Text>) : <Text style={paragraph}>No gaps listed.</Text>}
      </Section>
      <Section title="Sources">
        {brief.sources.length ? brief.sources.map((source, index) => (
          <Text selectable key={index} style={[styles.source, paragraph, { borderColor: theme.border, backgroundColor: theme.surfaceDeep }]}>{source.label}{source.ref && source.ref !== source.label ? ` · ${source.ref}` : ''}</Text>
        )) : <Text style={paragraph}>No sources listed.</Text>}
      </Section>
    </>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }): React.JSX.Element {
  const theme = useTheme()
  return <View style={styles.section}>
    <Text accessibilityRole="header" style={[styles.sectionTitle, { color: theme.muted }]}>{title}</Text>
    {children}
  </View>
}

const styles = StyleSheet.create({
  modal: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet: { borderTopLeftRadius: 20, borderTopRightRadius: 20, borderWidth: 1, borderBottomWidth: 0, paddingTop: 8, overflow: 'hidden' },
  grab: { width: 38, height: 5, borderRadius: 3, alignSelf: 'center', marginBottom: 12 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 18, paddingBottom: 12, gap: 8 },
  title: { fontSize: 14, fontWeight: '700' },
  scroll: { flex: 1 },
  body: { paddingHorizontal: 18, paddingBottom: 18, gap: 16 },
  section: { gap: 8 },
  sectionTitle: { fontSize: 12, fontWeight: '600', letterSpacing: 0.7, textTransform: 'uppercase', fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
  text: { fontSize: 14, lineHeight: 21 },
  lede: { fontSize: 17, lineHeight: 24, fontWeight: '600' },
  code: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontSize: 12, lineHeight: 19, borderWidth: 1, borderRadius: 6, padding: 10 },
  optionDetail: { gap: 4, marginBottom: 4 },
  optionText: { fontSize: 14, lineHeight: 20, fontWeight: '600' },
  callout: { borderLeftWidth: 2, paddingLeft: 10, paddingVertical: 4 },
  source: { borderWidth: 1, borderRadius: 5, paddingHorizontal: 8, paddingVertical: 4 },
  footer: { borderTopWidth: 1, paddingTop: 12, gap: 8 },
  meta: { fontSize: 12, lineHeight: 17 },
  decide: { flexShrink: 0, borderTopWidth: 1, paddingHorizontal: 14, paddingTop: 10, gap: 8 },
  decisionScroll: { flexGrow: 0, flexShrink: 1 },
  decisions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  option: { flexGrow: 1, flexBasis: '40%', borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, alignItems: 'center' },
  recommendedOption: { flexBasis: '100%' },
  reply: { flexGrow: 1, flexBasis: '40%' },
})
