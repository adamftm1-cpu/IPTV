export interface ProviderPlaybackHeaders {
  userAgent?: string
  referer?: string
  origin?: string
}

export interface ProviderCredentials extends ProviderPlaybackHeaders {
  serverUrl: string
  username: string
  password: string
  serverTimezone?: string
}

export interface ProviderStatus {
  connected: boolean
  saved: boolean
  serverUrl?: string
  username?: string
  serverTimezone?: string
  playbackHeaders?: ProviderPlaybackHeaders
  message?: string
}

export type ProviderContentKind = 'live' | 'movie' | 'series'
export const SUBTITLE_WINDOW_SECONDS = 120

export interface ProviderCategory {
  id: string
  name: string
}

export type ProviderLoadPhase = ProviderContentKind | 'epg'
export type ProviderLoadStatus = 'loading' | 'complete' | 'error' | 'skipped'

export interface ProviderLoadProgress {
  phase: ProviderLoadPhase
  status: ProviderLoadStatus
  message?: string
}

export interface ProviderCatalogItem {
  id: string
  title: string
  kind: ProviderContentKind
  categoryId: string
  categoryName: string
  iconUrl: string
  containerExtension: string
  addedTimestamp: number
  archiveAvailable: boolean
  archiveDays: number
}

export interface ProviderCatalog {
  live: ProviderCatalogItem[]
  movies: ProviderCatalogItem[]
  series: ProviderCatalogItem[]
  categories: Record<ProviderContentKind, ProviderCategory[]>
  selectedCategoryIds: Record<ProviderContentKind, string>
  initialEpg: ProviderEpgProgram[]
  initialEpgChannelId: string
  errors: Partial<Record<'live' | 'movies' | 'series' | 'epg', string>>
}

export interface ProviderEpgProgram {
  title: string
  description: string
  start: string
  end: string
  startTimestamp: number
  endTimestamp: number
}

export interface ProviderEpisode {
  id: string
  title: string
  season: string
  episodeNumber: string
  extension: string
  plot: string
  artworkUrl: string
  durationSeconds: number
}

export interface ProviderSeriesInfo {
  plot: string
  episodes: ProviderEpisode[]
}

export interface ProviderMediaInfo {
  durationSeconds: number
  extension: string
  plot: string
}

export interface PlaybackRequest {
  kind: 'live' | 'movie' | 'episode' | 'catchup'
  id: string
  extension?: string
  startTimestamp?: number
  endTimestamp?: number
  durationSeconds?: number
  startOffsetSeconds?: number
  forceAudioTranscode?: boolean
  forceVideoTranscode?: boolean
  audioTrackIndex?: number
}

export interface PlaybackSession {
  url: string
  token: string
  format: string
  transcoded: boolean
  transcodeMode: 'full' | 'audio' | null
  durationSeconds: number
}

export interface PlaybackTrack {
  index: number
  kind: 'audio' | 'subtitle'
  language: string
  codec: string
  default?: boolean
}

export interface PlaybackMediaDetails {
  videoCodec?: string
  videoResolution?: string
  audioCodec?: string
  audioChannels?: string
  audioSampleRate?: number
}

export interface PlaybackTrackDiscovery {
  tracks: PlaybackTrack[]
  mediaDetails?: PlaybackMediaDetails
  error?: string
}

export interface PlaybackDiagnosticEntry {
  timestamp: string
  elapsedMs: number
  event: string
  playback?: {
    kind: PlaybackRequest['kind']
    title: string
    format: string
    transcoded: boolean
  }
  media?: {
    currentTime: number
    duration: number | null
    paused: boolean
    ended: boolean
    seeking: boolean
    readyState: number
    networkState: number
    errorCode: number | null
    buffered: Array<{ start: number; end: number }>
    bufferedAheadSeconds?: number | null
    totalVideoFrames?: number | null
    droppedVideoFrames?: number | null
  }
  details?: Record<string, string | number | boolean | null>
}

export interface DesktopBridge {
  connectProvider(credentials: ProviderCredentials): Promise<ProviderStatus>
  getProviderStatus(): Promise<ProviderStatus>
  updateProviderPlaybackHeaders(headers: ProviderPlaybackHeaders): Promise<ProviderStatus>
  disconnectProvider(): Promise<ProviderStatus>
  loadStartupCatalog(onProgress: (progress: ProviderLoadProgress) => void): Promise<ProviderCatalog>
  openPlayback(request: PlaybackRequest): Promise<PlaybackSession>
  loadPlaybackTracks(token: string): Promise<PlaybackTrackDiscovery>
  loadPlaybackSubtitle(token: string, trackIndex: number, startOffsetSeconds: number): Promise<string>
  closePlayback(token: string): Promise<void>
  getPlaybackDiagnostics(token: string): Promise<PlaybackDiagnosticEntry[]>
  exportPlaybackDiagnostics(contents: string): Promise<boolean>
  onPlayerPopoutClosed(callback: () => void): () => void
  loadChannelEpg(streamId: string): Promise<ProviderEpgProgram[]>
  loadChannelArchiveEpg(streamId: string): Promise<ProviderEpgProgram[]>
  loadSeriesEpisodes(seriesId: string): Promise<ProviderSeriesInfo>
  loadVodInfo(streamId: string): Promise<ProviderMediaInfo>
}