import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'
import { StyleSheet, Text, TextInput, View } from 'react-native'

import { MAX_CHAT_IMAGES, type ChatEffort } from '@commando/agent-chat'
import { EFFORT_LABELS } from '@commando/chat-composer'
import type { CursorCloudEnvironmentsResponse } from '@commando/cursor-cloud-agents'
import type { ChatLaunchProvider, ChatPermissionMode, ClaudeProfile, GitRepoInfo, ModelCatalogs, StartWith, TmuxCreatedTarget } from '@commando/tmux-create'
import {
  agentOptions,
  chatPermissionModes,
  chatProfileConfigDir,
  CURSOR_CLOUD_PERMISSION_MODES,
  isChatLaunchProvider,
  modelCatalogFor,
  modelCatalogKey,
  modelChoices,
  modelProvider,
  requireSessionAgentLaunch,
  takesImages,
  takesPrompt,
  TmuxAgentLaunchCompatibilityError,
  usesClaudeProfile,
} from '@commando/tmux-create'

import { AttachmentStrip, pickFromSheet, useAttachmentUploads } from '../../../src/chat/attachments'
import { pastedImage, useClipboardImage, type ClipboardImageData } from '../../../src/chat/clipboard'
import { IconButton } from '../../../src/chat/ComposerParts'
import { PasteImageBar } from '../../../src/chat/PasteImageBar'
import { dismissSessionCreation, fetchClaudeProfiles, fetchCursorCloudEnvironments, fetchModelCatalogs, fetchRepoInfo, startSessionCreation, suggestSessionName } from '../../../src/daemon/paneApi'
import { whenSessionCreated } from '../../../src/daemon/sessionCreations'
import { useDaemonConnection } from '../../../src/daemon/useDaemonConnection'
import {
  DEFAULT_START_WITH,
  baseLabel,
  buildSessionRequest,
  defaultPermission,
  effectiveBranch,
  previewWorktreePath,
  repoOptions,
  type RepoOption,
} from '../../../src/create/model'
import {
  loadDirectoryHistory,
  loadLaunchStore,
  loadPrepareCommands,
  rememberDirectory,
  rememberLaunch,
  rememberPrepareCommand,
  resolveLaunch,
  type LaunchStore,
} from '../../../src/create/prefs'
import { useHostsStore } from '../../../src/hosts/store'
import { toggleMutedSession, usePushStore } from '../../../src/notifications'
import { useTheme } from '../../../src/theme'
import { CreateSheet } from '../../../src/ui/CreateSheet'
import { FormError, RowGroup, TextRow, ToggleRow, ValueRow } from '../../../src/ui/formPrimitives'
import { PickerSheet, type PickerGroup } from '../../../src/ui/PickerSheet'
import { Meta, SectionHeader, Segmented } from '../../../src/ui/primitives'
import { routeParams } from '../../../src/layout/routeParams'

const REPO_PROBE_DEBOUNCE_MS = 200
const REPO_PROBE_TIMEOUT_MS = 10_000

const CURSOR_RUNTIMES = [
  { value: 'local', label: 'This Mac' },
  { value: 'cloud', label: 'Cursor cloud' },
] as const

type PickerKind = 'repository' | 'agent' | 'model' | 'effort' | 'environment' | 'permissions'

/**
 * Screen 07. A single creation request starts the selected CLI in the new
 * pane's PTY, after worktree preparation, and returns that owned target.
 *
 * The screen is a hidden tab, so it stays mounted between visits: a `repo`
 * param (from a repository's "+" in the chat list) re-points it, `at` makes
 * the same repository count as a new request, and a finished create resets it.
 */
