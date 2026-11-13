import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import iptvLogo from '../../../assets/iptv-logo.svg'
import Hls, { type MediaPlaylist } from 'hls.js'
import mpegts from 'mpegts.js'
import {
  Bookmark,
  CalendarClock,
  CalendarDays,
  Captions,
  Check,
  ChevronDown,
  Clapperboard,
  Download,
  Clock3,
  Compass,
  Film,
  LockKeyhole,
  Maximize,
  Music2,
  Minimize,
  Pause,
  Play,
  PictureInPicture2,
  PanelsTopLeft,
  Radio,
  RotateCw,
  Search,
  Settings2,
  Tv,
  X,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { SUBTITLE_WINDOW_SECONDS, type PlaybackDiagnosticEntry, type PlaybackMediaDetails, type PlaybackRequest, type PlaybackSession, type PlaybackTrack, type ProviderCatalog, type ProviderCatalogItem, type ProviderContentKind, type ProviderEpgProgram, type ProviderEpisode, type ProviderLoadPhase, type ProviderLoadProgress, type ProviderLoadStatus, type ProviderMediaInfo, type ProviderStatus } from '../../shared/provider'
import {
  canAutomaticallyRecoverTranscode,
  isClearlyPrematureTranscodeEnd,
  MAX_AUTOMATIC_TRANSCODE_RECOVERY_ATTEMPTS,
} from '../../shared/playbackRecoveryPolicy'

type Section = 'Discover' | 'Live TV' | "What's on" | 'Movies' | 'Series' | 'Catch-up' | 'My list' | 'Search'
type Program = { title: string; kind: 'Live' | 'Movie' | 'Series'; detail: string; art: string; category: string; archiveAvailable: boolean; providerItem: boolean; catalogItem?: ProviderCatalogItem }
type ActivePlayback = { session: PlaybackSession; program: Program; request: PlaybackRequest; episode?: ProviderEpisode; catchupProgram?: ProviderEpgProgram; movieInfo?: ProviderMediaInfo }
type WatchProgress = {
  key: string
  kind: 'movie' | 'episode'
  parentId: string
  mediaId: string
  title: string
  episodeTitle: string
  season: string
  episodeNumber: string
  extension: string
  plot: string
  artworkUrl: string
  iconUrl: string
  categoryName: string
  durationSeconds: number
  positionSeconds: number
  updatedAt: number
}
type PendingResume = { program: Program; episode?: ProviderEpisode; movieInfo?: ProviderMediaInfo; progress: WatchProgress }
type StartupProgress = Record<ProviderLoadPhase, ProviderLoadStatus | 'pending'>
type PlayerTrackOption = PlaybackTrack & { source: 'embedded' | 'hls'; label: string }
type SubtitleCue = { start: number; end: number; text: string }

const initialStartupProgress: StartupProgress = { live: 'pending', movie: 'pending', series: 'pending', epg: 'pending' }
const RECENTLY_ADDED = '__recently_added__'
const FAVORITES_STORAGE_KEY = 'signal-favorites-v1'
const WATCH_PROGRESS_STORAGE_KEY = 'iptv-watch-progress-v1'
const PROVIDER_STORAGE_MIGRATION_KEY = 'iptv-provider-storage-migrated-v1'
const PLAYBACK_DIAGNOSTIC_LIMIT = 7_200
const VOD_TRANSCODE_STARTUP_BUFFER_SECONDS = 3
const VOD_TRANSCODE_STARTUP_BUFFER_TIMEOUT_MS = 8_000
const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone

const navigation: { label: Section; icon: typeof Compass }[] = [
  { label: 'Discover', icon: Compass },
  { label: 'Live TV', icon: Tv },
  { label: "What's on", icon: CalendarDays },
  { label: 'Movies', icon: Film },
  { label: 'Series', icon: Clapperboard },
  { label: 'Catch-up', icon: CalendarClock },
]
const libraryNavigation: { label: Section; icon: typeof Compass }[] = [
  { label: 'My list', icon: Bookmark },
  { label: 'Search', icon: Search },
]

const previewPrograms: Program[] = [
  { title: 'The Last Frontier', kind: 'Series', detail: 'S1 · E4  /  48 min', art: 'moss', category: 'Drama', archiveAvailable: false, providerItem: false },
  { title: 'Blue Meridian', kind: 'Movie', detail: '2025  /  1h 52m', art: 'ocean', category: 'Film', archiveAvailable: false, providerItem: false },
  { title: 'Night Shift', kind: 'Live', detail: 'LIVE  /  World News', art: 'coral', category: 'News', archiveAvailable: false, providerItem: false },
  { title: 'A Quiet Place', kind: 'Movie', detail: '2024  /  1h 41m', art: 'plum', category: 'Film', archiveAvailable: false, providerItem: false },
]

const posterStyles = ['moss', 'ocean', 'coral', 'plum']

function dateInTimezone(timestamp: number, timezone?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone || localTimezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(timestamp * 1000))
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

function parseSubtitleTimestamp(value: string): number | null {
  const parts = value.trim().replace(',', '.').split(':')
  if (parts.length < 2 || parts.length > 3) return null
  const seconds = Number(parts.pop())
  const minutes = Number(parts.pop())
  const hours = parts.length ? Number(parts.pop()) : 0
  if (![hours, minutes, seconds].every(Number.isFinite)) return null
  return hours * 3600 + minutes * 60 + seconds
}

function parseWebVtt(text: string): SubtitleCue[] {
  return text.replace(/^\uFEFF/, '').split(/\r?\n\r?\n/).flatMap((block) => {
    const lines = block.split(/\r?\n/)
    const timingLineIndex = lines.findIndex((line) => line.includes('-->'))
    if (timingLineIndex < 0) return []
    const timing = lines[timingLineIndex].match(/^\s*(\S+)\s+-->\s+(\S+)/)
    if (!timing) return []
    const start = parseSubtitleTimestamp(timing[1])
    const end = parseSubtitleTimestamp(timing[2])
    const cueText = lines.slice(timingLineIndex + 1).join('\n').replace(/<[^>]*>/g, '').trim()
    return start !== null && end !== null && end > start && cueText ? [{ start, end, text: cueText }] : []
  })
}

function toProgram(item: ProviderCatalogItem, index: number): Program {
  const kind = item.kind === 'live' ? 'Live' : item.kind === 'movie' ? 'Movie' : 'Series'
  return {
    title: item.title,
    kind,
    detail: item.categoryName,
    art: posterStyles[index % posterStyles.length],
    category: item.categoryName,
    archiveAvailable: item.archiveAvailable,
    providerItem: true,
    catalogItem: item,
  }
}

function guideSlots(programs: ProviderEpgProgram[], now: number): [ProviderEpgProgram | null, ProviderEpgProgram | null, ProviderEpgProgram | null] {
  const sorted = [...programs]
    .filter((program) => program.startTimestamp > 0 && program.endTimestamp > program.startTimestamp)
    .sort((left, right) => left.startTimestamp - right.startTimestamp)
  const currentIndex = sorted.findIndex((program) => program.startTimestamp <= now && program.endTimestamp > now)
  if (currentIndex < 0) return [null, sorted[0] ?? null, sorted[1] ?? null]
  return [sorted[currentIndex], sorted[currentIndex + 1] ?? null, sorted[currentIndex + 2] ?? null]
}

function scopedStorageKey(key: string, scope: string): string {
  return `${key}:${encodeURIComponent(scope)}`
}

function parseWatchProgress(value: string | null): WatchProgress[] {
  if (!value) return []
  const saved: unknown = JSON.parse(value)
  return Array.isArray(saved) ? saved.filter((entry): entry is WatchProgress =>
    Boolean(entry && typeof entry === 'object'
      && (entry.kind === 'movie' || entry.kind === 'episode')
      && typeof entry.parentId === 'string'
      && typeof entry.mediaId === 'string'
      && typeof entry.title === 'string'
      && Number.isFinite(entry.positionSeconds)
      && Number.isFinite(entry.durationSeconds)
      && entry.positionSeconds > 0
      && (entry.durationSeconds <= 0 || entry.positionSeconds < entry.durationSeconds - 20)),
  ) : []
}

function parseFavoriteKeys(value: string | null): string[] {
  if (!value) return []
  const stored: unknown = JSON.parse(value)
  return Array.isArray(stored)
    ? stored.filter((key): key is string => typeof key === 'string' && /^(live|movie|series):\d+$/.test(key))
    : []
}

function App(): JSX.Element {
  const [activeSection, setActiveSection] = useState<Section>('Discover')
  const [loginOpen, setLoginOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState('')
  const [providerStatus, setProviderStatus] = useState<ProviderStatus>({ connected: false, saved: false })
  const [providerStatusLoading, setProviderStatusLoading] = useState(true)
  const [catalog, setCatalog] = useState<ProviderCatalog | null>(null)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<Record<ProviderContentKind, string>>({ live: '', movie: '', series: '' })
  const [startupLoading, setStartupLoading] = useState(false)
  const [startupProgress, setStartupProgress] = useState<StartupProgress>(initialStartupProgress)
  const [playback, setPlayback] = useState<ActivePlayback | null>(null)
  const [hlsAudioTracks, setHlsAudioTracks] = useState<MediaPlaylist[]>([])
  const [hlsSubtitleTracks, setHlsSubtitleTracks] = useState<MediaPlaylist[]>([])
  const [embeddedTracks, setEmbeddedTracks] = useState<PlaybackTrack[]>([])
  const [streamMediaDetails, setStreamMediaDetails] = useState<PlaybackMediaDetails | null>(null)
  const [trackDiscoveryError, setTrackDiscoveryError] = useState('')
  const [trackDiscoveryLoading, setTrackDiscoveryLoading] = useState(false)
  const [embeddedSubtitleCues, setEmbeddedSubtitleCues] = useState<SubtitleCue[]>([])
  const [embeddedSubtitleTrackIndex, setEmbeddedSubtitleTrackIndex] = useState<number | null>(null)
  const [openTrackMenu, setOpenTrackMenu] = useState<'audio' | 'subtitle' | null>(null)
  const activePlaybackRef = useRef<ActivePlayback | null>(playback)
  activePlaybackRef.current = playback
  const closePlaybackRef = useRef<() => void>(() => {})
  const [playerPopoutDocument, setPlayerPopoutDocument] = useState<Document | null>(null)
  const playerPopoutWindowRef = useRef<Window | null>(null)
  const playerPopoutEventsCleanupRef = useRef<(() => void) | null>(null)
  const closingPlayerPopoutRef = useRef(false)
  const [playbackError, setPlaybackError] = useState('')
  const [trackStatus, setTrackStatus] = useState('')
  const [trackActionError, setTrackActionError] = useState('')
  const [channelEpg, setChannelEpg] = useState<ProviderEpgProgram[]>([])
  const [epgCache, setEpgCache] = useState<Record<string, ProviderEpgProgram[]>>({})
  const epgCacheRef = useRef(epgCache)
  const [epgLoading, setEpgLoading] = useState(false)
  const [epgError, setEpgError] = useState('')
  const [guideLoadingIds, setGuideLoadingIds] = useState<Set<string>>(() => new Set())
  const guideLoadingIdsRef = useRef(new Set<string>())
  const guideQueueRef = useRef<Array<{ item: ProviderCatalogItem; generation: number }>>([])
  const guideWorkerCountRef = useRef(0)
  const guideGenerationRef = useRef(0)
  const [guideErrors, setGuideErrors] = useState<Record<string, string>>({})
  const [guideNow, setGuideNow] = useState(() => Date.now() / 1000)
  const [selectedSeries, setSelectedSeries] = useState<Program | null>(null)
  const [seriesEpisodes, setSeriesEpisodes] = useState<ProviderEpisode[]>([])
  const [seriesDescription, setSeriesDescription] = useState('')
  const [watchProgress, setWatchProgress] = useState<WatchProgress[]>([])
  const watchProgressRef = useRef(watchProgress)
  const lastProgressSaveRef = useRef(0)
  const providerStorageScope = providerStatus.connected && providerStatus.serverUrl && providerStatus.username
    ? `${providerStatus.serverUrl}\u0000${providerStatus.username}`
    : 'unlinked'
  const providerStorageScopeRef = useRef(providerStorageScope)
  providerStorageScopeRef.current = providerStorageScope
  const [loadedStorageScope, setLoadedStorageScope] = useState<string | null>(null)
  const [pendingResume, setPendingResume] = useState<PendingResume | null>(null)
  const [selectedSeason, setSelectedSeason] = useState('')
  const [seriesLoading, setSeriesLoading] = useState(false)
  const [seriesError, setSeriesError] = useState('')
  const seriesRequestGenerationRef = useRef(0)
  const [favoriteKeys, setFavoriteKeys] = useState<string[]>([])
  const [selectedCatchupChannel, setSelectedCatchupChannel] = useState<Program | null>(null)
  const [archivePrograms, setArchivePrograms] = useState<ProviderEpgProgram[]>([])
  const [archiveLoading, setArchiveLoading] = useState(false)
  const [archiveError, setArchiveError] = useState('')
  const [archiveDate, setArchiveDate] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [loginError, setLoginError] = useState('')
  const [savingPlaybackHeaders, setSavingPlaybackHeaders] = useState(false)
  const [playbackHeaderError, setPlaybackHeaderError] = useState('')
  const [playbackHeaderNotice, setPlaybackHeaderNotice] = useState('')
  const [serverUrlDraft, setServerUrlDraft] = useState('')
  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const videoFrameRef = useRef<HTMLDivElement>(null)
  const lastPlaybackPositionRef = useRef<number | null>(null)
  const revealVideoControlsRef = useRef<() => void>(() => {})
  const audioFallbackAttempted = useRef(false)
  const videoFallbackAttempted = useRef(false)
  const subtitleRequestGenerationRef = useRef(0)
  const subtitleWindowStartRef = useRef(0)
  const subtitleWindowEndRef = useRef(0)
  const subtitleRefreshPendingRef = useRef(false)
  const mediaRecoveryAttempted = useRef(false)
  const playbackTokenRef = useRef<string | null>(null)
  const playbackEpgRequestRef = useRef(0)
  const playbackDiagnosticsRef = useRef<PlaybackDiagnosticEntry[]>([])
  const playbackDiagnosticTokensRef = useRef<string[]>([])
  const playbackDiagnosticsStartedAtRef = useRef(Date.now())
  const playbackDiagnosticsDroppedRef = useRef(0)
  const playbackSampleBaselineRef = useRef<{
    sampledAt: number
    currentTime: number
    totalVideoFrames: number | null
    droppedVideoFrames: number | null
  } | null>(null)
  const [diagnosticExporting, setDiagnosticExporting] = useState(false)
  const stallTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const automaticStallRetriesRef = useRef(0)
  const automaticTranscodeRecoveryAttemptsRef = useRef(0)
  const reconnectingPlaybackRef = useRef(false)
  const playbackStartedRef = useRef(false)
  const [playbackBuffering, setPlaybackBuffering] = useState(false)
  const [isPlaying, setIsPlaying] = useState(false)
  const [retryingPlayback, setRetryingPlayback] = useState(false)
  const [isMuted, setIsMuted] = useState(false)
  const [videoVolume, setVideoVolume] = useState(1)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [controlsVisible, setControlsVisible] = useState(true)
  const [videoClock, setVideoClock] = useState({ current: 0, duration: 0 })
  const [seekTarget, setSeekTarget] = useState<number | null>(null)
  const controlsTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  function recordPlaybackDiagnostic(
    event: string,
    details?: Record<string, string | number | boolean | null>,
  ): void {
    const activePlayback = activePlaybackRef.current
    const video = videoRef.current
    const buffered = video ? Array.from({ length: video.buffered.length }, (_, index) => ({
      start: video.buffered.start(index),
      end: video.buffered.end(index),
    })) : []
    const currentTime = video && Number.isFinite(video.currentTime) ? video.currentTime : 0
    const quality = video?.getVideoPlaybackQuality()
    const currentRange = buffered.find((range) => currentTime >= range.start && currentTime <= range.end)
    const entry: PlaybackDiagnosticEntry = {
      timestamp: new Date().toISOString(),
      elapsedMs: Date.now() - playbackDiagnosticsStartedAtRef.current,
      event,
      ...(activePlayback ? {
        playback: {
          kind: activePlayback.request.kind,
          title: activePlayback.program.title,
          format: activePlayback.session.format,
          transcoded: activePlayback.session.transcoded,
        },
      } : {}),
      ...(video ? {
        media: {
          currentTime,
          duration: Number.isFinite(video.duration) ? video.duration : null,
          paused: video.paused,
          ended: video.ended,
          seeking: video.seeking,
          readyState: video.readyState,
          networkState: video.networkState,
          errorCode: video.error?.code ?? null,
          buffered,
          bufferedAheadSeconds: currentRange ? Math.max(0, currentRange.end - currentTime) : null,
          totalVideoFrames: quality?.totalVideoFrames ?? null,
          droppedVideoFrames: quality?.droppedVideoFrames ?? null,
        },
      } : {}),
      ...(details ? { details } : {}),
    }
    playbackDiagnosticsRef.current.push(entry)
    if (playbackDiagnosticsRef.current.length > PLAYBACK_DIAGNOSTIC_LIMIT) {
      playbackDiagnosticsRef.current.shift()
      playbackDiagnosticsDroppedRef.current += 1
    }
  }

  async function exportPlaybackDiagnostics(): Promise<void> {
    if (playbackDiagnosticsRef.current.length === 0 || diagnosticExporting) return
    setDiagnosticExporting(true)
    try {
      const currentToken = activePlaybackRef.current?.session.token
      const tokens = [...new Set([
        ...playbackDiagnosticTokensRef.current,
        ...(currentToken ? [currentToken] : []),
      ])]
      const backendEntries = (await Promise.all(tokens.map((token) =>
        window.desktop.getPlaybackDiagnostics(token),
      ))).flat()
      const entries = [...playbackDiagnosticsRef.current, ...backendEntries]
        .sort((left, right) => left.timestamp.localeCompare(right.timestamp))
      const contents = JSON.stringify({
        application: 'IPTV',
        schemaVersion: 3,
        exportedAt: new Date().toISOString(),
        sampleIntervalMs: 1000,
        maxRendererEntries: PLAYBACK_DIAGNOSTIC_LIMIT,
        maxBackendEntriesPerSession: 2000,
        droppedEntryCount: playbackDiagnosticsDroppedRef.current,
        credentialsIncluded: false,
        fullStreamUrlsIncluded: false,
        providerDataIncluded: 'FFmpeg HTTP status and allowlisted response headers; configured playback-header presence only; FFmpeg version and exit details; sanitized bounded debug and packet-timestamp diagnostics; request and response-body cancellation state; MPEG-TS error categories and early-EOF recovery events; transcode throughput and host resource samples; renderer buffer, playhead and video-frame samples; response bodies, credentials, playback-header values and full stream URLs excluded',
        entries,
      }, null, 2)
      const saved = await window.desktop.exportPlaybackDiagnostics(contents)
      if (saved) setNotice('Playback diagnostics exported. Review the file before sharing it.')
    } catch (error) {
      console.error('Could not export playback diagnostics:', error)
      setNotice('Playback diagnostics could not be exported.')
    } finally {
      setDiagnosticExporting(false)
    }
  }

  function cacheChannelEpg(streamId: string, programs: ProviderEpgProgram[]): void {
    epgCacheRef.current = { ...epgCacheRef.current, [streamId]: programs }
    setEpgCache((current) => ({ ...current, [streamId]: programs }))
  }

  function resetGuideRequests(): void {
    guideGenerationRef.current += 1
    guideQueueRef.current = []
    guideLoadingIdsRef.current.clear()
    setGuideLoadingIds(new Set())
  }

  function saveWatchProgress(next: WatchProgress[]): void {
    watchProgressRef.current = next
    setWatchProgress(next)
    try {
      window.localStorage.setItem(
        scopedStorageKey(WATCH_PROGRESS_STORAGE_KEY, providerStorageScopeRef.current),
        JSON.stringify(next),
      )
    } catch (error) {
      console.error('Could not save watch progress:', error)
      setNotice('Watch progress could not be saved on this device.')
    }
  }

  function removeWatchProgress(key: string): void {
    saveWatchProgress(watchProgressRef.current.filter((entry) => entry.key !== key))
  }

  function openResumeChoice(progress: WatchProgress, program: Program): void {
    const episode: ProviderEpisode | undefined = progress.kind === 'episode'
      ? {
          id: progress.mediaId,
          title: progress.episodeTitle,
          season: progress.season,
          episodeNumber: progress.episodeNumber,
          extension: progress.extension,
          plot: progress.plot,
          artworkUrl: progress.artworkUrl,
          durationSeconds: progress.durationSeconds,
        }
      : undefined
    setPendingResume({ progress, program, episode })
  }

  function chooseResumeAction(resume: boolean): void {
    if (!pendingResume) return
    const { program, episode, movieInfo, progress } = pendingResume
    setPendingResume(null)
    const offset = resume ? progress.positionSeconds : 0
    if (!resume) removeWatchProgress(progress.key)
    void startPlayback(program, episode, undefined, offset, true, movieInfo)
  }

  function recordWatchProgress(activePlayback: ActivePlayback, positionSeconds: number, durationSeconds: number, force = false): void {
    if (!activePlayback.episode && activePlayback.program.kind !== 'Movie') return
    const now = Date.now()
    if (!force && now - lastProgressSaveRef.current < 5000) return
    const kind = activePlayback.episode ? 'episode' : 'movie'
    const mediaId = activePlayback.episode?.id ?? activePlayback.program.catalogItem?.id
    const parentId = activePlayback.program.catalogItem?.id
    if (!mediaId || !parentId) return
    const duration = durationSeconds > 0
      ? durationSeconds
      : activePlayback.episode?.durationSeconds ?? activePlayback.movieInfo?.durationSeconds ?? 0
    const position = Math.max(0, positionSeconds)
    const key = `${kind}:${mediaId}`
    if (duration > 0 && position >= duration - 20) {
      removeWatchProgress(key)
      lastProgressSaveRef.current = now
      return
    }
    if (position < 5) return

    const entry: WatchProgress = {
      key,
      kind,
      parentId,
      mediaId,
      title: activePlayback.program.title,
      episodeTitle: activePlayback.episode?.title ?? '',
      season: activePlayback.episode?.season ?? '',
      episodeNumber: activePlayback.episode?.episodeNumber ?? '',
      extension: activePlayback.episode?.extension ?? activePlayback.request.extension ?? '',
      plot: activePlayback.episode?.plot ?? '',
      artworkUrl: activePlayback.episode?.artworkUrl ?? '',
      iconUrl: activePlayback.program.catalogItem?.iconUrl ?? '',
      categoryName: activePlayback.program.category,
      durationSeconds: duration,
      positionSeconds: position,
      updatedAt: now,
    }
    const next = [entry, ...watchProgressRef.current.filter((saved) => saved.key !== key)]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, 30)
    lastProgressSaveRef.current = now
    saveWatchProgress(next)
  }

  function hideVideoControlsIfIdle(): void {
    setControlsVisible(false)
  }

  useEffect(() => {
    const playerDocument = playerPopoutDocument ?? document
    const updateFullscreen = (): void => {
      setIsFullscreen(playerDocument.fullscreenElement === videoFrameRef.current)
      revealVideoControlsRef.current()
    }
    playerDocument.addEventListener('fullscreenchange', updateFullscreen)
    return () => playerDocument.removeEventListener('fullscreenchange', updateFullscreen)
  }, [playerPopoutDocument])

  useEffect(() => {
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current)
    if (!playback || !isPlaying) {
      setControlsVisible(true)
      return
    }

    setControlsVisible(true)
    controlsTimeoutRef.current = setTimeout(hideVideoControlsIfIdle, 3000)
    return () => {
      if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current)
    }
  }, [playback, isPlaying])

  useEffect(() => {
    const progressKey = scopedStorageKey(WATCH_PROGRESS_STORAGE_KEY, providerStorageScope)
    const favoritesKey = scopedStorageKey(FAVORITES_STORAGE_KEY, providerStorageScope)
    try {
      if (providerStatus.connected && window.localStorage.getItem(PROVIDER_STORAGE_MIGRATION_KEY) !== 'complete') {
        if (window.localStorage.getItem(progressKey) === null) {
          const legacyProgress = window.localStorage.getItem(WATCH_PROGRESS_STORAGE_KEY)
          if (legacyProgress !== null) window.localStorage.setItem(progressKey, legacyProgress)
        }
        if (window.localStorage.getItem(favoritesKey) === null) {
          const legacyFavorites = window.localStorage.getItem(FAVORITES_STORAGE_KEY)
          if (legacyFavorites !== null) window.localStorage.setItem(favoritesKey, legacyFavorites)
        }
        window.localStorage.setItem(PROVIDER_STORAGE_MIGRATION_KEY, 'complete')
      }
      const progress = parseWatchProgress(window.localStorage.getItem(progressKey))
      const favorites = parseFavoriteKeys(window.localStorage.getItem(favoritesKey))
      watchProgressRef.current = progress
      setWatchProgress(progress)
      setFavoriteKeys(favorites)
    } catch (error) {
      console.error('Could not load provider-specific library data:', error)
      watchProgressRef.current = []
      setWatchProgress([])
      setFavoriteKeys([])
    }
    setLoadedStorageScope(providerStorageScope)
  }, [providerStorageScope, providerStatus.connected])

  useEffect(() => {
    if (loadedStorageScope !== providerStorageScope) return
    try {
      window.localStorage.setItem(
        scopedStorageKey(WATCH_PROGRESS_STORAGE_KEY, providerStorageScope),
        JSON.stringify(watchProgress),
      )
    } catch (error) {
      console.error('Could not save watch progress:', error)
      setNotice('Watch progress could not be saved on this device.')
    }
  }, [loadedStorageScope, providerStorageScope, watchProgress])

  useEffect(() => {
    if (loadedStorageScope !== providerStorageScope) return
    try {
      window.localStorage.setItem(scopedStorageKey(FAVORITES_STORAGE_KEY, providerStorageScope), JSON.stringify(favoriteKeys))
    } catch (error) {
      console.error('Could not save favourites:', error)
      setNotice('Favourites could not be saved on this device.')
    }
  }, [favoriteKeys, loadedStorageScope, providerStorageScope])

  async function refreshCatalog(showStartupScreen = false): Promise<void> {
    setCatalogLoading(true)
    setCatalogError('')
    resetGuideRequests()
    epgCacheRef.current = {}
    setEpgCache({})
    setGuideErrors({})
    if (showStartupScreen) {
      setStartupProgress(initialStartupProgress)
      setStartupLoading(true)
    }
    try {
      const nextCatalog = await window.desktop.loadStartupCatalog((progress: ProviderLoadProgress) => {
        setStartupProgress((current) => ({ ...current, [progress.phase]: progress.status }))
      })
      const preferredSelection = selectedCategoryIds
      const available = (kind: ProviderContentKind): string[] => nextCatalog.categories[kind].map((category) => category.id)
      const nextSelection: Record<ProviderContentKind, string> = {
        live: available('live').includes(preferredSelection.live) ? preferredSelection.live : nextCatalog.selectedCategoryIds.live,
        movie: preferredSelection.movie === RECENTLY_ADDED || available('movie').includes(preferredSelection.movie) ? preferredSelection.movie : nextCatalog.selectedCategoryIds.movie,
        series: preferredSelection.series === RECENTLY_ADDED || available('series').includes(preferredSelection.series) ? preferredSelection.series : nextCatalog.selectedCategoryIds.series,
      }
      setCatalog(nextCatalog)
      setSelectedCategoryIds(nextSelection)
      setChannelEpg(nextCatalog.initialEpg)
      setEpgError(nextCatalog.errors.epg ?? '')
      const initialEpgCache = nextCatalog.initialEpgChannelId ? { [nextCatalog.initialEpgChannelId]: nextCatalog.initialEpg } : {}
      epgCacheRef.current = initialEpgCache
      setEpgCache(initialEpgCache)
    } catch (error) {
      setCatalogError(error instanceof Error ? error.message : 'The provider catalog could not be loaded.')
    } finally {
      setCatalogLoading(false)
      if (showStartupScreen) setStartupLoading(false)
    }
  }

  function selectCategory(kind: ProviderContentKind, categoryId: string): void {
    if (!categoryId || categoryId === selectedCategoryIds[kind]) return
    setSelectedCategoryIds((current) => ({ ...current, [kind]: categoryId }))
  }

  function navigateToSection(section: Section): void {
    setActiveSection(section)
    if (section === 'Movies') setSelectedCategoryIds((current) => ({ ...current, movie: RECENTLY_ADDED }))
    if (section === 'Series') setSelectedCategoryIds((current) => ({ ...current, series: RECENTLY_ADDED }))
  }

  useEffect(() => {
    let disposed = false
    void window.desktop.getProviderStatus().then((status) => {
      if (disposed) return
      setProviderStatus(status)
      if (status.message) setNotice(status.message)
      if (status.connected) void refreshCatalog(true)
    }).catch(() => {
      if (!disposed) setNotice('Could not check the saved provider account.')
    }).finally(() => {
      if (!disposed) setProviderStatusLoading(false)
    })
    return () => { disposed = true }
  }, [])

  useEffect(() => {
    playbackTokenRef.current = playback?.session.token ?? null
  }, [playback])

  useEffect(() => {
    if (!playback) return
    playbackDiagnosticTokensRef.current = [
      ...playbackDiagnosticTokensRef.current.filter((token) => token !== playback.session.token),
      playback.session.token,
    ].slice(-20)
    recordPlaybackDiagnostic('playback-session-active')
    let expectedSampleAt = performance.now() + 1000
    const sampler = setInterval(() => {
      const sampledAt = performance.now()
      const video = videoRef.current
      const currentTime = video && Number.isFinite(video.currentTime) ? video.currentTime : 0
      const quality = video?.getVideoPlaybackQuality()
      const baseline = playbackSampleBaselineRef.current
      const intervalMs = baseline ? sampledAt - baseline.sampledAt : null
      const frameDelta = baseline && quality
        ? quality.totalVideoFrames - (baseline.totalVideoFrames ?? quality.totalVideoFrames)
        : null
      const droppedFrameDelta = baseline && quality
        ? quality.droppedVideoFrames - (baseline.droppedVideoFrames ?? quality.droppedVideoFrames)
        : null
      recordPlaybackDiagnostic('sample', {
        sampleIntervalMs: intervalMs === null ? null : Math.round(intervalMs),
        sampleTimerDelayMs: Math.max(0, Math.round(sampledAt - expectedSampleAt)),
        playheadDeltaSeconds: baseline ? Math.round((currentTime - baseline.currentTime) * 1000) / 1000 : null,
        videoFrameDelta: frameDelta,
        droppedFrameDelta,
        videoFramesPerSecond: frameDelta !== null && intervalMs && intervalMs > 0
          ? Math.round(frameDelta * 100_000 / intervalMs) / 100
          : null,
      })
      playbackSampleBaselineRef.current = {
        sampledAt,
        currentTime,
        totalVideoFrames: quality?.totalVideoFrames ?? null,
        droppedVideoFrames: quality?.droppedVideoFrames ?? null,
      }
      expectedSampleAt = sampledAt + 1000
    }, 1000)
    playbackSampleBaselineRef.current = null
    return () => {
      clearInterval(sampler)
      playbackSampleBaselineRef.current = null
    }
  }, [playback?.session.token])

  useEffect(() => {
    if (stallTimeoutRef.current) clearTimeout(stallTimeoutRef.current)
    stallTimeoutRef.current = null
    playbackStartedRef.current = false
    setPlaybackBuffering(false)
    return () => {
      if (stallTimeoutRef.current) clearTimeout(stallTimeoutRef.current)
      stallTimeoutRef.current = null
    }
  }, [playback?.session.token])

  useEffect(() => window.desktop.onPlayerPopoutClosed(() => {
    if (playerPopoutWindowRef.current) closePlaybackRef.current()
  }), [])

  useEffect(() => {
    const activePlayback = playback
    if (!activePlayback || (!activePlayback.episode && activePlayback.program.kind !== 'Movie')) return
    setEmbeddedTracks([])
    setStreamMediaDetails(null)
    const format = activePlayback.session.format.toLowerCase()
    if (format === 'm3u8' || format === 'm3u') return
    let cancelled = false
    setTrackDiscoveryLoading(true)
    setTrackStatus('Inspecting stream codecs and available tracks…')
    setTrackDiscoveryError('')
    void window.desktop.loadPlaybackTracks(activePlayback.session.token).then((result) => {
      if (cancelled || playbackTokenRef.current !== activePlayback.session.token) return
      setEmbeddedTracks(result.tracks)
      setStreamMediaDetails(result.mediaDetails ?? null)
      setTrackDiscoveryError(result.error ?? '')
      if (result.mediaDetails?.audioCodec === 'ac3' && !activePlayback.session.transcoded) retryAudioTranscode()
    }).catch((error: unknown) => {
      if (!cancelled && playbackTokenRef.current === activePlayback.session.token) {
        setTrackDiscoveryError(error instanceof Error ? error.message : 'Could not inspect this stream for alternate tracks.')
      }
    }).finally(() => {
      if (!cancelled && playbackTokenRef.current === activePlayback.session.token) {
        setTrackDiscoveryLoading(false)
        setTrackStatus('')
      }
    })
    return () => { cancelled = true }
  }, [playback?.session.token])

  useEffect(() => {
    if (!playback?.episode && playback?.program.kind !== 'Movie') return
    const saveBeforeUnload = (): void => {
      const video = videoRef.current
      if (!playback) return
      recordWatchProgress(
        playback,
        currentPlaybackPosition(playback),
        playback.session.durationSeconds || video?.duration || playback.episode?.durationSeconds || 0,
        true,
      )
    }
    window.addEventListener('beforeunload', saveBeforeUnload)
    return () => window.removeEventListener('beforeunload', saveBeforeUnload)
  }, [playback])

  useEffect(() => {
    if (!playback) return
    subtitleRequestGenerationRef.current += 1
    subtitleRefreshPendingRef.current = false
    subtitleWindowStartRef.current = 0
    subtitleWindowEndRef.current = 0
    const video = videoRef.current
    if (!video) return

    setHlsAudioTracks([])
    setHlsSubtitleTracks([])
    setTrackStatus('')
    const format = playback.session.format.toLowerCase()
    const isLive = playback.program.kind === 'Live' && !playback.catchupProgram
    const shouldPrimeInitialBuffer = !isLive
      && (playback.request.kind === 'movie' || playback.request.kind === 'episode')
      && playback.session.transcodeMode !== null
    if (format === 'm3u8' || format === 'm3u') {
      const hls = Hls.isSupported() ? new Hls({
        enableWorker: true,
        maxBufferLength: isLive ? 30 : 60,
        maxMaxBufferLength: isLive ? 60 : 120,
        manifestLoadingMaxRetry: 4,
        levelLoadingMaxRetry: 4,
        fragLoadingMaxRetry: 6,
      }) : null
      if (hls) {
        hlsRef.current = hls
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_event, data) => setHlsAudioTracks(data.audioTracks))
        hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_event, data) => setHlsSubtitleTracks(data.subtitleTracks))
        hls.on(Hls.Events.ERROR, (_event, data) => {
          recordPlaybackDiagnostic('hls-error', {
            type: data.type,
            fatal: data.fatal,
            details: data.details,
          })
          if (!data.fatal) return
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            attemptAutomaticPlaybackReconnect('hls-network-error')
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecoveryAttempted.current) {
            mediaRecoveryAttempted.current = true
            hls.recoverMediaError()
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && playback.session.transcodeMode !== 'full') {
            retryMediaTranscode()
          } else {
            setPlaybackError('The stream could not be played. It may be offline or use an unsupported format.')
          }
        })
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          void video.play().catch(handlePlayRejected)
        })
        hls.loadSource(playback.session.url)
        hls.attachMedia(video)
        return () => {
          if (hlsRef.current === hls) hlsRef.current = null
          hls.destroy()
          video.pause()
          video.removeAttribute('src')
          video.load()
          void window.desktop.closePlayback(playback.session.token)
        }
      }
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = playback.session.url
        void video.play().catch(handlePlayRejected)
      } else {
        setPlaybackError('This device cannot play HLS streams.')
      }
    } else if (format === 'ts' || format === 'm2ts') {
      if (!mpegts.isSupported()) {
        setPlaybackError('This device cannot play raw MPEG-TS streams.')
      } else {
        const transportStream = mpegts.createPlayer(
          { type: 'mpegts', isLive, url: playback.session.url },
          {
            enableWorker: true,
            enableStashBuffer: !isLive,
            ...(!isLive ? { stashInitialSize: 1024 * 1024 } : {}),
            ...(playback.session.transcodeMode ? {
              lazyLoad: false,
              autoCleanupSourceBuffer: true,
              autoCleanupMaxBackwardDuration: 180,
              autoCleanupMinBackwardDuration: 120,
            } : {}),
          },
        )
        transportStream.on(mpegts.Events.RECOVERED_EARLY_EOF, () => {
          recordPlaybackDiagnostic('mpegts-recovered-early-eof')
        })
        transportStream.on(mpegts.Events.ERROR, (type, details, info) => {
          const errorInfo = info && typeof info === 'object' ? info as Record<string, unknown> : null
          const infoCode = typeof errorInfo?.code === 'number' && Number.isFinite(errorInfo.code)
            ? errorInfo.code
            : null
          recordPlaybackDiagnostic('mpegts-error', {
            type,
            details: typeof details === 'string' ? details.slice(0, 128) : '',
            infoType: info === null ? 'null' : typeof info,
            infoCode,
          })
          if (type === mpegts.ErrorTypes.NETWORK_ERROR) {
            attemptAutomaticPlaybackReconnect('mpegts-network-error')
          } else if (type === mpegts.ErrorTypes.MEDIA_ERROR && playback.session.transcodeMode !== 'full') {
            retryMediaTranscode()
          } else {
            setPlaybackError(type === mpegts.ErrorTypes.MEDIA_ERROR
              ? 'The transport stream could not be decoded.'
              : 'The transport stream failed. It may be offline or use an unsupported format.')
          }
        })
        transportStream.attachMediaElement(video)
        transportStream.load()
        let bufferCheck: ReturnType<typeof setInterval> | null = null
        let bufferTimeout: ReturnType<typeof setTimeout> | null = null
        let cleanedUp = false
        if (shouldPrimeInitialBuffer) {
          setPlaybackBuffering(true)
          recordPlaybackDiagnostic('initial-buffering-started', {
            targetBufferSeconds: VOD_TRANSCODE_STARTUP_BUFFER_SECONDS,
            timeoutMs: VOD_TRANSCODE_STARTUP_BUFFER_TIMEOUT_MS,
          })
          let started = false
          const bufferedAheadSeconds = (): number => {
            const currentTime = video.currentTime
            for (let index = 0; index < video.buffered.length; index += 1) {
              const start = video.buffered.start(index)
              const end = video.buffered.end(index)
              if (currentTime >= start - 0.25 && currentTime <= end) {
                return Math.max(0, end - currentTime)
              }
            }
            return 0
          }
          const startPlayback = (reason: 'buffer-ready' | 'timeout'): void => {
            if (started || cleanedUp) return
            started = true
            if (bufferCheck !== null) clearInterval(bufferCheck)
            if (bufferTimeout !== null) clearTimeout(bufferTimeout)
            recordPlaybackDiagnostic('initial-buffering-complete', {
              reason,
              bufferedAheadSeconds: bufferedAheadSeconds(),
            })
            void Promise.resolve(transportStream.play()).catch(handlePlayRejected)
          }
          bufferCheck = setInterval(() => {
            if (bufferedAheadSeconds() >= VOD_TRANSCODE_STARTUP_BUFFER_SECONDS) {
              startPlayback('buffer-ready')
            }
          }, 100)
          bufferTimeout = setTimeout(() => startPlayback('timeout'), VOD_TRANSCODE_STARTUP_BUFFER_TIMEOUT_MS)
          if (bufferedAheadSeconds() >= VOD_TRANSCODE_STARTUP_BUFFER_SECONDS) {
            startPlayback('buffer-ready')
          }
        } else {
          void Promise.resolve(transportStream.play()).catch(handlePlayRejected)
        }
        return () => {
          cleanedUp = true
          if (bufferCheck !== null) clearInterval(bufferCheck)
          if (bufferTimeout !== null) clearTimeout(bufferTimeout)
          transportStream.destroy()
          video.pause()
          video.removeAttribute('src')
          video.load()
          void window.desktop.closePlayback(playback.session.token)
        }
      }
    } else {
      const mediaType = format === 'mp4' || format === 'm4v' ? 'video/mp4' : format === 'webm' ? 'video/webm' : ''
      if (!mediaType || !video.canPlayType(mediaType)) {
        setPlaybackError(`This device cannot play the provider's .${format} format.`)
      } else {
        video.src = playback.session.url
        void video.play().catch(handlePlayRejected)
      }
    }

    return () => {
      hlsRef.current = null
      video.pause()
      video.removeAttribute('src')
      video.load()
      void window.desktop.closePlayback(playback.session.token)
    }
  }, [playback])

  const activeCategoryKind: ProviderContentKind | null = activeSection === 'Live TV'
    || activeSection === "What's on"
    ? 'live'
    : activeSection === 'Movies'
      ? 'movie'
      : activeSection === 'Series'
        ? 'series'
        : null

  const providerItems = useMemo(() => {
    if (!catalog) return []
    if (activeSection === 'Discover') return [...catalog.live, ...catalog.movies, ...catalog.series].slice(0, 24)
    if (activeSection === 'My list') {
      return [...catalog.live, ...catalog.movies, ...catalog.series].filter((item) => favoriteKeys.includes(`${item.kind}:${item.id}`))
    }
    if (activeSection === 'Live TV') return catalog.live.filter((item) => !selectedCategoryIds.live || item.categoryId === selectedCategoryIds.live)
    if (activeSection === "What's on") return catalog.live.filter((item) => !selectedCategoryIds.live || item.categoryId === selectedCategoryIds.live)
    if (activeSection === 'Movies') {
      if (selectedCategoryIds.movie === RECENTLY_ADDED) {
        const cutoff = Date.now() / 1000 - 90 * 24 * 60 * 60
        return catalog.movies.filter((item) => item.addedTimestamp >= cutoff).sort((left, right) => right.addedTimestamp - left.addedTimestamp)
      }
      return catalog.movies.filter((item) => !selectedCategoryIds.movie || item.categoryId === selectedCategoryIds.movie)
    }
    if (activeSection === 'Series') {
      if (selectedCategoryIds.series === RECENTLY_ADDED) {
        const cutoff = Date.now() / 1000 - 90 * 24 * 60 * 60
        return catalog.series.filter((item) => item.addedTimestamp >= cutoff).sort((left, right) => right.addedTimestamp - left.addedTimestamp)
      }
      return catalog.series.filter((item) => !selectedCategoryIds.series || item.categoryId === selectedCategoryIds.series)
    }
    if (activeSection === 'Catch-up') return catalog.live.filter((item) => item.archiveAvailable)
    return []
  }, [activeSection, catalog, favoriteKeys, selectedCategoryIds])

  const categoryOptions = activeCategoryKind
    ? [
        ...(activeCategoryKind === 'movie' || activeCategoryKind === 'series' ? [{ id: RECENTLY_ADDED, name: 'Recently Added' }] : []),
        ...(catalog?.categories[activeCategoryKind] ?? []),
      ]
    : []
  const selectedCategoryId = activeCategoryKind ? selectedCategoryIds[activeCategoryKind] : ''

  const visiblePrograms = useMemo(() => {
    const sectionPrograms = providerStatus.connected
      ? providerItems.map(toProgram)
      : activeSection === 'Discover'
        ? previewPrograms
        : previewPrograms.filter((program) => {
            if (activeSection === 'Movies') return program.kind === 'Movie'
            if (activeSection === 'Series') return program.kind === 'Series'
            if (activeSection === 'Live TV') return program.kind === 'Live'
            if (activeSection === 'Catch-up') return program.kind === 'Live' || program.kind === 'Series'
            return false
          })
    return sectionPrograms
  }, [activeSection, providerItems, providerStatus.connected])
  const recentMovies = useMemo(
    () => [...(catalog?.movies ?? [])].filter((item) => item.addedTimestamp > 0)
      .sort((left, right) => right.addedTimestamp - left.addedTimestamp).slice(0, 5).map(toProgram),
    [catalog],
  )
  const recentSeries = useMemo(
    () => [...(catalog?.series ?? [])].filter((item) => item.addedTimestamp > 0)
      .sort((left, right) => right.addedTimestamp - left.addedTimestamp).slice(0, 5).map(toProgram),
    [catalog],
  )
  const continueWatching = useMemo(() => {
    if (!catalog) return []
    return watchProgress.flatMap((progress) => {
      const catalogItem = progress.kind === 'movie'
        ? catalog.movies.find((item) => item.id === progress.parentId)
        : catalog.series.find((item) => item.id === progress.parentId)
      return catalogItem ? [{ progress, program: toProgram(catalogItem, 0) }] : []
    }).sort((left, right) => right.progress.updatedAt - left.progress.updatedAt)
  }, [catalog, watchProgress])

  useEffect(() => {
    if (activeSection !== "What's on" || !providerStatus.connected) return
    const uncachedChannels = visiblePrograms
      .map((program) => program.catalogItem)
      .filter((item): item is ProviderCatalogItem => Boolean(item && item.kind === 'live'))
      .filter((item) => !Object.prototype.hasOwnProperty.call(epgCacheRef.current, item.id) && !guideLoadingIdsRef.current.has(item.id))
    if (uncachedChannels.length === 0) return

    for (const channel of uncachedChannels) guideLoadingIdsRef.current.add(channel.id)
    setGuideLoadingIds(new Set(guideLoadingIdsRef.current))
    guideQueueRef.current.push(...uncachedChannels.map((item) => ({ item, generation: guideGenerationRef.current })))

    const runQueuedLoads = (): void => {
      while (guideWorkerCountRef.current < 4 && guideQueueRef.current.length > 0) {
        const task = guideQueueRef.current.shift()!
        const { item: channel, generation } = task
        guideWorkerCountRef.current += 1
        void window.desktop.loadChannelEpg(channel.id).then((programs) => {
          if (generation === guideGenerationRef.current) {
            cacheChannelEpg(channel.id, programs)
            setGuideErrors((current) => {
              const next = { ...current }
              delete next[channel.id]
              return next
            })
          }
        }).catch((error: unknown) => {
          if (generation === guideGenerationRef.current) {
            setGuideErrors((current) => ({
              ...current,
              [channel.id]: error instanceof Error ? error.message : 'Could not load this channel guide.',
            }))
          }
        }).finally(() => {
          guideWorkerCountRef.current -= 1
          if (generation === guideGenerationRef.current) {
            guideLoadingIdsRef.current.delete(channel.id)
            setGuideLoadingIds(new Set(guideLoadingIdsRef.current))
          }
          runQueuedLoads()
        })
      }
    }

    runQueuedLoads()
  }, [activeSection, providerStatus.connected, visiblePrograms])

  useEffect(() => {
    if (activeSection !== "What's on") return
    setGuideNow(Date.now() / 1000)
    const timer = setInterval(() => setGuideNow(Date.now() / 1000), 60_000)
    return () => clearInterval(timer)
  }, [activeSection])

  const seriesSeasons = useMemo(
    () => [...new Set(seriesEpisodes.map((episode) => episode.season))].sort((left, right) => Number(left) - Number(right)),
    [seriesEpisodes],
  )
  const visibleSeason = seriesSeasons.includes(selectedSeason) ? selectedSeason : seriesSeasons[0] ?? ''

  const searchResults = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase()
    const matches = (items: ProviderCatalogItem[]): Program[] => normalizedQuery
      ? items.filter((item) => item.title.toLowerCase().includes(normalizedQuery)).map(toProgram)
      : []
    if (!catalog) return { live: [], series: [], movies: [], catchup: [] }
    return {
      live: matches(catalog.live),
      series: matches(catalog.series),
      movies: matches(catalog.movies),
      catchup: matches(catalog.live.filter((item) => item.archiveAvailable)),
    }
  }, [catalog, query])

  const sectionCatalogError = activeSection === 'Movies'
    ? catalog?.errors.movies
    : activeSection === 'Series'
      ? catalog?.errors.series
      : activeSection === 'Live TV' || activeSection === "What's on" || activeSection === 'Catch-up'
        ? catalog?.errors.live
        : Object.values(catalog?.errors ?? {}).filter(Boolean).join(' ')
  const nowTimestamp = Date.now() / 1000
  const currentProgram = channelEpg.find((program) =>
    program.startTimestamp <= nowTimestamp && program.endTimestamp > nowTimestamp,
  )
  const nextProgram = channelEpg
    .filter((program) => program.startTimestamp > nowTimestamp && program.endTimestamp > program.startTimestamp)
    .sort((left, right) => left.startTimestamp - right.startTimestamp)[0]

  function formatEpgTime(program: ProviderEpgProgram): string {
    const timestamp = program.startTimestamp || Date.parse(program.start) / 1000
    return Number.isFinite(timestamp) && timestamp > 0
      ? new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: localTimezone }).format(new Date(timestamp * 1000))
      : program.start
  }

  function formatProviderTimestamp(timestamp: number): string {
    return new Intl.DateTimeFormat(undefined, {
      hour: 'numeric', minute: '2-digit', timeZone: localTimezone,
    }).format(new Date(timestamp * 1000))
  }

  async function connectProvider(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    setConnecting(true)
    setLoginError('')

    try {
      const status = await window.desktop.connectProvider({
        serverUrl: String(values.get('serverUrl') ?? ''),
        username: String(values.get('username') ?? ''),
        password: String(values.get('password') ?? ''),
      })
      setProviderStatus(status)
      form.reset()
      setServerUrlDraft('')
      setLoginOpen(false)
      setNotice(`Connected to ${new URL(status.serverUrl ?? '').host}. Login encrypted and saved on this PC.`)
      void refreshCatalog(true)
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : 'Provider connection failed. Check your details and try again.')
    } finally {
      setConnecting(false)
    }
  }

  async function savePlaybackHeaders(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    setSavingPlaybackHeaders(true)
    setPlaybackHeaderError('')
    setPlaybackHeaderNotice('')

    try {
      const status = await window.desktop.updateProviderPlaybackHeaders({
        userAgent: String(values.get('userAgent') ?? ''),
        referer: String(values.get('referer') ?? ''),
        origin: String(values.get('origin') ?? ''),
      })
      setProviderStatus(status)
      setPlaybackHeaderNotice('Playback headers saved. Reopen the stream to apply them.')
    } catch (error) {
      setPlaybackHeaderError(error instanceof Error ? error.message : 'Playback headers could not be saved.')
    } finally {
      setSavingPlaybackHeaders(false)
    }
  }

  async function removeProvider(): Promise<void> {
    try {
      const status = await window.desktop.disconnectProvider()
      setProviderStatus(status)
      setCatalog(null)
      resetGuideRequests()
      epgCacheRef.current = {}
      setEpgCache({})
      setGuideErrors({})
      setCatalogError('')
      setLoginError('')
      setLoginOpen(false)
      setNotice('Saved provider login removed from this PC.')
    } catch {
      setLoginError('Could not remove the saved provider login.')
    }
  }

  function previewPlayback(title: string): void {
    setNotice(`${title} is preview artwork. Connect a provider to play content.`)
  }

  function closeSeriesDialog(): void {
    seriesRequestGenerationRef.current += 1
    setSelectedSeries(null)
    setSeriesLoading(false)
  }

  function toggleFavorite(item: ProviderCatalogItem): void {
    const key = `${item.kind}:${item.id}`
    setFavoriteKeys((current) => current.includes(key)
      ? current.filter((favorite) => favorite !== key)
      : [...current, key])
  }

  async function closePlaybackSession(token?: string | null): Promise<void> {
    if (!token) return
    try {
      await window.desktop.closePlayback(token)
    } catch {
      // Ignore stale-session cleanup failures; the stream has already been retired or is timing out.
    }
  }

  function retryAudioTranscode(): void {
    if (!playback || playback.session.transcoded || audioFallbackAttempted.current) return
    recordPlaybackDiagnostic('audio-transcode-retry-requested')
    audioFallbackAttempted.current = true
    const previousToken = playback.session.token
    setPlaybackError('Retrying with compatible AAC audio…')
    void window.desktop.openPlayback({ ...playback.request, forceAudioTranscode: true }).then(async (session) => {
      if (playbackTokenRef.current !== previousToken) {
        await closePlaybackSession(session.token)
        return
      }
      await closePlaybackSession(previousToken)
      playbackTokenRef.current = session.token
      setPlayback((current) => current ? {
        ...current,
        session,
        request: { ...current.request, forceAudioTranscode: true },
      } : current)
      setPlaybackError('')
    }).catch((error: unknown) => {
      recordPlaybackDiagnostic('audio-transcode-retry-failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
      setPlaybackError(error instanceof Error ? error.message : 'Audio compatibility retry failed.')
    })
  }

  function retryVideoTranscode(): void {
    if (!playback || playback.session.transcodeMode === 'full' || videoFallbackAttempted.current) return
    recordPlaybackDiagnostic('video-transcode-retry-requested')
    videoFallbackAttempted.current = true
    const previousToken = playback.session.token
    setPlaybackError('Retrying with compatible video and audio…')
    const request = {
      ...playback.request,
      forceAudioTranscode: undefined,
      forceVideoTranscode: true,
    }
    void window.desktop.openPlayback(request).then(async (session) => {
      if (playbackTokenRef.current !== previousToken) {
        await closePlaybackSession(session.token)
        return
      }
      await closePlaybackSession(previousToken)
      playbackTokenRef.current = session.token
      setPlayback((current) => current ? { ...current, session, request } : current)
      setPlaybackError('')
    }).catch((error: unknown) => {
      recordPlaybackDiagnostic('video-transcode-retry-failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
      setPlaybackError(error instanceof Error ? error.message : 'Video compatibility retry failed.')
    })
  }

  function retryMediaTranscode(): void {
    if (!playback) return
    if (playback.session.transcodeMode === null) retryAudioTranscode()
    else if (playback.session.transcodeMode === 'audio') retryVideoTranscode()
  }

  async function retryCurrentPlayback(): Promise<void> {
    await reconnectCurrentPlayback(false)
  }

  async function reconnectCurrentPlayback(automatic: boolean): Promise<void> {
    if (!playback || reconnectingPlaybackRef.current || retryingPlayback) return
    reconnectingPlaybackRef.current = true
    recordPlaybackDiagnostic(automatic ? 'automatic-reconnect-requested' : 'manual-reconnect-requested')
    const originalToken = playback.session.token
    const position = currentPlaybackPosition(playback)
    const request = requestAtCurrentPosition(playback, position)
    if (!automatic) {
      automaticStallRetriesRef.current = 0
      automaticTranscodeRecoveryAttemptsRef.current = 0
    }
    if (stallTimeoutRef.current) clearTimeout(stallTimeoutRef.current)
    stallTimeoutRef.current = null
    setPlaybackBuffering(false)
    setRetryingPlayback(true)
    setPlaybackError('Reconnecting to the provider stream…')
    try {
      const session = await window.desktop.openPlayback(request)
      if (playbackTokenRef.current !== originalToken) {
        await closePlaybackSession(session.token)
        return
      }
      await closePlaybackSession(originalToken)
      playbackTokenRef.current = session.token
      lastPlaybackPositionRef.current = position
      audioFallbackAttempted.current = false
      mediaRecoveryAttempted.current = false
      setPlayback((current) => current ? { ...current, session, request } : current)
      setPlaybackError('')
    } catch (error) {
      recordPlaybackDiagnostic('reconnect-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' })
      setPlaybackError(error instanceof Error ? error.message : 'Could not reconnect to this provider stream.')
    } finally {
      reconnectingPlaybackRef.current = false
      setRetryingPlayback(false)
    }
  }

  function attemptAutomaticPlaybackReconnect(reason: string): void {
    if (!playback || reconnectingPlaybackRef.current || retryingPlayback) return
    if (automaticStallRetriesRef.current >= 2) {
      recordPlaybackDiagnostic('automatic-reconnect-limit-reached', { reason })
      setPlaybackBuffering(false)
      setPlaybackError('The stream is still unavailable. Check your connection or retry the stream.')
      return
    }
    automaticStallRetriesRef.current += 1
    recordPlaybackDiagnostic('automatic-reconnect-triggered', { reason })
    void reconnectCurrentPlayback(true)
  }

  function handleVideoWaiting(): void {
    const video = videoRef.current
    if (!playbackStartedRef.current || !playback || !video || video.paused || stallTimeoutRef.current) return
    recordPlaybackDiagnostic('waiting-or-stalled')
    const token = playback.session.token
    setPlaybackBuffering(true)
    setPlaybackError('Buffering stream…')
    stallTimeoutRef.current = setTimeout(() => {
      stallTimeoutRef.current = null
      if (playbackTokenRef.current !== token || videoRef.current?.paused) {
        setPlaybackBuffering(false)
        return
      }
      attemptAutomaticPlaybackReconnect('playback-stall')
    }, 20_000)
  }

  function handleVideoPlaying(): void {
    recordPlaybackDiagnostic('playing')
    if (stallTimeoutRef.current) clearTimeout(stallTimeoutRef.current)
    stallTimeoutRef.current = null
    playbackStartedRef.current = true
    automaticStallRetriesRef.current = 0
    setPlaybackBuffering(false)
    setPlaybackError('')
    setIsPlaying(true)
  }

  function handleVideoPause(): void {
    recordPlaybackDiagnostic('pause')
    playbackStartedRef.current = false
    if (stallTimeoutRef.current) clearTimeout(stallTimeoutRef.current)
    stallTimeoutRef.current = null
    setPlaybackBuffering(false)
    setIsPlaying(false)
    if (playback) recordWatchProgress(playback, currentPlaybackPosition(playback), timelineDuration, true)
  }

  function handleVideoEnded(): void {
    if (!playback) return
    recordPlaybackDiagnostic('ended')
    const token = playback.session.token
    const expectedDurationSeconds = playback.session.durationSeconds || playback.request.durationSeconds || 0
    const positionSeconds = currentPlaybackPosition(playback)
    const remainingDurationSeconds = Math.max(0, expectedDurationSeconds - positionSeconds)
    const clearlyPrematureEnd = isClearlyPrematureTranscodeEnd(remainingDurationSeconds)
    const progressKey = `${playback.episode ? 'episode' : 'movie'}:${playback.episode?.id ?? playback.program.catalogItem?.id}`
    if (!playback.episode && playback.program.kind !== 'Movie') return
    if (!playback.session.transcodeMode) {
      removeWatchProgress(progressKey)
      return
    }
    void window.desktop.getPlaybackDiagnostics(token).then((entries) => {
      if (playbackTokenRef.current !== token) return
      const inputTruncated = entries.some((entry) => entry.event === 'transcode-input-truncated')
      const outputFailed = entries.some((entry) => entry.event === 'transcode-output-failed')
      if (canAutomaticallyRecoverTranscode(inputTruncated, remainingDurationSeconds, automaticTranscodeRecoveryAttemptsRef.current)) {
        automaticTranscodeRecoveryAttemptsRef.current += 1
        recordPlaybackDiagnostic('automatic-reconnect-triggered', {
          reason: inputTruncated ? 'transcode-input-truncated' : 'transcode-ended-before-expected-duration',
          attempt: automaticTranscodeRecoveryAttemptsRef.current,
          expectedDurationSeconds,
          positionSeconds,
          remainingDurationSeconds,
        })
        void reconnectCurrentPlayback(true)
      } else if (inputTruncated || outputFailed || clearlyPrematureEnd) {
        if (inputTruncated || clearlyPrematureEnd) {
          const reason = inputTruncated ? 'transcode-input-truncated' : 'transcode-ended-before-expected-duration'
          recordPlaybackDiagnostic('automatic-reconnect-limit-reached', {
            reason,
            expectedDurationSeconds,
            positionSeconds,
            remainingDurationSeconds,
          })
          setPlaybackError(`The stream ended early after ${MAX_AUTOMATIC_TRANSCODE_RECOVERY_ATTEMPTS} automatic resume attempts. Retry from your last position.`)
        } else {
          setPlaybackError('The stream or transcoder stopped before playback finished. Retry from your last position.')
        }
      } else {
        removeWatchProgress(progressKey)
      }
    }).catch((error: unknown) => {
      recordPlaybackDiagnostic('transcode-completion-check-failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
      setPlaybackError('Could not verify whether the provider stream finished. Retry the stream if the movie stopped early.')
    })
  }

  function handleVideoError(error: MediaError | null): void {
    if (!playback) return
    recordPlaybackDiagnostic('media-error', { errorCode: error?.code ?? 0 })
    if (error?.code === MediaError.MEDIA_ERR_NETWORK) {
      attemptAutomaticPlaybackReconnect('media-network-error')
      return
    }
    if ((error?.code === MediaError.MEDIA_ERR_DECODE || error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED)
      && playback.session.transcodeMode !== 'full') {
      retryMediaTranscode()
      return
    }
    const reason = error?.code === MediaError.MEDIA_ERR_NETWORK
      ? 'network error'
      : error?.code === MediaError.MEDIA_ERR_DECODE
        ? 'decoder rejected the stream'
        : error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
          ? 'unsupported media format'
          : 'media playback error'
    setPlaybackError(`Playback stopped: ${reason}. The provider may have ended the stream or used an unsupported codec.`)
  }

  function handlePlayRejected(error: unknown, message = 'Press Play to start this stream.'): void {
    const errorName = error instanceof Error ? error.name : 'UnknownError'
    recordPlaybackDiagnostic('play-rejected', { errorName })
    setPlaybackError(message)
  }

  async function startPlayback(
    program: Program,
    episode?: ProviderEpisode,
    catchupProgram?: ProviderEpgProgram,
    startOffsetSeconds = 0,
    skipResumePrompt = false,
    suppliedMovieInfo?: ProviderMediaInfo,
  ): Promise<void> {
    const item = program.catalogItem
    if (!item) return
    const guideRequestGeneration = ++playbackEpgRequestRef.current
    setPlaybackError('')
    setTrackStatus('')
    setTrackActionError('')
    setEmbeddedSubtitleCues([])
    setEmbeddedSubtitleTrackIndex(null)
    setEmbeddedTracks([])
    setStreamMediaDetails(null)
    setTrackDiscoveryError('')
    setOpenTrackMenu(null)
    setTrackDiscoveryLoading(false)
    audioFallbackAttempted.current = false
    videoFallbackAttempted.current = false
    automaticTranscodeRecoveryAttemptsRef.current = 0
    setChannelEpg([])
    setEpgError('')
    setEpgLoading(item.kind === 'live' && !catchupProgram)
    setRetryingPlayback(false)
    mediaRecoveryAttempted.current = false
    try {
      let movieInfo: ProviderMediaInfo | undefined = suppliedMovieInfo
      if (item.kind === 'movie' && !episode && !movieInfo) {
        try {
          movieInfo = await window.desktop.loadVodInfo(item.id)
        } catch {
          movieInfo = undefined
        }
      }
      const durationSeconds = catchupProgram
        ? catchupProgram.endTimestamp - catchupProgram.startTimestamp
        : episode?.durationSeconds ?? movieInfo?.durationSeconds ?? 0
      if (!skipResumePrompt && !catchupProgram && (episode || item.kind === 'movie')) {
        const progressKey = `${episode ? 'episode' : 'movie'}:${episode?.id ?? item.id}`
        const savedProgress = watchProgressRef.current.find((entry) => entry.key === progressKey)
        if (savedProgress && savedProgress.positionSeconds > 15
          && (savedProgress.durationSeconds <= 0 || savedProgress.positionSeconds < savedProgress.durationSeconds - 20)) {
          setPendingResume({ program, episode, movieInfo, progress: savedProgress })
          setEpgLoading(false)
          return
        }
      }
      const request: PlaybackRequest = {
        kind: catchupProgram ? 'catchup' : episode ? 'episode' : item.kind === 'live' ? 'live' : 'movie',
        id: episode?.id ?? item.id,
        extension: episode?.extension || movieInfo?.extension || item.containerExtension || (catchupProgram ? 'ts' : undefined),
        durationSeconds,
        ...(startOffsetSeconds > 0 ? { startOffsetSeconds } : {}),
        ...(catchupProgram ? { startTimestamp: catchupProgram.startTimestamp, endTimestamp: catchupProgram.endTimestamp } : {}),
      }
      recordPlaybackDiagnostic('open-requested', {
        kind: request.kind,
        format: request.extension ?? 'provider-default',
        startOffsetSeconds: request.startOffsetSeconds ?? 0,
      })
      const previousToken = playbackTokenRef.current
      const session = await window.desktop.openPlayback(request)
      if (previousToken) {
        await closePlaybackSession(previousToken)
      }
      playbackTokenRef.current = session.token
      lastPlaybackPositionRef.current = startOffsetSeconds
      setPlayback({ session, program, request, episode, catchupProgram, movieInfo })
      setVideoClock({ current: 0, duration: session.durationSeconds || durationSeconds })
      setSelectedSeries(null)
      setSelectedCatchupChannel(null)
      if (item.kind === 'live' && !catchupProgram) {
        const cachedEpg = epgCache[item.id]
        if (cachedEpg) {
          setChannelEpg(cachedEpg)
          setEpgLoading(false)
        } else {
          void window.desktop.loadChannelEpg(item.id).then((epg) => {
            if (guideRequestGeneration === playbackEpgRequestRef.current
              && playbackTokenRef.current === session.token) {
              cacheChannelEpg(item.id, epg)
              setChannelEpg(epg)
            }
          }).catch((error: unknown) => {
            if (guideRequestGeneration === playbackEpgRequestRef.current
              && playbackTokenRef.current === session.token) {
              setEpgError(error instanceof Error ? error.message : 'Channel guide information is unavailable.')
            }
          }).finally(() => {
            if (guideRequestGeneration === playbackEpgRequestRef.current
              && playbackTokenRef.current === session.token) setEpgLoading(false)
          })
        }
      }
    } catch (error) {
      recordPlaybackDiagnostic('open-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' })
      setEpgLoading(false)
      setNotice(error instanceof Error ? error.message : 'Could not open this provider stream.')
    }
  }

  async function openProgram(program: Program, openCatchup = false): Promise<void> {
    if (!program.providerItem || !program.catalogItem) {
      previewPlayback(program.title)
      return
    }

    if ((openCatchup || activeSection === 'Catch-up') && program.catalogItem.kind === 'live') {
      setSelectedCatchupChannel(program)
      setArchivePrograms([])
      setArchiveDate('')
      setArchiveError('')
      setArchiveLoading(true)
      try {
        const guide = await window.desktop.loadChannelArchiveEpg(program.catalogItem.id)
        const pastPrograms = guide.filter((item) => item.startTimestamp > 0 && item.endTimestamp > item.startTimestamp && item.endTimestamp <= Date.now() / 1000)
        setArchivePrograms(pastPrograms)
        const dates = [...new Set(pastPrograms.map((item) => dateInTimezone(item.startTimestamp, localTimezone)))].sort().reverse()
        setArchiveDate(dates[0] ?? '')
        if (pastPrograms.length === 0) setArchiveError('The provider returned no past catch-up programmes for this channel.')
      } catch (error) {
        setArchiveError(error instanceof Error ? error.message : 'Could not load this channel archive guide.')
      } finally {
        setArchiveLoading(false)
      }
      return
    }

    if (program.catalogItem.kind === 'series') {
      const requestGeneration = ++seriesRequestGenerationRef.current
      setSelectedSeries(program)
      setSeriesEpisodes([])
      setSeriesDescription('')
      setSelectedSeason('')
      setSeriesError('')
      setSeriesLoading(true)
      try {
        const details = await window.desktop.loadSeriesEpisodes(program.catalogItem.id)
        if (requestGeneration !== seriesRequestGenerationRef.current) return
        setSeriesEpisodes(details.episodes)
        setSeriesDescription(details.plot)
      } catch (error) {
        if (requestGeneration === seriesRequestGenerationRef.current) {
          setSeriesError(error instanceof Error ? error.message : 'Could not load this series episodes.')
        }
      } finally {
        if (requestGeneration === seriesRequestGenerationRef.current) setSeriesLoading(false)
      }
      return
    }

    await startPlayback(program)
  }

  function currentPlaybackPosition(activePlayback: ActivePlayback): number {
    const video = videoRef.current
    if (!video || !Number.isFinite(video.currentTime)) return lastPlaybackPositionRef.current ?? timelinePosition
    const position = activePlayback.catchupProgram
      ? activePlayback.request.startTimestamp! - activePlayback.catchupProgram.startTimestamp + video.currentTime
      : activePlayback.session.transcoded
        ? (activePlayback.request.startOffsetSeconds ?? 0) + video.currentTime
        : video.currentTime
    if (video.readyState === HTMLMediaElement.HAVE_NOTHING || video.currentTime === 0 && (activePlayback.request.startOffsetSeconds ?? 0) > 0) {
      return lastPlaybackPositionRef.current ?? Math.max(0, position)
    }
    return Math.max(0, position)
  }

  function requestAtCurrentPosition(activePlayback: ActivePlayback, position: number): PlaybackRequest {
    if (activePlayback.catchupProgram) {
      const duration = activePlayback.catchupProgram.endTimestamp - activePlayback.catchupProgram.startTimestamp
      const startTimestamp = activePlayback.catchupProgram.startTimestamp + Math.min(position, Math.max(0, duration - 1))
      return {
        ...activePlayback.request,
        startTimestamp,
        endTimestamp: activePlayback.catchupProgram.endTimestamp,
        durationSeconds: Math.max(1, activePlayback.catchupProgram.endTimestamp - startTimestamp),
        startOffsetSeconds: undefined,
      }
    }
    if (activePlayback.program.kind === 'Live') return activePlayback.request
    return { ...activePlayback.request, startOffsetSeconds: position }
  }

  function preparePlayerPopout(popup: Window): void {
    const popupDocument = popup.document
    popupDocument.title = 'IPTV Player'
    popupDocument.documentElement.lang = document.documentElement.lang || 'en'
    popupDocument.head.replaceChildren()
    for (const node of document.head.querySelectorAll('meta[name="viewport"], link[rel="stylesheet"], style')) {
      const clone = node.cloneNode(true)
      if (node instanceof HTMLLinkElement && clone instanceof HTMLLinkElement) clone.href = node.href
      popupDocument.head.appendChild(clone)
    }
    popupDocument.documentElement.classList.add('iptv-player-popout-document')
    popupDocument.body.className = 'iptv-player-popout'
    popupDocument.body.replaceChildren()
    const revealControls = (): void => revealVideoControlsRef.current()
    popupDocument.addEventListener('pointermove', revealControls, { passive: true })
    popupDocument.addEventListener('mousemove', revealControls, { passive: true })
    popupDocument.addEventListener('keydown', revealControls)
    popup.addEventListener('resize', revealControls)
    popup.visualViewport?.addEventListener('resize', revealControls)
    playerPopoutEventsCleanupRef.current = () => {
      popupDocument.documentElement.classList.remove('iptv-player-popout-document')
      popupDocument.removeEventListener('pointermove', revealControls)
      popupDocument.removeEventListener('mousemove', revealControls)
      popupDocument.removeEventListener('keydown', revealControls)
      popup.removeEventListener('resize', revealControls)
      popup.visualViewport?.removeEventListener('resize', revealControls)
    }
  }

  async function popOutPlayer(): Promise<void> {
    if (!playback || playerPopoutWindowRef.current || !videoRef.current) return
    const popup = window.open('about:blank', 'iptv-player', 'popup,width=1280,height=820,resizable=yes')
    if (!popup) {
      setNotice('The player window could not be opened.')
      return
    }
    playerPopoutWindowRef.current = popup
    preparePlayerPopout(popup)
    try {
      const position = currentPlaybackPosition(playback)
      lastPlaybackPositionRef.current = position
      recordWatchProgress(playback, position, timelineDuration, true)
      videoRef.current?.pause()
      const request = requestAtCurrentPosition(playback, position)
      const previousToken = playback.session.token
      const session = await window.desktop.openPlayback(request)
      if (popup.closed || playerPopoutWindowRef.current !== popup) {
        await closePlaybackSession(session.token)
        return
      }
      await closePlaybackSession(previousToken)
      playbackTokenRef.current = session.token
      lastPlaybackPositionRef.current = position
      setVideoClock({ current: 0, duration: session.durationSeconds || request.durationSeconds || 0 })
      setSeekTarget(null)
      setPlayback((current) => current ? { ...current, session, request } : current)
      setPlayerPopoutDocument(popup.document)
    } catch (error) {
      playerPopoutEventsCleanupRef.current?.()
      playerPopoutEventsCleanupRef.current = null
      playerPopoutWindowRef.current = null
      closingPlayerPopoutRef.current = true
      popup.close()
      setTimeout(() => { closingPlayerPopoutRef.current = false }, 0)
      void videoRef.current?.play().catch((error: unknown) => handlePlayRejected(error, 'Press Play to resume this stream.'))
      setPlaybackError(error instanceof Error ? error.message : 'Could not move the player to a separate window.')
    }
  }

  async function returnPlayerToMain(popup = playerPopoutWindowRef.current): Promise<void> {
    if (!popup || playerPopoutWindowRef.current !== popup || !playback) return
    const position = currentPlaybackPosition(playback)
    lastPlaybackPositionRef.current = position
    recordWatchProgress(playback, position, timelineDuration, true)
    videoRef.current?.pause()
    const request = requestAtCurrentPosition(playback, position)
    let returnedToMain = false
    try {
      const previousToken = playback.session.token
      const session = await window.desktop.openPlayback(request)
      if (playerPopoutWindowRef.current !== popup) {
        await closePlaybackSession(session.token)
        return
      }
      await closePlaybackSession(previousToken)
      playbackTokenRef.current = session.token
      lastPlaybackPositionRef.current = position
      setVideoClock({ current: 0, duration: session.durationSeconds || request.durationSeconds || 0 })
      setSeekTarget(null)
      setPlayback((current) => current ? { ...current, session, request } : current)
      returnedToMain = true
    } catch (error) {
      void videoRef.current?.play().catch((error: unknown) => handlePlayRejected(error, 'Press Play to resume this stream.'))
      setPlaybackError(error instanceof Error ? error.message : 'Could not return the player to the main window.')
    } finally {
      if (playerPopoutWindowRef.current === popup && (returnedToMain || popup.closed)) {
        playerPopoutEventsCleanupRef.current?.()
        playerPopoutEventsCleanupRef.current = null
        playerPopoutWindowRef.current = null
        setPlayerPopoutDocument(null)
        if (!popup.closed) {
          closingPlayerPopoutRef.current = true
          setTimeout(() => {
            if (!popup.closed) popup.close()
            closingPlayerPopoutRef.current = false
          }, 50)
        }
      }
    }
  }

  function closePlayback(): void {
    playbackEpgRequestRef.current += 1
    subtitleRequestGenerationRef.current += 1
    subtitleRefreshPendingRef.current = false
    subtitleWindowStartRef.current = 0
    subtitleWindowEndRef.current = 0
    const activePlayback = activePlaybackRef.current
    if (activePlayback && (activePlayback.episode || activePlayback.program.kind === 'Movie')) {
      const duration = activePlayback.session.durationSeconds
        || videoRef.current?.duration
        || activePlayback.episode?.durationSeconds
        || activePlayback.movieInfo?.durationSeconds
        || 0
      recordWatchProgress(activePlayback, currentPlaybackPosition(activePlayback), duration, true)
    }
    const popup = playerPopoutWindowRef.current
    playerPopoutWindowRef.current = null
    playerPopoutEventsCleanupRef.current?.()
    playerPopoutEventsCleanupRef.current = null
    activePlaybackRef.current = null
    setPlayerPopoutDocument(null)
    if (popup && !popup.closed) {
      closingPlayerPopoutRef.current = true
      setTimeout(() => {
        if (!popup.closed) popup.close()
        closingPlayerPopoutRef.current = false
      }, 50)
    }
    playbackTokenRef.current = null
    setPlayback(null)
    setChannelEpg([])
    setPlaybackError('')
    setTrackStatus('')
    setTrackActionError('')
    setEmbeddedSubtitleCues([])
    setEmbeddedSubtitleTrackIndex(null)
    setIsPlaying(false)
    setVideoClock({ current: 0, duration: 0 })
    setSeekTarget(null)
  }

  closePlaybackRef.current = closePlayback

  function toggleVideoPlayback(): void {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      recordPlaybackDiagnostic('user-play-requested')
      void video.play().catch(handlePlayRejected)
    } else {
      recordPlaybackDiagnostic('user-pause-requested')
      video.pause()
    }
  }

  function toggleVideoMute(): void {
    const video = videoRef.current
    if (!video) return
    if (video.muted && video.volume === 0) {
      video.volume = 0.5
      setVideoVolume(0.5)
    }
    video.muted = !video.muted
  }

  function updateVideoVolume(volume: number): void {
    const video = videoRef.current
    if (!video) return
    video.volume = volume
    video.muted = volume === 0
    setVideoVolume(volume)
  }

  function revealVideoControls(): void {
    setControlsVisible(true)
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current)
    if (playback && isPlaying) {
      controlsTimeoutRef.current = setTimeout(hideVideoControlsIfIdle, 3000)
    }
  }

  revealVideoControlsRef.current = revealVideoControls

  async function toggleVideoFullscreen(): Promise<void> {
    const frame = videoFrameRef.current
    if (!frame) return
    const playerDocument = frame.ownerDocument
    try {
      if (playerDocument.fullscreenElement === frame) await playerDocument.exitFullscreen()
      else await frame.requestFullscreen()
    } catch (error) {
      setPlaybackError(error instanceof Error ? error.message : 'Could not change fullscreen mode.')
    }
  }

  function seekPlayback(targetSeconds: number): void {
    if (!playback) return
    const duration = playback.catchupProgram
      ? playback.catchupProgram.endTimestamp - playback.catchupProgram.startTimestamp
      : playback.session.durationSeconds || videoClock.duration
    if (duration <= 0) return
    const target = Math.max(0, Math.min(duration - 1, targetSeconds))
    const video = videoRef.current
    const basePosition = playback.catchupProgram
      ? playback.request.startTimestamp! - playback.catchupProgram.startTimestamp
      : playback.request.startOffsetSeconds ?? 0
    const mediaPosition = target - basePosition

    if (video && Number.isFinite(video.duration) && video.duration > 0 && !playback.session.transcoded && mediaPosition >= 0 && mediaPosition < video.duration) {
      lastPlaybackPositionRef.current = target
      video.currentTime = mediaPosition
      setSeekTarget(null)
      return
    }

    const request: PlaybackRequest = playback.catchupProgram
      ? {
          ...playback.request,
          startTimestamp: playback.catchupProgram.startTimestamp + target,
          startOffsetSeconds: 0,
        }
      : { ...playback.request, startOffsetSeconds: target }
    lastPlaybackPositionRef.current = target
    setPlaybackError('Seeking…')
    void window.desktop.openPlayback(request).then((session) => {
      lastPlaybackPositionRef.current = target
      setPlayback((current) => current ? { ...current, session, request } : current)
      setVideoClock({ current: 0, duration: session.durationSeconds || duration })
      setPlaybackError('')
      setSeekTarget(null)
    }).catch((error: unknown) => {
      setPlaybackError(error instanceof Error ? error.message : 'Could not seek to that position.')
      setSeekTarget(null)
    })
  }

  const timelineDuration = playback
    ? playback.catchupProgram
      ? playback.catchupProgram.endTimestamp - playback.catchupProgram.startTimestamp
      : playback.session.durationSeconds || videoClock.duration
    : 0
  const timelinePosition = playback
    ? playback.catchupProgram
      ? playback.request.startTimestamp! - playback.catchupProgram.startTimestamp + videoClock.current
      : (playback.request.startOffsetSeconds ?? 0) + videoClock.current
    : 0
  const activeSubtitleCue = embeddedSubtitleCues.find((cue) => timelinePosition >= cue.start && timelinePosition < cue.end)

  async function loadEmbeddedSubtitle(trackIndex: number, startOffsetSeconds: number, announce: boolean): Promise<void> {
    if (!playback || subtitleRefreshPendingRef.current) return
    const requestGeneration = ++subtitleRequestGenerationRef.current
    const playbackToken = playback.session.token
    subtitleRefreshPendingRef.current = true
    if (announce) {
      setTrackActionError('')
      setTrackStatus('Loading subtitle track…')
    }
    try {
      const subtitles = await window.desktop.loadPlaybackSubtitle(playbackToken, trackIndex, startOffsetSeconds)
      if (subtitleRequestGenerationRef.current !== requestGeneration || playbackTokenRef.current !== playbackToken) return
      setEmbeddedSubtitleCues(parseWebVtt(subtitles))
      setEmbeddedSubtitleTrackIndex(trackIndex)
      subtitleWindowStartRef.current = startOffsetSeconds
      subtitleWindowEndRef.current = startOffsetSeconds + SUBTITLE_WINDOW_SECONDS
      if (announce) setTrackStatus('')
    } catch (error) {
      if (subtitleRequestGenerationRef.current !== requestGeneration) return
      setTrackActionError(error instanceof Error ? error.message : 'Could not load this subtitle track.')
      if (announce) setTrackStatus('')
    } finally {
      if (subtitleRequestGenerationRef.current === requestGeneration) subtitleRefreshPendingRef.current = false
    }
  }

  function handleVideoTimeUpdate(event: SyntheticEvent<HTMLVideoElement>): void {
    if (!playback) return
    const currentTime = event.currentTarget.currentTime
    const offset = playback.request.startOffsetSeconds ?? 0
    const actualPosition = playback.session.transcoded ? offset + currentTime : currentTime
    const relativeTime = playback.session.transcoded ? currentTime : Math.max(0, currentTime - offset)
    lastPlaybackPositionRef.current = actualPosition
    setVideoClock((current) => ({ ...current, current: relativeTime }))
    recordWatchProgress(playback, actualPosition, timelineDuration)
    if (embeddedSubtitleTrackIndex !== null
      && (actualPosition < subtitleWindowStartRef.current || actualPosition >= subtitleWindowEndRef.current - 15)
      && !subtitleRefreshPendingRef.current) {
      void loadEmbeddedSubtitle(embeddedSubtitleTrackIndex, actualPosition, false)
    }
  }

  function formatPlaybackTime(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds))
    const hours = Math.floor(total / 3600)
    const minutes = Math.floor((total % 3600) / 60)
    const remainingSeconds = total % 60
    return hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`
      : `${minutes}:${String(remainingSeconds).padStart(2, '0')}`
  }

  function formatCodecName(codec: string): string {
    const codecNames: Record<string, string> = {
      ac3: 'AC-3',
      eac3: 'E-AC-3',
      h264: 'H.264 / AVC',
      hevc: 'H.265 / HEVC',
      mp2: 'MPEG-2',
      mp3: 'MP3',
      truehd: 'Dolby TrueHD',
    }
    return codecNames[codec.toLowerCase()] ?? codec.toUpperCase()
  }

  function formatTrackLabel(name: string, language: string, codec: string, index: number): string {
    const languageLabel = language && language !== 'und'
      ? language.toLowerCase().length === 3
        ? new Intl.DisplayNames([navigator.language], { type: 'language' }).of(language.toLowerCase()) ?? language
        : language
      : ''
    const label = name || languageLabel || `Track ${index + 1}`
    return codec ? `${label} · ${formatCodecName(codec)}` : label
  }

  const audioTrackOptions: PlayerTrackOption[] = [
    ...embeddedTracks.filter((track) => track.kind === 'audio').map((track) => ({
      ...track,
      source: 'embedded' as const,
      label: `${formatTrackLabel('', track.language, track.codec, track.index)}${track.default ? ' · Default' : ''}`,
    })) ?? [],
    ...hlsAudioTracks.map((track) => ({
      index: track.id,
      kind: 'audio' as const,
      language: track.lang ?? '',
      codec: track.audioCodec ?? '',
      source: 'hls' as const,
      label: `${formatTrackLabel(track.name, track.lang ?? '', track.audioCodec ?? '', track.id)}${track.default ? ' · Default' : ''}`,
    })),
  ]
  const subtitleTrackOptions: PlayerTrackOption[] = [
    ...embeddedTracks.filter((track) => track.kind === 'subtitle').map((track) => ({
      ...track,
      source: 'embedded' as const,
      label: `${formatTrackLabel('', track.language, track.codec, track.index)}${track.default ? ' · Default' : ''}`,
    })) ?? [],
    ...hlsSubtitleTracks.map((track) => ({
      index: track.id,
      kind: 'subtitle' as const,
      language: track.lang ?? '',
      codec: track.textCodec ?? '',
      source: 'hls' as const,
      label: `${formatTrackLabel(track.name, track.lang ?? '', track.textCodec ?? '', track.id)}${track.default ? ' · Default' : ''}`,
    })),
  ]

  async function selectAudioTrack(track: PlayerTrackOption): Promise<void> {
    if (!playback) return
    if (track.source === 'hls') {
      if (hlsRef.current) hlsRef.current.audioTrack = track.index
      return
    }
    const previousToken = playback.session.token
    setTrackActionError('')
    setTrackStatus('Switching audio track…')
    try {
      const request = {
        ...requestAtCurrentPosition(playback, currentPlaybackPosition(playback)),
        audioTrackIndex: track.index,
        forceAudioTranscode: undefined,
        forceVideoTranscode: undefined,
      }
      const session = await window.desktop.openPlayback(request)
      if (playbackTokenRef.current !== previousToken) {
        await window.desktop.closePlayback(session.token)
        return
      }
      playbackTokenRef.current = session.token
      audioFallbackAttempted.current = false
      videoFallbackAttempted.current = false
      mediaRecoveryAttempted.current = false
      setPlayback((current) => current ? { ...current, session, request } : current)
      setTrackStatus('')
    } catch (error) {
      setTrackStatus('')
      setTrackActionError(error instanceof Error ? error.message : 'Could not switch audio tracks.')
    }
  }

  async function selectSubtitleTrack(track: PlayerTrackOption | null): Promise<void> {
    if (!playback) return
    if (track?.source === 'hls') {
      subtitleRequestGenerationRef.current += 1
      subtitleRefreshPendingRef.current = false
      subtitleWindowStartRef.current = 0
      subtitleWindowEndRef.current = 0
      setEmbeddedSubtitleCues([])
      setEmbeddedSubtitleTrackIndex(null)
      if (!hlsRef.current) return
      hlsRef.current.subtitleTrack = track.index
      hlsRef.current.subtitleDisplay = true
      setTrackActionError('')
      setTrackStatus('')
      return
    }
    if (!track) {
      subtitleRequestGenerationRef.current += 1
      subtitleRefreshPendingRef.current = false
      subtitleWindowStartRef.current = 0
      subtitleWindowEndRef.current = 0
      if (hlsRef.current) {
        hlsRef.current.subtitleTrack = -1
        hlsRef.current.subtitleDisplay = false
      }
      setEmbeddedSubtitleCues([])
      setEmbeddedSubtitleTrackIndex(null)
      setTrackActionError('')
      setTrackStatus('')
      return
    }
    subtitleRequestGenerationRef.current += 1
    subtitleRefreshPendingRef.current = false
    setEmbeddedSubtitleCues([])
    setEmbeddedSubtitleTrackIndex(null)
    subtitleWindowStartRef.current = 0
    subtitleWindowEndRef.current = 0
    await loadEmbeddedSubtitle(track.index, currentPlaybackPosition(playback), true)
  }

  function renderProgramCard(program: Program, index: number, catchupListing = activeSection === 'Catch-up'): JSX.Element {
    const item = program.catalogItem
    const isFavorite = item ? favoriteKeys.includes(`${item.kind}:${item.id}`) : false
    return <article className="program-card" key={`${program.kind}-${item?.id ?? program.title}`}>
      <div className="poster-wrap">
        <button className={`poster poster-${program.art}${item?.iconUrl ? ' has-artwork' : ''}`} onClick={() => void openProgram(program, catchupListing)} type="button" aria-label={program.providerItem ? program.kind === 'Series' ? `Choose an episode of ${program.title}` : catchupListing ? `Open catch-up guide for ${program.title}` : `Play ${program.title}` : `Preview ${program.title}`}>
          {item?.iconUrl && <img className={`poster-image ${program.kind === 'Live' ? 'poster-image-live' : ''}`} src={item.iconUrl} alt="" loading="lazy" onError={(event) => { event.currentTarget.hidden = true }} />}
          <span className="poster-number">{String(index + 1).padStart(2, '0')}</span><span className="poster-glyph">{program.kind === 'Live' ? <Radio size={25} /> : program.kind === 'Series' ? <Clapperboard size={25} /> : <Film size={25} />}</span>
          <span className="poster-wordmark">{program.title.split(' ').map((word, wordIndex) => <span key={`${word}-${wordIndex}`}>{word}</span>)}</span>
          {program.kind === 'Live' && <span className={`poster-live${catchupListing ? ' poster-live-catchup' : ''}`}><i />{catchupListing ? 'CATCH-UP' : program.providerItem ? 'LIVE' : 'SAMPLE'}</span>}<span className="poster-play"><Play size={17} fill="currentColor" /></span>
        </button>
        {item && <button className={`poster-favorite${isFavorite ? ' is-favorite' : ''}`} type="button" aria-label={isFavorite ? `Remove ${program.title} from My list` : `Add ${program.title} to My list`} aria-pressed={isFavorite} title={isFavorite ? 'Remove from My list' : 'Add to My list'} onClick={() => toggleFavorite(item)}><Bookmark size={17} fill={isFavorite ? 'currentColor' : 'none'} /></button>}
      </div>
      <div className="program-info"><div><h3>{program.title}</h3><p>{program.detail}</p></div><span className="kind-label">{program.kind}</span></div>
    </article>
  }

  function renderSearchGroup(title: string, programs: Program[], catchupListing = false): JSX.Element | null {
    if (programs.length === 0) return null
    return <section className="search-result-group" key={title}>
      <div className="shelf-heading"><h3>{title}</h3><span>{programs.length.toLocaleString()} results</span></div>
      <div className="program-grid">{programs.map((program, index) => renderProgramCard(program, index, catchupListing))}</div>
    </section>
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <button className="brand" type="button" onClick={() => navigateToSection('Discover')} aria-label="IPTV home">
          <img className="iptv-logo" src={iptvLogo} alt="IPTV" />
        </button>

        <div className="sidebar-label">YOUR SPACE</div>
        <nav className="navigation" aria-label="Main navigation">
          {navigation.map(({ label, icon: Icon }) => (
            <button className={`nav-link ${activeSection === label ? 'active' : ''}`} key={label} onClick={() => navigateToSection(label)} type="button">
              <Icon size={18} strokeWidth={1.8} /><span>{label}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar-rule" />
        <div className="sidebar-label">LIBRARY</div>
        {libraryNavigation.map(({ label, icon: Icon }) => <button className={`nav-link muted-link ${activeSection === label ? 'active' : ''}`} key={label} type="button" onClick={() => navigateToSection(label)}>
          <Icon size={18} strokeWidth={1.8} /><span>{label}</span>
        </button>)}

        <div className="sidebar-bottom">
          <div className={`provider-status ${providerStatus.connected ? 'is-connected' : ''}`}><span className="status-dot" /><span>{providerStatusLoading ? 'Checking provider…' : providerStatus.connected ? `Connected · ${providerStatus.username}` : providerStatus.saved ? 'Saved account offline' : 'No provider connected'}</span></div>
          <button className="connect-button" type="button" aria-label={providerStatus.connected ? 'Manage provider account' : 'Connect provider account'} title={providerStatus.connected ? 'Manage provider account' : 'Connect provider account'} onClick={() => { setLoginError(''); setLoginOpen(true) }}><Settings2 size={16} />{providerStatus.connected ? 'Manage provider' : 'Connect provider'}</button>
        </div>
      </aside>

      <main className="main-panel">
        <header className="topbar">
          <div className="breadcrumb"><span>YOUR SPACE</span><span className="crumb-slash">/</span><strong>{activeSection}</strong></div>
          <div className="topbar-actions">
            {!providerStatus.connected && <button className="provider-button" onClick={() => { setLoginError(''); setLoginOpen(true) }} type="button"><span className="tiny-status" />Add provider</button>}
          </div>
        </header>

        <div className="page-content">
          {activeSection === 'Discover' && <>
            <section className="welcome-row">
              <div><p className="eyebrow"><span className="eyebrow-line" /> YOUR EVENING, SORTED</p><h1>Good evening<span className="heading-period">.</span></h1><p className="welcome-copy">One place for everything worth watching.</p></div>
              <div className="date-pill"><Clock3 size={15} /> YOUR PERSONAL LIBRARY</div>
            </section>

            {!providerStatus.connected && <section className="feature-banner">
              <div className="feature-art" aria-hidden="true"><div className="art-orbit orbit-one" /><div className="art-orbit orbit-two" /><div className="art-sun" /><div className="art-horizon" /><div className="art-caption">S / 04</div></div>
              <div className="feature-content">
                <div className="feature-kicker"><span className="preview-tag">PREVIEW</span> SAMPLE LIBRARY</div>
                <h2>The Last<br />Frontier</h2>
                <p>Sample artwork to preview your library layout.</p>
                <div className="feature-meta"><span>Series</span><i /><span>Drama</span><i /><span>48 min</span></div>
                <div className="feature-actions"><button className="play-button" onClick={() => previewPlayback('The Last Frontier')} type="button"><Play size={15} fill="currentColor" /> Preview</button><button className="round-action" onClick={() => setNotice('Connect a provider to save shows to your list.')} type="button" aria-label="Save to my list"><Bookmark size={18} /></button></div>
              </div>
              <div className="feature-index"><span>01</span><span className="index-divider" /><span>04</span></div>
            </section>}

            <section className="stats-row" aria-label="Library overview">
              <div className="stat-item"><span className="stat-icon live-icon"><Radio size={16} /></span><span className="stat-label">LIVE CHANNELS</span><strong>{catalogLoading ? '…' : catalog ? catalog.live.length.toLocaleString() : '—'}</strong><span className="stat-note">In your provider catalog</span></div>
              <div className="stat-item"><span className="stat-icon film-icon"><Film size={16} /></span><span className="stat-label">MOVIES</span><strong>{catalogLoading ? '…' : catalog ? catalog.movies.length.toLocaleString() : '—'}</strong><span className="stat-note">On-demand films</span></div>
              <div className="stat-item"><span className="stat-icon series-icon"><Clapperboard size={16} /></span><span className="stat-label">SERIES</span><strong>{catalogLoading ? '…' : catalog ? catalog.series.length.toLocaleString() : '—'}</strong><span className="stat-note">On-demand series</span></div>
              <div className="stat-item"><span className="stat-icon catch-icon"><CalendarClock size={16} /></span><span className="stat-label">CATCH-UP</span><strong>{catalogLoading ? '…' : catalog ? catalog.live.filter((item) => item.archiveAvailable).length.toLocaleString() : '—'}</strong><span className="stat-note">Channels with catch-up</span></div>
            </section>
          </>}

          <section className="library-section">
            <div className="section-heading-row"><div><p className="eyebrow section-eyebrow">{activeSection === 'Search' ? 'FULL CATALOG SEARCH' : activeSection === "What's on" ? 'LIVE PROGRAMME GUIDE' : providerStatus.connected ? catalogLoading ? 'SYNCING PROVIDER' : 'YOUR PROVIDER LIBRARY' : activeSection === 'Discover' ? 'SAMPLE LIBRARY' : 'YOUR LIBRARY'}</p><h2>{activeSection === 'Search' ? 'Search' : activeSection === 'Discover' ? providerStatus.connected ? 'Recently added' : 'Made for your screen' : activeSection}</h2></div><div className="catalog-actions">
              {providerStatus.connected && activeCategoryKind && categoryOptions.length > 0 && <label className="category-select-label"><span className="sr-only">Select category</span><select className="category-select" onChange={(event) => selectCategory(activeCategoryKind, event.target.value)} value={selectedCategoryId}>{categoryOptions.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select><ChevronDown size={13} /></label>}
              {providerStatus.connected && <button className="filter-button refresh-button" disabled={catalogLoading} onClick={() => void refreshCatalog()} type="button"><RotateCw size={14} />{catalogLoading ? 'Loading' : 'Refresh all'}</button>}
            </div></div>
            {activeSection === 'Search' ? <div className="catalog-search-page">
              <label className="catalog-search-box"><Search size={18} /><input aria-label="Search all provider content" autoComplete="off" onChange={(event) => setQuery(event.target.value)} placeholder="Search channels, movies, series and catch-up" type="search" value={query} />{query && <button aria-label="Clear search" onClick={() => setQuery('')} type="button"><X size={16} /></button>}</label>
              {!providerStatus.connected ? <div className="empty-state"><div className="empty-icon"><Search size={20} /></div><h3>Connect a provider to search</h3><p>Your search will cover live TV, movies, series and catch-up from the full provider catalog.</p><button className="text-action" onClick={() => setLoginOpen(true)} type="button">Connect provider <span>↗</span></button></div> : catalogLoading && !catalog ? <div className="empty-state"><div className="empty-icon"><RotateCw size={20} className="spin-icon" /></div><h3>Loading your provider library</h3><p>Fetching live channels, movies, series and catch-up.</p></div> : !query.trim() ? <div className="empty-state search-empty"><div className="empty-icon"><Search size={20} /></div><h3>Search your whole catalog</h3><p>Enter a title to find it across live TV, series, movies and catch-up.</p></div> : Object.values(searchResults).every((programs) => programs.length === 0) ? <div className="empty-state"><div className="empty-icon"><Search size={20} /></div><h3>No matching content found</h3><p>Try a different title or check the spelling.</p></div> : <div className="search-result-groups">
                {renderSearchGroup('Live TV', searchResults.live)}
                {renderSearchGroup('Series', searchResults.series)}
                {renderSearchGroup('Movies', searchResults.movies)}
                {renderSearchGroup('Catch-up', searchResults.catchup, true)}
              </div>}
            </div> : catalogLoading && providerStatus.connected && visiblePrograms.length === 0 && recentMovies.length === 0 && recentSeries.length === 0 ? <div className="empty-state"><div className="empty-icon"><RotateCw size={20} className="spin-icon" /></div><h3>Loading your provider library</h3><p>Fetching live channels, movies, and series.</p></div> : activeSection === 'Discover' && providerStatus.connected ? <div className="discover-shelves">
              <section className="discover-shelf"><div className="shelf-heading"><h3>Recently added movies</h3><button className="text-action" onClick={() => navigateToSection('Movies')} type="button">View all <span>→</span></button></div>{recentMovies.length > 0 ? <div className="program-grid">{recentMovies.map((program, index) => renderProgramCard(program, index))}</div> : <p className="shelf-empty">No recent movies with an added date were supplied.</p>}</section>
              <section className="discover-shelf"><div className="shelf-heading"><h3>Recently added series</h3><button className="text-action" onClick={() => navigateToSection('Series')} type="button">View all <span>→</span></button></div>{recentSeries.length > 0 ? <div className="program-grid">{recentSeries.map((program, index) => renderProgramCard(program, index))}</div> : <p className="shelf-empty">No recent series with an added date were supplied.</p>}</section>
              {continueWatching.length > 0 && <section className="discover-shelf"><div className="shelf-heading"><h3>Continue watching</h3></div><div className="continue-grid">{continueWatching.map(({ progress, program }) => {
                const progressPercent = progress.durationSeconds > 0 ? Math.min(100, progress.positionSeconds / progress.durationSeconds * 100) : 0
                const description = progress.kind === 'episode'
                  ? `${progress.season ? `S${progress.season} · ` : ''}${progress.episodeNumber ? `E${progress.episodeNumber} · ` : ''}${progress.episodeTitle}`
                  : progress.categoryName
                return <article className="continue-card" key={progress.key}>
                  <button className="continue-card-main" onClick={() => openResumeChoice(progress, program)} type="button">
                    <span className="continue-art">{(progress.artworkUrl || progress.iconUrl) ? <img src={progress.artworkUrl || progress.iconUrl} alt="" loading="lazy" onError={(event) => { event.currentTarget.hidden = true }} /> : <Film size={21} />}</span>
                    <span className="continue-copy"><strong>{progress.kind === 'episode' ? progress.title : progress.title}</strong><span>{description}</span><span className="continue-progress-track"><i style={{ width: `${progressPercent}%` }} /></span><small>{formatPlaybackTime(progress.positionSeconds)}{progress.durationSeconds > 0 ? ` / ${formatPlaybackTime(progress.durationSeconds)}` : ''}</small></span>
                  </button>
                  <button className="continue-clear" onClick={() => removeWatchProgress(progress.key)} type="button" aria-label={`Remove ${progress.kind === 'episode' ? `${progress.title}, ${progress.episodeTitle}` : progress.title} from Continue watching`} title="Remove from Continue watching"><X size={15} /></button>
                </article>
              })}</div></section>}
            </div> : visiblePrograms.length > 0 ? activeSection === "What's on" ? <div className="guide-board">
              <div className="guide-column-headings"><span>CHANNEL</span><span>NOW</span><span>NEXT</span><span>LATER</span></div>
              {visiblePrograms.map((program) => {
                const item = program.catalogItem
                if (!item) return null
                const slots = guideSlots(epgCache[item.id] ?? [], guideNow)
                const isFavorite = favoriteKeys.includes(`${item.kind}:${item.id}`)
                return <article className="guide-row" key={item.id}>
                  <div className="guide-channel">
                    <div className="guide-channel-logo">{item.iconUrl ? <img src={item.iconUrl} alt="" loading="lazy" onError={(event) => { event.currentTarget.hidden = true }} /> : <Radio size={21} />}</div>
                    <div className="guide-channel-copy"><strong>{item.title}</strong><span>{item.categoryName}</span></div>
                    <div className="guide-channel-actions">
                      <button className={`guide-favorite${isFavorite ? ' is-favorite' : ''}`} type="button" aria-label={isFavorite ? `Remove ${item.title} from My list` : `Add ${item.title} to My list`} aria-pressed={isFavorite} title={isFavorite ? 'Remove from My list' : 'Add to My list'} onClick={() => toggleFavorite(item)}><Bookmark size={14} fill={isFavorite ? 'currentColor' : 'none'} /></button>
                      <button className="guide-play" type="button" aria-label={`Play ${item.title}`} title={`Play ${item.title}`} onClick={() => void openProgram(program)}><Play size={13} fill="currentColor" /></button>
                    </div>
                  </div>
                  {slots.map((slot, index) => <div className={`guide-program${index === 0 ? ' guide-current' : ''}`} key={index}>
                    {slot ? <><span className="guide-program-time">{formatEpgTime(slot)}</span><strong>{slot.title}</strong></> : <span className="guide-program-empty">{index === 0 ? 'No programme currently' : guideLoadingIds.has(item.id) ? 'Loading guide…' : guideErrors[item.id] ? 'Guide unavailable' : 'No programme data'}</span>}
                    {index === 0 && guideErrors[item.id] && <button className="guide-retry" type="button" onClick={() => {
                      setGuideErrors((current) => {
                        const next = { ...current }
                        delete next[item.id]
                        return next
                      })
                      guideLoadingIdsRef.current.add(item.id)
                      setGuideLoadingIds(new Set(guideLoadingIdsRef.current))
                      const generation = guideGenerationRef.current
                      void window.desktop.loadChannelEpg(item.id).then((programs) => {
                        if (generation === guideGenerationRef.current) cacheChannelEpg(item.id, programs)
                      }).catch((error: unknown) => {
                        if (generation === guideGenerationRef.current) {
                          setGuideErrors((current) => ({ ...current, [item.id]: error instanceof Error ? error.message : 'Could not load this channel guide.' }))
                        }
                      }).finally(() => {
                        if (generation === guideGenerationRef.current) {
                          guideLoadingIdsRef.current.delete(item.id)
                          setGuideLoadingIds(new Set(guideLoadingIdsRef.current))
                        }
                      })
                    }}>Retry</button>}
                  </div>)}
                </article>
              })}
            </div> : <div className="program-grid">{visiblePrograms.map((program, index) => renderProgramCard(program, index))}</div> : <div className="empty-state"><div className="empty-icon"><Radio size={21} /></div><h3>{catalogLoading ? 'Loading provider library' : sectionCatalogError ? 'This provider list could not load' : activeSection === 'My list' ? 'No favourites yet' : providerStatus.connected ? activeSection === 'Catch-up' ? 'No catch-up channels found' : activeSection === "What's on" ? 'No channels found' : 'No content in this section' : 'Nothing here yet'}</h3><p>{activeSection === 'My list' ? 'Use the bookmark toggle on a channel, movie, or series tile to add it here.' : sectionCatalogError || catalogError || (providerStatus.connected ? activeSection === 'Catch-up' ? 'Your provider does not currently flag any live channels as archive-capable.' : activeSection === "What's on" ? 'There are no live channels in the selected category.' : 'This provider returned no items for the selected section.' : 'Connect your provider to see available content in this section.')}</p>{providerStatus.connected ? <button className="text-action" disabled={catalogLoading} onClick={() => void refreshCatalog()} type="button">Refresh catalog <span>↻</span></button> : <button className="text-action" onClick={() => setLoginOpen(true)} type="button">Connect provider <span>↗</span></button>}</div>}
          </section>
        </div>
      </main>

      <footer className="app-footer"><span>IPTV</span><span>{providerStatus.connected ? 'PROVIDER AUTHENTICATED' : 'PREVIEW BUILD'} <i /> {providerStatus.connected ? catalogLoading ? 'SYNCING CATALOG' : 'CATALOG READY' : 'PROVIDER NOT CONNECTED'}</span></footer>

      {selectedCatchupChannel && <div className="series-backdrop" onClick={() => setSelectedCatchupChannel(null)} role="presentation"><section className="series-modal catchup-modal" onClick={(event) => event.stopPropagation()} aria-labelledby="catchup-title" aria-modal="true" role="dialog">
        <div className="player-heading"><div><p className="eyebrow">CATCH-UP · {selectedCatchupChannel.category}</p><h2 id="catchup-title">{selectedCatchupChannel.title}</h2></div><button className="icon-button" onClick={() => setSelectedCatchupChannel(null)} type="button" aria-label="Close catch-up guide"><X size={19} /></button></div>
        <div className="archive-toolbar"><label>Date<select className="category-select" disabled={archiveLoading || archivePrograms.length === 0} onChange={(event) => setArchiveDate(event.target.value)} value={archiveDate}>{[...new Set(archivePrograms.map((program) => dateInTimezone(program.startTimestamp, localTimezone)))].sort().reverse().map((date) => <option key={date} value={date}>{date}</option>)}</select></label><span>Local time · {localTimezone}</span></div>
        {archiveLoading ? <div className="empty-state compact-empty"><div className="empty-icon"><RotateCw size={18} className="spin-icon" /></div><h3>Loading channel schedule</h3></div> : archiveError ? <div className="form-error" role="alert">{archiveError}</div> : <div className="episode-list archive-list">{archivePrograms.filter((program) => dateInTimezone(program.startTimestamp, localTimezone) === archiveDate).map((program) => <button className="episode-row archive-row" key={`${program.startTimestamp}-${program.title}`} onClick={() => void startPlayback(selectedCatchupChannel, undefined, program)} type="button"><span className="archive-time">{formatProviderTimestamp(program.startTimestamp)}<small>{formatProviderTimestamp(program.endTimestamp)}</small></span><span className="episode-copy"><strong>{program.title}</strong><span>{program.description || 'Catch-up programme'}</span></span><span className="episode-play"><Play size={14} fill="currentColor" /></span></button>)}</div>}
      </section></div>}

      {startupLoading && <div className="startup-screen" role="status" aria-live="polite"><section className="startup-panel"><div className="startup-brand"><img className="iptv-logo" src={iptvLogo} alt="IPTV" /></div><h2>Loading your provider</h2><p className="startup-subtitle">Loading the full catalog and initial channel guide.</p><div className="startup-steps">{([
        ['live', 'Live TV', 'All live channels'],
        ['movie', 'Movies', 'All movies'],
        ['series', 'Series', 'All series'],
        ['epg', 'EPG data', 'Channel programme guide'],
      ] as [ProviderLoadPhase, string, string][]).map(([phase, title, description]) => {
        const status = startupProgress[phase]
        const error = phase === 'movie' ? catalog?.errors.movies : catalog?.errors[phase]
        return <div className={`startup-step ${status}`} key={phase}><span className="startup-step-icon">{status === 'complete' || status === 'skipped' ? <Check size={15} /> : status === 'loading' ? <RotateCw size={15} className="spin-icon" /> : status === 'error' ? <X size={15} /> : <span />}</span><span className="startup-step-copy"><strong>{title}</strong><small>{status === 'error' ? error ?? 'Provider did not return this data.' : status === 'complete' ? description + ' ready' : status === 'skipped' ? 'No channel available' : description}</small></span><span className="startup-step-state">{status === 'complete' || status === 'skipped' ? 'READY' : status === 'error' ? 'SKIPPED' : status === 'loading' ? 'LOADING' : 'QUEUED'}</span></div>
      })}</div></section></div>}

      {selectedSeries && <div className="series-backdrop" onClick={closeSeriesDialog} role="presentation"><section className="series-modal" onClick={(event) => event.stopPropagation()} aria-labelledby="series-title" aria-modal="true" role="dialog">
        <div className="player-heading"><div><p className="eyebrow">SERIES · {selectedSeries.category}</p><h2 id="series-title">{selectedSeries.title}</h2></div><button className="icon-button" onClick={closeSeriesDialog} type="button" aria-label="Close episode list"><X size={19} /></button></div>
        {(selectedSeries.catalogItem?.iconUrl || seriesDescription) && <div className="series-summary">
          {selectedSeries.catalogItem?.iconUrl && <img src={selectedSeries.catalogItem.iconUrl} alt="" onError={(event) => { event.currentTarget.hidden = true }} />}
          {seriesDescription && <p>{seriesDescription}</p>}
        </div>}
        {seriesLoading ? <div className="empty-state compact-empty"><div className="empty-icon"><RotateCw size={18} className="spin-icon" /></div><h3>Loading episodes</h3></div> : seriesError ? <div className="form-error" role="alert">{seriesError}</div> : seriesEpisodes.length === 0 ? <div className="empty-state compact-empty"><h3>No episodes returned</h3><p>This provider has no episode entries for this series.</p></div> : <>{seriesSeasons.length > 1 && <div className="season-picker"><label className="category-select-label"><span className="season-picker-label">Season</span><select aria-label="Choose a season" className="category-select" onChange={(event) => setSelectedSeason(event.target.value)} value={visibleSeason}>{seriesSeasons.map((season) => <option key={season} value={season}>{season ? `Season ${season}` : 'Specials'}</option>)}</select><ChevronDown size={13} /></label></div>}<div className="episode-list"><section className="episode-season"><h3>{visibleSeason ? `Season ${visibleSeason}` : 'Specials'}</h3>{seriesEpisodes.filter((episode) => episode.season === visibleSeason).map((episode) => <button className="episode-row" key={episode.id} onClick={() => void startPlayback(selectedSeries, episode)} type="button">{episode.artworkUrl ? <img className="episode-thumbnail" src={episode.artworkUrl} alt="" loading="lazy" onError={(event) => { event.currentTarget.hidden = true }} /> : <span className="episode-play"><Play size={14} fill="currentColor" /></span>}<span className="episode-copy"><strong>{episode.episodeNumber ? `${episode.episodeNumber}. ` : ''}{episode.title}</strong>{episode.plot && <span>{episode.plot}</span>}</span><span className="episode-row-play"><Play size={14} fill="currentColor" /></span></button>)}</section></div></>}
      </section></div>}

      {pendingResume && <div className="modal-backdrop resume-backdrop" onClick={() => setPendingResume(null)} role="presentation"><section className="resume-modal" onClick={(event) => event.stopPropagation()} aria-labelledby="resume-title" aria-modal="true" role="dialog">
        <div className="player-heading"><div><p className="eyebrow">CONTINUE WATCHING</p><h2 id="resume-title">{pendingResume.program.title}{pendingResume.episode ? ` · ${pendingResume.episode.title}` : ''}</h2></div><button className="icon-button" onClick={() => setPendingResume(null)} type="button" aria-label="Close resume options"><X size={19} /></button></div>
        <p className="resume-copy">You stopped at {formatPlaybackTime(pendingResume.progress.positionSeconds)}{pendingResume.progress.durationSeconds > 0 ? ` of ${formatPlaybackTime(pendingResume.progress.durationSeconds)}` : ''}.</p>
        <div className="resume-actions"><button className="filter-button" onClick={() => chooseResumeAction(false)} type="button"><RotateCw size={14} />Watch from start</button><button className="play-button" onClick={() => chooseResumeAction(true)} type="button"><Play size={14} fill="currentColor" />Resume</button></div>
      </section></div>}

      {playback && createPortal(<div className={`player-backdrop${playerPopoutDocument ? ' player-popout-backdrop' : ''}`} role="presentation"><section className="player-window" onClick={(event) => event.stopPropagation()} aria-labelledby="player-title" aria-modal="true" role="dialog">
        <header className="player-heading"><div><p className="eyebrow">{playback.program.kind === 'Live' ? 'LIVE CHANNEL' : playback.episode ? `SERIES · SEASON ${playback.episode.season}` : playback.program.kind.toUpperCase()}</p><h2 id="player-title">{playback.program.title}{playback.episode ? ` · ${playback.episode.title}` : ''}</h2></div><div className="player-heading-actions"><button className="icon-button" disabled={diagnosticExporting} onClick={() => void exportPlaybackDiagnostics()} type="button" aria-label="Export playback diagnostics" title="Export playback diagnostics"><Download size={18} /></button><button className="icon-button" onClick={() => playerPopoutDocument ? void returnPlayerToMain() : void popOutPlayer()} type="button" aria-label={playerPopoutDocument ? 'Return player to main app' : 'Pop player out into a separate window'} title={playerPopoutDocument ? 'Return to app' : 'Pop out player'}>{playerPopoutDocument ? <PanelsTopLeft size={18} /> : <PictureInPicture2 size={18} />}</button><button className="icon-button" onClick={closePlayback} type="button" aria-label="Close player"><X size={19} /></button></div></header>
        <div className="player-layout"><div className="video-column"><div className={`video-frame${controlsVisible ? '' : ' controls-hidden'}`} onPointerMove={revealVideoControls} onPointerEnter={revealVideoControls} onFocusCapture={revealVideoControls} onKeyDown={revealVideoControls} ref={videoFrameRef}>
          <video autoPlay={!(playback.request.kind === 'movie' || playback.request.kind === 'episode') || playback.session.transcodeMode === null} playsInline ref={videoRef} onLoadStart={() => recordPlaybackDiagnostic('loadstart')} onLoadedData={() => recordPlaybackDiagnostic('loadeddata')} onPlay={() => { recordPlaybackDiagnostic('play'); playbackStartedRef.current = true; setIsPlaying(true) }} onPlaying={handleVideoPlaying} onWaiting={handleVideoWaiting} onStalled={handleVideoWaiting} onPause={handleVideoPause} onEnded={handleVideoEnded} onAbort={() => recordPlaybackDiagnostic('abort')} onEmptied={() => recordPlaybackDiagnostic('emptied')} onSeeking={() => recordPlaybackDiagnostic('seeking')} onSeeked={() => recordPlaybackDiagnostic('seeked')} onVolumeChange={(event) => { setIsMuted(event.currentTarget.muted); setVideoVolume(event.currentTarget.volume) }} onError={(event) => handleVideoError(event.currentTarget.error)} onCanPlay={() => { recordPlaybackDiagnostic('canplay'); if (!playbackBuffering) setPlaybackError('') }} onLoadedMetadata={(event) => { const video = event.currentTarget; const duration = video.duration; recordPlaybackDiagnostic('loadedmetadata', { durationSeconds: Number.isFinite(duration) ? duration : null }); const resumeOffset = playback.session.transcoded ? 0 : playback.request.startOffsetSeconds ?? 0; if (resumeOffset > 0 && Number.isFinite(duration) && duration > resumeOffset && video.currentTime < resumeOffset) video.currentTime = resumeOffset; lastPlaybackPositionRef.current = currentPlaybackPosition(playback); setVideoClock((current) => ({ ...current, duration: Number.isFinite(duration) ? duration : current.duration })) }} onDurationChange={(event) => { const duration = event.currentTarget.duration; recordPlaybackDiagnostic('durationchange', { durationSeconds: Number.isFinite(duration) ? duration : null }); setVideoClock((current) => ({ ...current, duration: Number.isFinite(duration) ? duration : current.duration })) }} onTimeUpdate={handleVideoTimeUpdate}>
          </video>
          {playbackBuffering && <div className="video-buffering-overlay" role="status"><RotateCw className="spin-icon" size={18} /><span>Buffering stream…</span></div>}
          {activeSubtitleCue && <div aria-live="off" className="embedded-subtitle-overlay">{activeSubtitleCue.text}</div>}
          <div className="video-controls">{(playback.catchupProgram || playback.program.kind !== 'Live') && timelineDuration > 0 && <div className="playback-timeline"><span>{formatPlaybackTime(seekTarget ?? timelinePosition)}</span><input aria-label="Playback position" max={timelineDuration} min={0} onChange={(event) => setSeekTarget(Number(event.target.value))} onKeyUp={(event) => { if (event.key === 'Enter' || event.key.startsWith('Arrow')) seekPlayback(Number(event.currentTarget.value)) }} onPointerUp={(event) => seekPlayback(Number(event.currentTarget.value))} step={1} type="range" value={Math.max(0, Math.min(timelineDuration, seekTarget ?? timelinePosition))} /><span>{formatPlaybackTime(timelineDuration)}</span></div>}
            <div className="video-control-row"><button className="video-control-button" type="button" onClick={toggleVideoPlayback} aria-label={isPlaying ? 'Pause' : 'Play'}>{isPlaying ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}</button><span className="video-control-time">{formatPlaybackTime(timelinePosition)}</span><span className="video-control-spacer" />{playback.program.kind === 'Live' && !playback.catchupProgram && <span className="video-live-label"><i />LIVE</span>}<button className="video-control-button" type="button" onClick={toggleVideoMute} aria-label={isMuted ? 'Unmute' : 'Mute'}>{isMuted ? <VolumeX size={18} /> : <Volume2 size={18} />}</button><input aria-label="Volume" className="video-volume" max={1} min={0} onChange={(event) => updateVideoVolume(Number(event.target.value))} step={0.05} type="range" value={videoVolume} />
              {audioTrackOptions.length > 1 ? <div className="track-control"><button className="video-control-button" type="button" aria-label="Choose audio track" aria-expanded={openTrackMenu === 'audio'} title="Audio track" onClick={() => setOpenTrackMenu((current) => current === 'audio' ? null : 'audio')}><Music2 size={18} /></button>{openTrackMenu === 'audio' && <div className="track-menu" role="menu" aria-label="Audio tracks">{audioTrackOptions.map((track, index) => <button key={`${track.source}-${track.index}`} onClick={() => { setOpenTrackMenu(null); void selectAudioTrack(track) }} type="button" role="menuitemradio" aria-checked={track.source === 'hls' ? hlsRef.current?.audioTrack === track.index : playback.request.audioTrackIndex === track.index || playback.request.audioTrackIndex === undefined && (track.default || (!audioTrackOptions.some((option) => option.default) && index === 0))}>{track.label}</button>)}</div>}</div> : trackDiscoveryLoading && <button className="video-control-button track-loading-button" disabled type="button" aria-label="Checking audio tracks" title="Checking available tracks"><Music2 size={18} /></button>}
              {subtitleTrackOptions.length > 0 ? <div className="track-control"><button className="video-control-button" type="button" aria-label="Choose subtitle track" aria-expanded={openTrackMenu === 'subtitle'} title="Subtitles" onClick={() => setOpenTrackMenu((current) => current === 'subtitle' ? null : 'subtitle')}><Captions size={18} /></button>{openTrackMenu === 'subtitle' && <div className="track-menu" role="menu" aria-label="Subtitle tracks"><button onClick={() => { setOpenTrackMenu(null); void selectSubtitleTrack(null) }} type="button" role="menuitemradio" aria-checked={embeddedSubtitleTrackIndex === null && (hlsRef.current?.subtitleTrack ?? -1) < 0}>Off</button>{subtitleTrackOptions.map((track) => <button key={`${track.source}-${track.index}`} onClick={() => { setOpenTrackMenu(null); void selectSubtitleTrack(track) }} type="button" role="menuitemradio" aria-checked={track.source === 'hls' ? hlsRef.current?.subtitleTrack === track.index && hlsRef.current.subtitleDisplay : embeddedSubtitleTrackIndex === track.index}>{track.label}</button>)}</div>}</div> : trackDiscoveryLoading && <button className="video-control-button track-loading-button" disabled type="button" aria-label="Checking subtitle tracks" title="Checking available tracks"><Captions size={18} /></button>}
              <button className="video-control-button" type="button" onClick={() => void toggleVideoFullscreen()} aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}>{isFullscreen ? <Minimize size={17} /> : <Maximize size={17} />}</button></div></div></div>
          {(trackStatus || trackActionError) && <p className={`track-action-message${trackActionError ? ' has-error' : ''}`} aria-live="polite">{trackActionError || trackStatus}</p>}
          {trackDiscoveryError && <p className="track-discovery-note">{trackDiscoveryError}</p>}
          {playbackError && <div className="player-error-row"><p className="player-error" role="alert">{playbackError}</p><button className="player-retry" disabled={retryingPlayback} onClick={() => void retryCurrentPlayback()} type="button">{retryingPlayback ? 'Retrying…' : 'Retry stream'}</button></div>}</div><aside className="playback-info"><p className="eyebrow">{playback.program.kind === 'Live' ? 'CHANNEL INFORMATION' : 'CONTENT INFORMATION'}</p><h3>{playback.program.title}</h3><dl className="channel-details"><div><dt>Type</dt><dd>{playback.catchupProgram ? 'Catch-up' : playback.program.kind}</dd></div><div><dt>Category</dt><dd>{playback.program.category}</dd></div>{playback.program.catalogItem && <div><dt>Provider ID</dt><dd>{playback.program.catalogItem.id}</dd></div>}{playback.program.kind === 'Live' && <div><dt>Catch-up</dt><dd>{playback.program.archiveAvailable ? `Available${playback.program.catalogItem?.archiveDays ? ` · ${playback.program.catalogItem.archiveDays} days` : ''}` : 'Not listed'}</dd></div>}</dl>
          {(playback.episode || playback.program.kind === 'Movie') && <section className="stream-details"><p className="eyebrow">STREAM DETAILS</p>{trackDiscoveryLoading ? <p className="stream-details-status">Inspecting source stream…</p> : streamMediaDetails && Object.keys(streamMediaDetails).length > 0 ? <dl className="channel-details">{streamMediaDetails.videoCodec && <div><dt>Video</dt><dd>{formatCodecName(streamMediaDetails.videoCodec)}{streamMediaDetails.videoResolution ? ` · ${streamMediaDetails.videoResolution}` : ''}</dd></div>}{streamMediaDetails.audioCodec && <div><dt>Audio</dt><dd>{formatCodecName(streamMediaDetails.audioCodec)}{streamMediaDetails.audioChannels ? ` · ${streamMediaDetails.audioChannels}` : ''}</dd></div>}{streamMediaDetails.audioSampleRate && <div><dt>Sample rate</dt><dd>{`${(streamMediaDetails.audioSampleRate / 1000).toFixed(streamMediaDetails.audioSampleRate % 1000 ? 1 : 0)} kHz`}</dd></div>}</dl> : playback.session.format === 'm3u8' || playback.session.format === 'm3u' ? <p className="stream-details-status">Codec details are not available for HLS streams.</p> : <p className="stream-details-status">{trackDiscoveryError ? 'Could not read stream details.' : 'No audio or video details were detected.'}</p>}</section>}
          {playback.program.kind === 'Movie' && playback.movieInfo?.plot && <section className="epg-panel movie-description"><p className="eyebrow">ABOUT THIS MOVIE</p><p>{playback.movieInfo.plot}</p></section>}
          {playback.catchupProgram ? <section className="epg-panel"><p className="eyebrow">CATCH-UP PROGRAMME</p><article className="guide-item current-guide"><span className="guide-time">{formatProviderTimestamp(playback.catchupProgram.startTimestamp)}</span><strong>{playback.catchupProgram.title}</strong>{playback.catchupProgram.description && <p>{playback.catchupProgram.description}</p>}</article></section> : playback.program.kind === 'Live' && <section className="epg-panel"><p className="eyebrow">PROGRAM GUIDE</p>{epgLoading ? <p className="guide-empty">Loading channel guide…</p> : epgError ? <p className="guide-empty">{epgError}</p> : currentProgram || nextProgram ? <>{currentProgram && <article className="guide-item current-guide"><span className="guide-time">NOW · {formatEpgTime(currentProgram)}</span><strong>{currentProgram.title}</strong>{currentProgram.description && <p>{currentProgram.description}</p>}</article>}{nextProgram && <article className="guide-item"><span className="guide-time">NEXT · {formatEpgTime(nextProgram)}</span><strong>{nextProgram.title}</strong>{nextProgram.description && <p>{nextProgram.description}</p>}</article>}</> : <p className="guide-empty">No EPG information was supplied for this channel.</p>}</section>}
          {playback.episode?.plot && <p className="episode-plot">{playback.episode.plot}</p>}
        </aside></div>
      </section></div>, playerPopoutDocument?.body ?? document.body)}

      {notice && <div className="toast" role="status"><span>{notice}</span><button type="button" onClick={() => setNotice('')} aria-label="Dismiss notice"><X size={15} /></button></div>}

      {loginOpen && <div className="modal-backdrop" onClick={() => setLoginOpen(false)} role="presentation"><section className="login-modal" onClick={(event) => event.stopPropagation()} aria-labelledby="login-title" aria-modal="true" role="dialog">
        <div className="modal-top"><div className="modal-icon"><LockKeyhole size={18} /></div><button className="icon-button" onClick={() => setLoginOpen(false)} type="button" aria-label="Close dialog"><X size={18} /></button></div>
        {providerStatus.connected ? <>
          <p className="eyebrow">PROVIDER ACCOUNT</p><h2 id="login-title">You're connected.</h2>
          <p className="modal-copy">Your provider account is connected on this PC.</p>
          <div className="connected-account"><Check size={15} /><span>Connected as <strong>{providerStatus.username}</strong></span></div>
          <p className="modal-copy playback-headers-copy">If your provider requires custom stream headers, set them here. Values are encrypted with your login and never included in playback diagnostics.</p>
          <form className="login-form" onSubmit={savePlaybackHeaders}>
            <label>User-Agent<input autoComplete="off" defaultValue={providerStatus.playbackHeaders?.userAgent ?? ''} maxLength={1024} name="userAgent" placeholder="Optional" /></label>
            <label>Referer<input autoComplete="off" defaultValue={providerStatus.playbackHeaders?.referer ?? ''} maxLength={1024} name="referer" placeholder="https://provider.example/" type="url" /></label>
            <label>Origin<input autoComplete="off" defaultValue={providerStatus.playbackHeaders?.origin ?? ''} maxLength={1024} name="origin" placeholder="https://provider.example" type="url" /></label>
            {playbackHeaderError && <p className="form-error" role="alert">{playbackHeaderError}</p>}
            {playbackHeaderNotice && <p className="header-save-notice" role="status">{playbackHeaderNotice}</p>}
            <button className="submit-button" disabled={savingPlaybackHeaders} type="submit">{savingPlaybackHeaders ? 'Saving…' : 'Save playback headers'}</button>
          </form>
          <button className="disconnect-button" onClick={() => void removeProvider()} type="button">Log out and remove saved login</button>
        </> : <>
          <p className="eyebrow">PROVIDER CONNECTION</p><h2 id="login-title">Bring your channels in.</h2><p className="modal-copy">Use the Xtream Codes details supplied by your provider. We verify them with its player API before saving.</p>
          <form className="login-form" onSubmit={connectProvider}>
            <label>Server URL<input autoComplete="url" name="serverUrl" onChange={(event) => setServerUrlDraft(event.target.value)} placeholder="https://provider.example" required type="url" /></label>
            {/^http:\/\//i.test(serverUrlDraft.trim()) && <p className="security-warning" role="status">This server uses unencrypted HTTP. Your login details can be seen in transit.</p>}
            <label>Username<input autoComplete="username" name="username" placeholder="Your username" required /></label>
            <label>Password<input autoComplete="current-password" name="password" placeholder="Your password" required type="password" /></label>
            {loginError && <p className="form-error" role="alert">{loginError}</p>}
            <button className="submit-button" disabled={connecting} type="submit">{connecting ? 'Connecting…' : 'Connect account'} {!connecting && <Play size={14} fill="currentColor" />}</button>
          </form>
          <p className="privacy-note"><LockKeyhole size={13} /> Saved encrypted with Windows secure storage.</p>
        </>}
      </section></div>}
    </div>
  )
}

export default App