export default function NewSessionScreen(): React.JSX.Element {
  const theme = useTheme()
  const router = useRouter()
  const focused = useIsFocused()
  const { hostId, repo: repoParam, at: requestedAt } = useLocalSearchParams<{ hostId: string; repo?: string; at?: string }>()
  const host = useHostsStore((state) => state.hosts.find((candidate) => candidate.id === hostId))
  const state = useDaemonConnection(host)

  const [name, setName] = useState('')
  const [directory, setDirectory] = useState(repoParam ?? '')
  const [directoryHistory, setDirectoryHistory] = useState<string[]>([])
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [prepareByRepo, setPrepareByRepo] = useState<Record<string, string>>({})
  /** Kept after closing, so the sheet slides away with its rows. */
  const [picker, setPicker] = useState<{ kind: PickerKind; open: boolean }>({ kind: 'agent', open: false })
  /** The last answer to "is this a checkout?", with the directory it is about. */
  const [repoProbe, setRepoProbe] = useState<{ hostId: string; directory: string; info: GitRepoInfo; failed?: boolean } | null>(null)
  const [probeRetry, setProbeRetry] = useState(0)
  /** Counts repositories chosen outright (the picker, or a "+"), as opposed to typed. */
  const [repoChoice, setRepoChoice] = useState(0)
  const [worktreeEnabled, setWorktreeEnabled] = useState(true)
  const [branchEdit, setBranchEdit] = useState<string | null>(null)
  const [pathEdit, setPathEdit] = useState<string | null>(null)
  const [prepareCommand, setPrepareCommand] = useState('')
  const [prepareEnabled, setPrepareEnabled] = useState(true)
  /** How sessions were last started here and anywhere; null until read from the device. */
  const [launchStore, setLaunchStore] = useState<LaunchStore | null>(null)
  const [agent, setAgent] = useState<StartWith>(DEFAULT_START_WITH)
  const [permissions, setPermissions] = useState<Partial<Record<ChatLaunchProvider, ChatPermissionMode>>>({})
  // The Claude profiles the daemon offers; the remembered one, else the default (as in Settings).
  const [profiles, setProfiles] = useState<ClaudeProfile[] | null>(null)
  const [profilesFailed, setProfilesFailed] = useState(false)
  const [profilePick, setProfilePick] = useState<string | undefined>(undefined)
  const [catalogs, setCatalogs] = useState<ModelCatalogs | null>(null)
  /** A model picked here, for the catalog it was picked from. */
  const [modelPick, setModelPick] = useState<{ key: string; value: string } | null>(null)
  const [effortPick, setEffortPick] = useState<ChatEffort | undefined>(undefined)
  const [fastPick, setFastPick] = useState(false)
  const [cursorRuntime, setCursorRuntime] = useState<'local' | 'cloud'>('local')
  const [environments, setEnvironments] = useState<CursorCloudEnvironmentsResponse | null>(null)
  const [environmentRefresh, setEnvironmentRefresh] = useState(0)
  /** An environment picked here (or the repository's default, as no name), for the repository it was picked in. */
  const [environmentPick, setEnvironmentPick] = useState<{ repoKey: string | undefined; name: string | undefined } | null>(null)
  const [prompt, setPrompt] = useState('')
  const [notify, setNotify] = useState(true)
  const [busy, setBusy] = useState(false)
  /** Set while a model names the session: Skip stops the wait, `cancelNaming` drops the request. */
  const [naming, setNaming] = useState<{ skip: () => void } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attachError, setAttachError] = useState<string | null>(null)
  const uploads = useAttachmentUploads(host, setAttachError)
  const probeVersion = useRef(0)
  const createdTarget = useRef<TmuxCreatedTarget | null>(null)
  const cancelNaming = useRef<(() => void) | null>(null)
  const attachButton = useRef<View>(null)

  const repos = useMemo(
    () => repoOptions(state.snapshot, directoryHistory),
    [state.snapshot, directoryHistory],
  )
  // An answer about another directory says nothing about this one.
  const probe = repoProbe && repoProbe.hostId === host?.id && repoProbe.directory === directory ? repoProbe : null
  const repo = probe?.info ?? null
  const checkingRepo = Boolean(host && directory.startsWith('/') && !probe)
  const branch = effectiveBranch(name, branchEdit)
  const defaultPath = previewWorktreePath(repo, branch)
  const worktreePath = pathEdit ?? defaultPath
  const isRepo = Boolean(repo?.isRepo && repo.mainRoot)
  const selectedRepo = repos.find((option) => option.root === directory)

  // The starting agent and its settings are remembered per repository (else from the last session).
  const repoKey = repo?.mainRoot ?? (directory.trim() || undefined)
  const launch = useMemo(() => (launchStore ? resolveLaunch(launchStore, repoKey) : {}), [launchStore, repoKey])
  const chat = isChatLaunchProvider(agent) ? agent : null
  const github = repo?.github
  const cursorCloud = agent === 'cursor-chat' && cursorRuntime === 'cloud' && Boolean(github)
  // The cloud was asked for, but whether this repository can start there is unknown.
  const cloudUnknown = agent === 'cursor-chat' && cursorRuntime === 'cloud' && Boolean(probe?.failed)
  const permissionOptions = cursorCloud ? CURSOR_CLOUD_PERMISSION_MODES : chat ? chatPermissionModes(chat) : []
  const localPermission = chat ? defaultPermission(chat, permissions[chat]) : 'default'
  // Cursor's cloud either plans or runs unattended.
  const permissionMode = cursorCloud && localPermission !== 'plan' ? 'bypassPermissions' : localPermission
  const configDir = usesClaudeProfile(agent)
    ? (profiles?.length ? chatProfileConfigDir(profilePick, profiles) : profilePick)
    : undefined
  const chatProvider = modelProvider(agent)
  const catalogKey = chatProvider ? modelCatalogKey(chatProvider, chatProvider === 'claude' ? configDir : undefined) : null
  const modelEntry = modelCatalogFor(catalogs, agent, configDir)
  const models = chatProvider ? modelChoices(modelEntry) : []
  const wantedModel = catalogKey && modelPick?.key === catalogKey ? modelPick.value : catalogKey ? launch.models?.[catalogKey] : undefined
  // A remembered model is kept while its list is unknown (not loaded, or never seen for this profile).
  const listKnown = Boolean(modelEntry)
  const shownModels = !listKnown && wantedModel && !models.some((model) => model.value === wantedModel)
    ? [...models, { value: wantedModel, displayName: wantedModel }]
    : models
  const selectedModel = shownModels.find((model) => model.value === wantedModel)?.value ?? models[0]?.value ?? 'default'
  const selectedModelOption = shownModels.find((model) => model.value === selectedModel)
  // Only chats take an effort level and fast mode, on a model that offers them.
  const chatModel = chat ? selectedModelOption : undefined
  const efforts = chatModel?.efforts ?? []
  const effort = effortPick && efforts.includes(effortPick) ? effortPick : undefined
  const fastAvailable = Boolean(chatModel?.supportsFast)
  const fast = fastAvailable && fastPick
  const imagesAccepted = takesImages(agent)
  const promptAccepted = takesPrompt(agent)
  const promptGiven = promptAccepted && (prompt.trim() !== '' || (imagesAccepted && uploads.attachments.length > 0))
  // With a prompt the name may be left out: the session (and its branch) is named from it.
  const autoName = !name.trim() && promptGiven

  const environmentsKnown = environments?.login === 'ok' && !environments.error
  const environmentPicked = environmentPick?.repoKey === repoKey ? environmentPick : null
  const wantedEnvironment = environmentPicked ? environmentPicked.name : launch.cursorEnvironment
  // A remembered environment must still serve this repository; one picked here may be any.
  const environment = environmentsKnown
    ? environments.environments.find((option) => option.name === wantedEnvironment
      && (environmentPicked || option.repoUrls.some((url) => url.toLowerCase() === github?.repoUrl.toLowerCase())))?.name
    : wantedEnvironment
  const environmentPending = Boolean(cursorCloud && environment && !environmentsKnown)

  const agentRows = agentOptions(profiles)
  const agentRow = agentRows.find((option) => option.provider === agent && (!option.configDir || option.configDir === configDir))
    ?? agentRows.find((option) => option.provider === agent)

  useEffect(() => {
    void loadDirectoryHistory()
      .then(setDirectoryHistory, () => undefined)
      .finally(() => setHistoryLoaded(true))
    void loadPrepareCommands().then(setPrepareByRepo)
    void loadLaunchStore().then(setLaunchStore, () => setLaunchStore({}))
  }, [])

  // A session created but not opened (its launch unconfirmed, or a later step failed) belongs to
  // that visit; leaving, or a new "+", starts a fresh request rather than offering it again.
  const forgetCreated = useCallback(() => {
    if (!createdTarget.current) return
    createdTarget.current = null
    setError(null)
  }, [])
  // Naming can take a while; a session nobody is waiting for any more must not be created.
  useEffect(() => {
    if (focused) return
    cancelNaming.current?.()
    forgetCreated()
  }, [focused, forgetCreated])

  // A "+" beside a repository asks for a session there, even when the screen is already open.
  useEffect(() => {
    if (!repoParam) return
    cancelNaming.current?.()
    forgetCreated()
    setDirectory(repoParam)
    setPathEdit(null)
    setRepoChoice((count) => count + 1)
  }, [repoParam, requestedAt, forgetCreated])

  // Remembered settings apply on the first read, whenever a repository is chosen outright, and when
  // a typed path reaches a repository (or folder) with its own record. Typing a path through others
  // keeps what was picked here.
  const launchApplied = useRef<{ key: string | undefined; choice: number } | null>(null)
  useEffect(() => {
    if (!launchStore) return
    const last = launchApplied.current
    const chosen = last?.choice !== repoChoice
    // Until the check answers, a typed path's repository is unknown.
    if (!chosen && checkingRepo) return
    launchApplied.current = { key: repoKey, choice: repoChoice }
    if (!chosen && (last?.key === repoKey || !(repoKey && launchStore[repoKey]))) return
    setAgent(launch.startWith ?? DEFAULT_START_WITH)
    setPermissions(launch.permissions ?? {})
    setProfilePick((launch.startWith === 'gpt-chat' ? launch.gptConfigDir : undefined) ?? launch.configDir)
    setFastPick(launch.fast ?? false)
    setCursorRuntime(launch.cursorRuntime ?? 'local')
    // A model or effort picked for one repository is not a choice for the next.
    setModelPick(null)
    setEffortPick(undefined)
    setEnvironmentPick(null)
    // Only a new repository (or the first read) re-applies what was remembered.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [launchStore === null, repoKey, repoChoice, checkingRepo])

  // Nothing is selected on the first render, so the newest remembered
  // directory (or the first repo a pane is sitting in) becomes the default,
  // once the history has been read rather than whichever arrives first.
  useEffect(() => {
    if (directory || !historyLoaded) return
    const fallback = directoryHistory[0] ?? repos[0]?.root
    if (fallback) setDirectory(fallback)
  }, [directory, directoryHistory, historyLoaded, repos])

  // Profiles and model lists are read again on each visit, as the desktop does on each open.
  useEffect(() => {
    if (!host || !focused) return
    let cancelled = false
    fetchClaudeProfiles(host)
      .then((found) => {
        if (cancelled) return
        setProfiles(found)
        setProfilesFailed(false)
      })
      // Without a list the chat starts on the remembered profile, else the daemon's default.
      .catch((cause: unknown) => {
        console.warn('Loading the Claude profiles failed', cause)
        if (!cancelled) setProfilesFailed(true)
      })
    fetchModelCatalogs(host)
      .then((found) => { if (!cancelled) setCatalogs(found) })
      // Without lists the picker offers the provider's default model.
      .catch(() => { if (!cancelled) setCatalogs((current) => current ?? {}) })
    return () => { cancelled = true }
  }, [host, focused])

  useEffect(() => {
    if (!host || !focused || !cursorCloud) return
    let cancelled = false
    setEnvironments(null)
    fetchCursorCloudEnvironments(host, environmentRefresh > 0)
      .catch((cause: unknown): CursorCloudEnvironmentsResponse => {
        console.warn('Loading the Cursor cloud environments failed', cause)
        return { login: 'ok', environments: [], error: 'Unable to load environments.' }
      })
      .then((found) => { if (!cancelled) setEnvironments(found) })
    return () => { cancelled = true }
  }, [host, focused, cursorCloud, environmentRefresh])

  // Only the daemon can say whether a directory is a checkout, so the worktree
  // block stays hidden until `GET /api/git/repo` says it is.
  useEffect(() => {
    const version = ++probeVersion.current
    if (!host || !directory.startsWith('/')) return
    const settle = (info: GitRepoInfo, failed = false) => {
      if (version !== probeVersion.current) return
      clearTimeout(deadline)
      setRepoProbe({ hostId: host.id, directory, info, failed })
    }
    const timer = setTimeout(() => {
      fetchRepoInfo(host, directory).then(settle, () => settle({ isRepo: false }, true))
    }, REPO_PROBE_DEBOUNCE_MS)
    // Create waits for the answer, but not for ever; one that arrives later is still taken.
    const deadline = setTimeout(() => settle({ isRepo: false }, true), REPO_PROBE_TIMEOUT_MS)
    return () => {
      clearTimeout(timer)
      clearTimeout(deadline)
    }
  }, [host, directory, probeRetry])

  // Preparation commands are remembered per repository, the way the desktop
  // create dialog remembers them.
  useEffect(() => {
    const root = repo?.mainRoot
    setPrepareCommand(root ? prepareByRepo[root] ?? '' : '')
  }, [repo?.mainRoot, prepareByRepo])

  const chooseRepo = useCallback((option: RepoOption) => {
    setDirectory(option.root)
    setPathEdit(null)
    setRepoChoice((count) => count + 1)
  }, [])

  /** After a create the screen is ready for the next session; it stays mounted as a hidden tab. */
  const resetForm = useCallback(() => {
    createdTarget.current = null
    setName('')
    setPrompt('')
    uploads.setAttachments([])
    setAttachError(null)
    setBranchEdit(null)
    setPathEdit(null)
    setWorktreeEnabled(true)
    setPrepareEnabled(true)
    setModelPick(null)
    setEffortPick(undefined)
    setEnvironmentPick(null)
    setError(null)
    setBusy(false)
  }, [uploads.setAttachments])

  const openPane = useCallback((paneId: string) => {
    resetForm()
    router.replace({ pathname: '/(host)/[hostId]/pane/[paneId]', params: routeParams({ hostId: hostId ?? '', paneId }) })
  }, [hostId, resetForm, router])

  /** Room for more images, or why there is none (the error is shown). */
  const roomForImages = (): number => {
    setAttachError(null)
    const room = MAX_CHAT_IMAGES - uploads.attachments.length
    if (room <= 0) setAttachError(`A message can carry at most ${MAX_CHAT_IMAGES} images`)
    return Math.max(0, room)
  }

  const attach = async () => {
    const room = roomForImages()
    if (!room) return
    try {
      const picked = await pickFromSheet(attachButton.current, room)
      if (picked?.length) uploads.add(picked)
    } catch (pickError) {
      setAttachError(pickError instanceof Error ? pickError.message : String(pickError))
    }
  }

  const clipboardImage = useClipboardImage(focused && imagesAccepted && !busy)
  const pasteImage = (data: ClipboardImageData) => {
    if (!roomForImages()) return
    clipboardImage.dismiss()
    const image = pastedImage(data)
    if (!image) {
      setAttachError('The clipboard image is in a format that can\'t be attached')
      return
    }
    void Haptics.selectionAsync()
    uploads.add([image])
  }

  const openPicker = (kind: PickerKind) => (busy ? undefined : () => setPicker({ kind, open: true }))
  const pickerGroups = (): PickerGroup[] => {
    switch (picker.kind) {
      case 'repository':
        return [{ rows: repos.map((option) => ({
          key: option.root,
          label: option.name,
          detail: option.root,
          mono: true,
          ...(option.branch ? { tag: `⎇ ${option.branch}` } : option.fromHistory ? { tag: 'recent' } : {}),
          selected: option.root === directory,
          onPick: () => chooseRepo(option),
        })) }]
      case 'agent':
        return (['Chat', 'Terminal', 'Other'] as const).map((group) => ({
          label: group,
          rows: agentRows.filter((option) => option.group === group).map((option) => ({
            key: `${option.provider}@${option.configDir ?? ''}`,
            label: option.label,
            ...(option.tag ? { tag: option.tag } : {}),
            selected: option === agentRow,
            onPick: () => {
              setAgent(option.provider)
              if (option.configDir) setProfilePick(option.configDir)
              setEffortPick(undefined)
            },
          })),
        }))
      case 'model':
        return [{ rows: shownModels.map((model) => ({
          key: model.value,
          label: model.displayName,
          ...(model.description ? { detail: model.description } : {}),
          selected: model.value === selectedModel,
          onPick: () => {
            if (catalogKey) setModelPick({ key: catalogKey, value: model.value })
            setEffortPick(undefined)
          },
        })) }]
      case 'effort':
        return [{ rows: [undefined, ...efforts].map((level) => ({
          key: level ?? 'default',
          label: level ? EFFORT_LABELS[level] : 'Default',
          selected: level === effort,
          onPick: () => setEffortPick(level),
        })) }]
      case 'permissions':
        return [{ rows: permissionOptions.map((mode) => ({
          key: mode.value,
          label: mode.label,
          selected: mode.value === permissionMode,
          onPick: () => { if (chat) setPermissions((current) => ({ ...current, [chat]: mode.value })) },
        })) }]
      case 'environment': {
        const serves = (urls: readonly string[]) => urls.some((url) => url.toLowerCase() === github?.repoUrl.toLowerCase())
        const sorted = [...environments?.environments ?? []].sort((a, b) => a.name.localeCompare(b.name))
        const row = (label: string, value: string | undefined, key: string) => ({ key, label, selected: environment === value, onPick: () => setEnvironmentPick({ repoKey, name: value }) })
        return [
          { rows: [row('Cursor default for this repo', undefined, 'default')] },
          { label: 'For this repository', rows: sorted.filter((option) => serves(option.repoUrls)).map((option) => row(option.name, option.name, option.id)) },
          { label: 'Other environments', rows: sorted.filter((option) => !serves(option.repoUrls)).map((option) => row(option.name, option.name, option.id)) },
        ]
      }
    }
  }
  const environmentProblem = environments?.login === 'required'
    ? 'Log in to Cursor from a Cursor chat to see environments.'
    : environments?.error
  const pickerNote = picker.kind === 'agent' && profilesFailed && !profiles
    ? 'The Claude profiles could not be loaded, so Claude starts on the one last used, or the default.'
    : picker.kind === 'model' && !listKnown ? 'The full list appears after the first chat with this agent.'
      : picker.kind === 'environment' ? environmentProblem ?? (environments ? undefined : 'Loading environments…')
        : undefined

  /** The name to ask for, null once cancelled. An empty one leaves it to the prompt's first words. */
  const nameFromPrompt = async (): Promise<string | null> => {
    if (!host) return ''
    const controller = new AbortController()
    let cancelled = false
    cancelNaming.current = () => { cancelled = true; controller.abort() }
    setNaming({ skip: () => controller.abort() })
    try {
      const suggested = await suggestSessionName(host, {
        prompt,
        ...(imagesAccepted && uploads.refs.length ? { images: uploads.refs } : {}),
        ...(chatProvider ? { chat: {
          provider: chatProvider,
          ...(chatProvider === 'claude' && configDir ? { configDir } : {}),
          ...(selectedModel !== 'default' ? { model: selectedModel } : {}),
        } } : {}),
      }, controller.signal)
      return cancelled ? null : suggested ?? ''
    } catch (cause) {
      if (!controller.signal.aborted) console.warn('Naming the session failed', cause)
      return cancelled ? null : ''
    } finally {
      cancelNaming.current = null
      setNaming(null)
    }
  }

  const submit = async () => {
    if (!host) return
    if (createdTarget.current) {
      openPane(createdTarget.current.paneId)
      return
    }
    setBusy(true)
    setError(null)
    try {
      const requestedName = autoName ? await nameFromPrompt() : name
      if (requestedName === null) {
        setBusy(false)
        return
      }
      const request = buildSessionRequest(
        {
          name: requestedName, autoName, directory, worktreeEnabled, branch, worktreePath, prepareCommand, prepareEnabled, agent,
          prompt: promptAccepted ? prompt : '',
          permissionMode, configDir, model: selectedModel, fast,
          ...(effort ? { effort } : {}),
          ...(cursorCloud && github ? { cursorCloud: { repoUrl: github.repoUrl, ref: github.ref, ...(environment ? { environment } : {}) } } : {}),
          images: imagesAccepted ? uploads.refs : [],
        },
        repo,
      )
      const creation = await startSessionCreation(host, request)
      const rememberChoices = async () => {
        setDirectoryHistory(await rememberDirectory(directory))
        if (repo?.mainRoot) await rememberPrepareCommand(repo.mainRoot, prepareCommand)
        // Only what was picked here is remembered for the model, never a fallback to the default.
        setLaunchStore(await rememberLaunch(repoKey, {
          startWith: agent,
          ...(chat ? { permissions: { [chat]: permissionMode } } : {}),
          ...(agent === 'cursor-chat' && github ? { cursorRuntime } : {}),
          ...(cursorCloud ? { cursorEnvironment: environment } : {}),
          ...(configDir ? { [agent === 'gpt-chat' ? 'gptConfigDir' : 'configDir']: configDir } : {}),
          ...(catalogKey && modelPick?.key === catalogKey ? { models: { [catalogKey]: selectedModel } } : {}),
          ...(fastAvailable ? { fast: fastPick } : {}),
        }))
      }
      // The daemon evaluates push rules per device, so "notify me" is the
      // absence of the session from the muted list rather than a local flag.
      const applyNotify = async (sessionName: string) => {
        const push = usePushStore.getState()
        const muted = push.rules.mutedSessions.includes(sessionName)
        if (muted === notify) {
          await push.setRules(toggleMutedSession(push.rules, sessionName), useHostsStore.getState().hosts)
        }
      }
      if (creation.stage !== 'done' || !creation.result) {
        // A worktree checkout can take minutes: the chat list shows its progress in the
        // meantime, and the push rule is set once the session's name is known.
        whenSessionCreated(host.id, creation.id, async (result) => {
          await applyNotify(result.created.sessionName)
          // Finished here, so the daemon need not keep it for this phone any longer.
          await dismissSessionCreation(host, creation.id).catch(() => undefined)
        })
        await rememberChoices().catch((rememberError: unknown) => console.warn('Remembering the new session settings failed', rememberError))
        resetForm()
        router.back()
        return
      }
      const { created } = requireSessionAgentLaunch(request, creation.result)
      createdTarget.current = created
      await rememberChoices()
      await applyNotify(created.sessionName)
      openPane(created.paneId)
    } catch (createError) {
      const compatibilityError = createError instanceof TmuxAgentLaunchCompatibilityError
      if (compatibilityError) createdTarget.current = createError.response.created
      const detail = createError instanceof Error ? createError.message : 'Creating the session failed'
      setError(compatibilityError ? detail : createdTarget.current ? `Session ${createdTarget.current.sessionName} was created, but preferences could not be saved: ${detail}` : detail)
      setBusy(false)
    }
  }

  const ready = createdTarget.current || ((name.trim() || autoName) && !environmentPending && !checkingRepo && !cloudUnknown)

  return (
    <CreateSheet
      action={naming ? 'Skip' : createdTarget.current ? 'Open session' : 'Create'}
      actionEnabled={Boolean(naming || (ready && !busy && !uploads.uploading))}
      busy={busy && !naming}
      onAction={naming ? naming.skip : () => void submit()}
      onCancel={() => {
        cancelNaming.current?.()
        router.back()
      }}
      subtitle={host ? `on ${host.name}` : undefined}
      title="New session"
    >
      {error ? <FormError message={error} /> : null}

      {naming ? <Meta>Naming the session from your prompt… Skip to use its first words.</Meta> : null}

      <RowGroup>
        <TextRow label="Name" onChangeText={setName} placeholder={promptGiven ? 'Named from the prompt' : promptAccepted ? 'Optional with a prompt' : 'companion-app'} value={name} />
      </RowGroup>

      {promptAccepted ? (
        <View style={[styles.promptField, { backgroundColor: theme.surfaceRaised, borderColor: theme.border }]}>
          {uploads.attachments.length ? (
            <AttachmentStrip
              attachments={uploads.attachments}
              onRemove={(attachment) => {
                setAttachError(null)
                uploads.remove(attachment.key)
              }}
              style={styles.attachments}
            />
          ) : null}
          {clipboardImage.available ? (
            <PasteImageBar onDismiss={clipboardImage.dismiss} onError={setAttachError} onImage={pasteImage} />
          ) : null}
          <TextInput
            accessibilityLabel="Opening prompt"
            multiline
            onChangeText={setPrompt}
            onFocus={clipboardImage.recheck}
            placeholder={imagesAccepted ? 'Describe the task, or attach a screenshot…' : 'Describe the task…'}
            placeholderTextColor={theme.textDim}
            style={[styles.promptInput, { color: theme.text }]}
            value={prompt}
          />
          {imagesAccepted ? (
            <View style={styles.promptBar}>
              <IconButton disabled={busy} icon="paperclip" label="Attach images" onPress={() => void attach()} ref={attachButton} />
            </View>
          ) : null}
        </View>
      ) : null}
      {attachError ? (
        <View style={styles.attachError}>
          <Feather color={theme.red} name="alert-circle" size={13} />
          <Text accessibilityLiveRegion="polite" style={[styles.attachErrorText, { color: theme.red }]}>{attachError}</Text>
        </View>
      ) : null}
      {uploads.attachments.length && !imagesAccepted ? (
        <Meta>Only chats are sent images; pick a chat to include them.</Meta>
      ) : null}

      <SectionHeader label="Start with" />
      <RowGroup>
        <ValueRow label="Agent" onPress={openPicker('agent')} value={agentRow ? [agentRow.label, agentRow.tag].filter(Boolean).join(' · ') : 'Choose'} />
        {chatProvider ? (
          <ValueRow
            label="Model"
            onPress={shownModels.length > 1 ? openPicker('model') : undefined}
            value={selectedModel === 'default' ? 'Default model' : selectedModelOption?.displayName ?? selectedModel}
          />
        ) : null}
        {efforts.length ? <ValueRow label="Effort" onPress={openPicker('effort')} value={effort ? EFFORT_LABELS[effort] : 'Default'} /> : null}
        {fastAvailable ? <ToggleRow hint="Faster replies, higher usage" label="Fast mode" onChange={setFastPick} value={fast} /> : null}
        {chat ? (
          <ValueRow label="Permissions" onPress={openPicker('permissions')} value={permissionOptions.find((mode) => mode.value === permissionMode)?.label ?? permissionMode} />
        ) : null}
        {cursorCloud ? (
          <ValueRow label="Environment" onPress={openPicker('environment')} value={environment ? `${environment}${environmentPending ? ' · checking' : ''}` : 'Cursor default'} />
        ) : null}
      </RowGroup>
      {agent === 'cursor-chat' && (github || cloudUnknown) ? <Segmented onChange={setCursorRuntime} options={CURSOR_RUNTIMES} value={cursorRuntime} /> : null}
      {cloudUnknown ? (
        <Meta>This directory could not be checked, so it can't start in Cursor's cloud. <Text accessibilityRole="button" onPress={() => { setRepoProbe(null); setProbeRetry((count) => count + 1) }} style={{ color: theme.accent }}>Try again</Text></Meta>
      ) : null}
      {cursorCloud && environmentProblem ? (
        <Meta>{environmentProblem} <Text accessibilityRole="button" onPress={() => setEnvironmentRefresh((count) => count + 1)} style={{ color: theme.accent }}>Try again</Text></Meta>
      ) : null}
      {cursorCloud && github ? (
        <Meta>
          {environment ? `Repos and starting branches come from ${environment}.` : `${github.repoUrl.replace('https://github.com/', '')} · from ${github.ref}.`}
          {!environment && (!github.pushed || github.ahead > 0 || github.behind > 0) ? ` Cursor's cloud starts from ${github.remote}/${github.ref}; local commits that aren't pushed won't be there.` : ''}
        </Meta>
      ) : null}
      {agent === 'none' ? <Meta>Just the tmux session: nothing starts in it.</Meta> : null}
      {agent === 'shell' ? <Meta>The session opens an interactive shell and nothing is run in it.</Meta> : null}
      {agent === 'opencode' ? <Meta>OpenCode starts without an opening prompt.</Meta> : null}

      <SectionHeader label="Workspace" />
      <RowGroup>
        <ValueRow
          hint={selectedRepo ? selectedRepo.root : undefined}
          label="Repository"
          onPress={repos.length ? openPicker('repository') : undefined}
          value={selectedRepo?.name ?? (repos.length ? 'Choose' : 'None known')}
        />
        <TextRow
          label="Directory"
          mono
          onChangeText={(next) => {
            setDirectory(next)
            setPathEdit(null)
          }}
          placeholder="/Users/leo/code/commando"
          value={directory}
        />
      </RowGroup>

      {isRepo && !cursorCloud ? (
        <>
          <SectionHeader label="Worktree" />
          <RowGroup>
            <ToggleRow
              hint="Keeps the main checkout untouched"
              label="Create a worktree and branch"
              onChange={setWorktreeEnabled}
              value={worktreeEnabled}
            />
            {worktreeEnabled ? (
              <>
                <TextRow
                  label="Branch"
                  mono
                  onChangeText={setBranchEdit}
                  placeholder={autoName ? 'Named after the session' : 'feat/companion-app'}
                  value={branch}
                />
                <TextRow
                  label="Path"
                  mono
                  onChangeText={setPathEdit}
                  placeholder={defaultPath}
                  value={worktreePath}
                />
                <ValueRow label="From" value={baseLabel(repo)} />
                <TextRow
                  label="Preparation"
                  mono
                  onChangeText={setPrepareCommand}
                  placeholder="npm install"
                  value={prepareCommand}
                />
                <ToggleRow
                  hint={prepareCommand.trim() || 'Nothing to run yet'}
                  label="Run preparation"
                  onChange={setPrepareEnabled}
                  value={prepareEnabled}
                />
              </>
            ) : null}
          </RowGroup>
        </>
      ) : repo && !repo.isRepo ? (
        cloudUnknown ? null : <Meta>{directory} {probe?.failed ? 'could not be checked' : 'is not a git checkout'}, so no worktree can be created.</Meta>
      ) : null}

      <RowGroup>
        <ToggleRow
          label="Notify me when it needs input or finishes"
          onChange={setNotify}
          value={notify}
        />
      </RowGroup>

      <Text style={[styles.footnote, { color: theme.textDim }]}>
        Recent directories, per-repo preparation commands and how you last started a session (agent,
        model, fast mode, permissions and profile) are remembered on this device.
      </Text>

      <PickerSheet
        groups={pickerGroups()}
        note={pickerNote}
        onClose={() => setPicker((current) => ({ ...current, open: false }))}
        title={`${picker.kind[0]!.toUpperCase()}${picker.kind.slice(1)}`}
        visible={picker.open}
      />
    </CreateSheet>
  )
}

const styles = StyleSheet.create({
  promptField: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, gap: 8 },
  promptInput: { fontSize: 14, lineHeight: 20, minHeight: 92, textAlignVertical: 'top' },
  attachments: { paddingTop: 4 },
  promptBar: { flexDirection: 'row', alignItems: 'center', gap: 6, marginLeft: -6 },
  attachError: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  attachErrorText: { flex: 1, fontSize: 12.5, lineHeight: 17 },
  footnote: { fontSize: 12, lineHeight: 18 },
})
