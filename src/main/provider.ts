import { app, safeStorage } from 'electron'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ProviderCatalog, ProviderCatalogItem, ProviderCategory, ProviderContentKind, ProviderCredentials, ProviderLoadProgress, ProviderMediaInfo, ProviderSeriesInfo, ProviderStatus } from '../shared/provider'
import { getPlaybackHeaders, normalizePlaybackHeaders } from '../shared/playbackHeaders'

interface StoredCredentials {
  version: 1
  encrypted: string
}

interface XtreamResponse {
  user_info?: {
    auth?: number | string
    status?: string
  }
  server_info?: {
    timezone?: string
  }
}

interface XtreamCategory {
  category_id?: string | number
  category_name?: string
}

interface XtreamItem {
  stream_id?: string | number
  series_id?: string | number
  name?: string
  title?: string
  category_id?: string | number
  stream_icon?: string
  cover?: string
  container_extension?: string
  added?: string | number
  last_modified?: string | number
  tv_archive?: string | number
  tv_archive_duration?: string | number
}

interface XtreamEpgItem {
  title?: string
  description?: string
  start?: string
  end?: string
  start_timestamp?: string | number
  stop_timestamp?: string | number
}

interface XtreamEpisode {
  id?: string | number
  title?: string
  episode_num?: string | number
  container_extension?: string
  info?: { plot?: string; movie_image?: string; cover?: string; duration_secs?: string | number; duration?: string }
}

interface XtreamSeriesInfo {
  info?: { plot?: string }
  episodes?: Record<string, XtreamEpisode[]>
}

interface XtreamVodInfo {
  info?: { plot?: string; duration_secs?: string | number; duration?: string }
  movie_data?: { container_extension?: string }
}

const credentialsPath = (): string => join(app.getPath('userData'), 'provider-credentials.json')
const categoryCache = new Map<string, ProviderCategory[]>()

function categoryCacheKey(credentials: ProviderCredentials, kind: ProviderContentKind): string {
  return `${credentials.serverUrl}\u0000${credentials.username}\u0000${kind}`
}

function normalizeCredentials(input: unknown): ProviderCredentials {
  if (input === null || typeof input !== 'object') {
    throw new Error('Enter your provider server URL, username, and password.')
  }

  const candidate = input as Record<string, unknown>
  const serverInput = typeof candidate.serverUrl === 'string' ? candidate.serverUrl.trim() : ''
  const username = typeof candidate.username === 'string' ? candidate.username.trim() : ''
  const password = typeof candidate.password === 'string' ? candidate.password : ''
  const playbackHeaders = normalizePlaybackHeaders(candidate)

  if (!serverInput || !username || !password) {
    throw new Error('Enter your provider server URL, username, and password.')
  }

  let server: URL
  try {
    server = new URL(serverInput)
  } catch {
    throw new Error('Enter the full server URL from your provider, including http:// or https://.')
  }

  if (!['http:', 'https:'].includes(server.protocol) || server.username || server.password || server.search || server.hash) {
    throw new Error('Use an http:// or https:// server URL without embedded credentials or extra query parameters.')
  }

  const pathname = server.pathname.replace(/\/+$/, '').replace(/\/player_api\.php$/i, '')
  return { serverUrl: `${server.origin}${pathname}`, username, password, ...playbackHeaders }
}

async function saveCredentials(credentials: ProviderCredentials): Promise<void> {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Windows secure credential storage is unavailable, so the account cannot be saved safely.')
  }

  const path = credentialsPath()
  const temporaryPath = `${path}.${process.pid}.tmp`
  const encrypted = safeStorage.encryptString(JSON.stringify(credentials)).toString('base64')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(temporaryPath, JSON.stringify({ version: 1, encrypted } satisfies StoredCredentials), 'utf8')
  await rename(temporaryPath, path)
}

function providerStatusFromCredentials(
  credentials: ProviderCredentials,
  connected: boolean,
): ProviderStatus {
  return {
    connected,
    saved: true,
    serverUrl: credentials.serverUrl,
    username: credentials.username,
    serverTimezone: credentials.serverTimezone,
    playbackHeaders: getPlaybackHeaders(credentials),
  }
}

function apiUrl(credentials: ProviderCredentials): URL {
  const server = new URL(credentials.serverUrl)
  const pathname = server.pathname.replace(/\/+$/, '')
  const endpoint = new URL(`${pathname}/player_api.php`, server.origin)
  endpoint.searchParams.set('username', credentials.username)
  endpoint.searchParams.set('password', credentials.password)
  return endpoint
}

function validTimezone(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format()
    return value
  } catch {
    return undefined
  }
}

async function authenticate(credentials: ProviderCredentials): Promise<{ serverTimezone?: string }> {
  let response: Response
  try {
    response = await fetch(apiUrl(credentials), {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error('The provider did not respond in time. Check the server URL and try again.')
    }
    throw new Error('Could not reach that provider. Check the server URL and your internet connection.')
  }

  if (!response.ok) {
    throw new Error(`The provider returned HTTP ${response.status}. Check the server URL and account details.`)
  }

  let result: XtreamResponse
  try {
    result = await response.json() as XtreamResponse
  } catch {
    throw new Error('The server response was not valid Xtream Codes API data.')
  }

  const userInfo = result?.user_info
  if (!userInfo || Number(userInfo.auth) !== 1) {
    throw new Error('The provider rejected these credentials. Check the URL, username, password, and account status.')
  }

  if (typeof userInfo.status === 'string' && userInfo.status.toLowerCase() !== 'active') {
    throw new Error(`The provider account is ${userInfo.status.toLowerCase()}. Contact your provider.`)
  }

  return { serverTimezone: validTimezone(result.server_info?.timezone) }
}

export async function readProviderCredentials(): Promise<ProviderCredentials | null> {
  let stored: StoredCredentials
  try {
    stored = JSON.parse(await readFile(credentialsPath(), 'utf8')) as StoredCredentials
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw new Error('Saved provider details could not be read. Reconnect your account.')
  }

  if (stored.version !== 1 || typeof stored.encrypted !== 'string' || !safeStorage.isEncryptionAvailable()) {
    throw new Error('Windows secure credential storage is unavailable. Reconnect your account.')
  }

  try {
    const decrypted = JSON.parse(safeStorage.decryptString(Buffer.from(stored.encrypted, 'base64'))) as ProviderCredentials
    return { ...normalizeCredentials(decrypted), serverTimezone: validTimezone(decrypted.serverTimezone) }
  } catch {
    throw new Error('Saved provider details could not be decrypted. Reconnect your account.')
  }
}

export async function connectProvider(input: unknown): Promise<ProviderStatus> {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Windows secure credential storage is unavailable, so the account cannot be saved safely.')
  }

  const credentials = normalizeCredentials(input)
  const { serverTimezone } = await authenticate(credentials)
  categoryCache.clear()

  const savedCredentials = { ...credentials, serverTimezone }
  await saveCredentials(savedCredentials)

  return {
    connected: true,
    saved: true,
    serverUrl: credentials.serverUrl,
    username: credentials.username,
    serverTimezone,
    playbackHeaders: getPlaybackHeaders(credentials),
  }
}

export async function updateProviderPlaybackHeaders(input: unknown): Promise<ProviderStatus> {
  const credentials = await readProviderCredentials()
  if (!credentials) throw new Error('Connect your provider account before changing playback headers.')

  const playbackHeaders = normalizePlaybackHeaders(input)
  const updatedCredentials = {
    ...credentials,
    userAgent: playbackHeaders.userAgent,
    referer: playbackHeaders.referer,
    origin: playbackHeaders.origin,
  }
  await saveCredentials(updatedCredentials)
  return providerStatusFromCredentials(updatedCredentials, true)
}

export async function getProviderStatus(): Promise<ProviderStatus> {
  let credentials: ProviderCredentials | null
  try {
    credentials = await readProviderCredentials()
  } catch (error) {
    return { connected: false, saved: true, message: error instanceof Error ? error.message : 'Reconnect your provider account.' }
  }

  if (!credentials) return { connected: false, saved: false }

  try {
    const { serverTimezone } = await authenticate(credentials)
    return {
      connected: true,
      saved: true,
      serverUrl: credentials.serverUrl,
      username: credentials.username,
      serverTimezone: serverTimezone ?? credentials.serverTimezone,
      playbackHeaders: getPlaybackHeaders(credentials),
    }
  } catch {
    return {
      connected: false,
      saved: true,
      serverUrl: credentials.serverUrl,
      username: credentials.username,
      serverTimezone: credentials.serverTimezone,
      playbackHeaders: getPlaybackHeaders(credentials),
      message: 'Saved account could not connect. Check your internet connection or reconnect your provider.',
    }
  }
}

export async function disconnectProvider(): Promise<ProviderStatus> {
  await rm(credentialsPath(), { force: true })
  categoryCache.clear()
  return { connected: false, saved: false }
}

async function fetchAction(credentials: ProviderCredentials, action: string, parameters: Record<string, string> = {}): Promise<unknown> {
  const endpoint = apiUrl(credentials)
  endpoint.searchParams.set('action', action)
  for (const [key, value] of Object.entries(parameters)) endpoint.searchParams.set(key, value)

  let response: Response
  try {
    response = await fetch(endpoint, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error('The provider catalog request timed out.')
    }
    throw new Error('Could not reach the provider catalog. Check your connection and try refreshing.')
  }

  if (!response.ok) throw new Error(`The provider returned HTTP ${response.status}.`)

  try {
    return await response.json() as unknown
  } catch {
    throw new Error('The provider returned an unreadable catalog response.')
  }
}

async function fetchArray<T>(credentials: ProviderCredentials, action: string, parameters: Record<string, string> = {}): Promise<T[]> {
  const result = await fetchAction(credentials, action, parameters)
  if (!Array.isArray(result)) throw new Error(`The provider did not return a list for ${action}.`)
  return result as T[]
}

function loadSection(
  credentials: ProviderCredentials,
  kind: ProviderContentKind,
  entries: XtreamItem[],
  categories: ProviderCategory[],
): ProviderCatalogItem[] {
  const categoryNames = new Map(categories.map((category) => [category.id, category.name]))
  return entries.flatMap((entry) => {
    const id = String(entry.stream_id ?? entry.series_id ?? '')
    const title = String(entry.name ?? entry.title ?? '').trim()
    if (!id || !title) return []

    const categoryId = String(entry.category_id ?? '')
    const archiveDays = Math.max(0, Number(entry.tv_archive_duration) || 0)
    return [{
      id,
      title,
      kind,
      categoryId,
      categoryName: categoryNames.get(categoryId) || 'Uncategorized',
      iconUrl: String(entry.stream_icon ?? entry.cover ?? ''),
      containerExtension: String(entry.container_extension ?? ''),
      addedTimestamp: addedTimestamp(entry.added ?? entry.last_modified),
      archiveAvailable: kind === 'live' && (Number(entry.tv_archive) === 1 || archiveDays > 0),
      archiveDays,
    }]
  })
}

const sectionActions: Record<ProviderContentKind, { categories: string; items: string }> = {
  live: { categories: 'get_live_categories', items: 'get_live_streams' },
  movie: { categories: 'get_vod_categories', items: 'get_vod_streams' },
  series: { categories: 'get_series_categories', items: 'get_series' },
}

async function fetchCategories(credentials: ProviderCredentials, kind: ProviderContentKind): Promise<ProviderCategory[]> {
  const cacheKey = categoryCacheKey(credentials, kind)
  const cachedCategories = categoryCache.get(cacheKey)
  if (cachedCategories) return cachedCategories

  const rawCategories = await fetchArray<XtreamCategory>(credentials, sectionActions[kind].categories)
  const categories = rawCategories.flatMap((category) => {
    const id = String(category.category_id ?? '')
    const name = String(category.category_name ?? '').trim()
    return id && name ? [{ id, name }] : []
  })
  categoryCache.set(cacheKey, categories)
  return categories
}

export async function loadStartupCatalog(onProgress: (progress: ProviderLoadProgress) => void): Promise<ProviderCatalog> {
  const credentials = await readProviderCredentials()
  if (!credentials) throw new Error('Connect your provider account before loading its catalog.')
  categoryCache.clear()

  const loadFirstCategory = async (kind: ProviderContentKind): Promise<{
    categories: ProviderCategory[]
    selectedCategoryId: string
    items: ProviderCatalogItem[]
    error?: string
  }> => {
    onProgress({ phase: kind, status: 'loading' })
    try {
      const [categories, entries] = await Promise.all([
        fetchCategories(credentials, kind),
        fetchArray<XtreamItem>(credentials, sectionActions[kind].items),
      ])
      const items = loadSection(credentials, kind, entries, categories)
      const firstCategory = categories[0]
      onProgress({ phase: kind, status: 'complete', message: `${items.length} items` })
      return { categories, selectedCategoryId: firstCategory?.id ?? '', items }
    } catch (error) {
      const message = errorMessage(error)
      onProgress({ phase: kind, status: 'error', message })
      return { categories: [], selectedCategoryId: '', items: [], error: message }
    }
  }

  const [live, movies, series] = await Promise.all([
    loadFirstCategory('live'),
    loadFirstCategory('movie'),
    loadFirstCategory('series'),
  ])

  let initialEpg: Awaited<ReturnType<typeof loadChannelEpg>> = []
  let initialEpgChannelId = ''
  let epgError: string | undefined
  const firstChannel = live.items.find((item) => item.kind === 'live')
  if (firstChannel) {
    onProgress({ phase: 'epg', status: 'loading' })
    initialEpgChannelId = firstChannel.id
    try {
      initialEpg = await loadChannelEpg(firstChannel.id)
      onProgress({ phase: 'epg', status: 'complete', message: `${initialEpg.length} programs` })
    } catch (error) {
      epgError = errorMessage(error)
      onProgress({ phase: 'epg', status: 'error', message: epgError })
    }
  } else {
    onProgress({ phase: 'epg', status: 'skipped', message: 'No live channel available' })
  }

  return {
    live: live.items,
    movies: movies.items,
    series: series.items,
    categories: { live: live.categories, movie: movies.categories, series: series.categories },
    selectedCategoryIds: { live: live.selectedCategoryId, movie: movies.selectedCategoryId, series: series.selectedCategoryId },
    initialEpg,
    initialEpgChannelId,
    errors: {
      ...(live.error ? { live: live.error } : {}),
      ...(movies.error ? { movies: movies.error } : {}),
      ...(series.error ? { series: series.error } : {}),
      ...(epgError ? { epg: epgError } : {}),
    },
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The provider catalog could not be loaded.'
}

function decodeProviderText(value: unknown): string {
  if (typeof value !== 'string') return ''
  const candidate = value.trim()
  if (candidate.length < 8 || candidate.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(candidate)) return candidate
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(candidate, 'base64'))
    const readableCharacters = decoded.split('').filter((character) => character >= ' ' && character !== '\u007f').length
    return decoded.length < 3 || readableCharacters / decoded.length < 0.85 ? candidate : decoded
  } catch {
    return candidate
  }
}

function timestamp(value: string | number | undefined, fallback: string | undefined): number {
  const numericValue = Number(value)
  if (Number.isFinite(numericValue) && numericValue > 0) return numericValue > 10_000_000_000 ? numericValue / 1000 : numericValue
  if (!fallback) return 0
  const parsed = Date.parse(fallback)
  return Number.isNaN(parsed) ? 0 : parsed / 1000
}

export async function loadChannelEpg(streamId: string) {
  if (!/^\d+$/.test(streamId)) throw new Error('Invalid channel ID.')
  const credentials = await readProviderCredentials()
  if (!credentials) throw new Error('Connect your provider account before loading channel information.')
  const result = await fetchAction(credentials, 'get_short_epg', { stream_id: streamId, limit: '6' }) as { epg_listings?: XtreamEpgItem[] }
  if (!Array.isArray(result?.epg_listings)) return []

  return result.epg_listings.map((item) => ({
    title: decodeProviderText(item.title) || 'Untitled program',
    description: decodeProviderText(item.description),
    start: item.start ?? '',
    end: item.end ?? '',
    startTimestamp: timestamp(item.start_timestamp, item.start),
    endTimestamp: timestamp(item.stop_timestamp, item.end),
  }))
}

export async function loadSeriesEpisodes(seriesId: string): Promise<ProviderSeriesInfo> {
  if (!/^\d+$/.test(seriesId)) throw new Error('Invalid series ID.')
  const credentials = await readProviderCredentials()
  if (!credentials) throw new Error('Connect your provider account before loading episodes.')
  const result = await fetchAction(credentials, 'get_series_info', { series_id: seriesId }) as XtreamSeriesInfo
  if (!result?.episodes || typeof result.episodes !== 'object') throw new Error('The provider did not return episodes for this series.')

  const episodes = Object.entries(result.episodes).flatMap(([season, seasonEpisodes]) => {
    if (!Array.isArray(seasonEpisodes)) return []
    return seasonEpisodes.flatMap((episode) => {
      const id = String(episode.id ?? '')
      if (!/^\d+$/.test(id)) return []
      return [{
        id,
        title: decodeProviderText(episode.title) || `Episode ${episode.episode_num ?? ''}`.trim(),
        season,
        episodeNumber: String(episode.episode_num ?? ''),
        extension: String(episode.container_extension ?? 'mp4').replace(/[^a-zA-Z0-9]/g, '') || 'mp4',
        plot: decodeProviderText(episode.info?.plot),
        artworkUrl: String(episode.info?.movie_image ?? episode.info?.cover ?? ''),
        durationSeconds: durationSeconds(episode.info?.duration_secs, episode.info?.duration),
      }]
    })
  })
  return { plot: decodeProviderText(result.info?.plot), episodes }
}

export async function loadVodInfo(streamId: string): Promise<ProviderMediaInfo> {
  if (!/^\d+$/.test(streamId)) throw new Error('Invalid movie ID.')
  const credentials = await readProviderCredentials()
  if (!credentials) throw new Error('Connect your provider account before loading movie information.')
  const result = await fetchAction(credentials, 'get_vod_info', { vod_id: streamId }) as XtreamVodInfo
  return {
    durationSeconds: durationSeconds(result?.info?.duration_secs, result?.info?.duration),
    extension: String(result?.movie_data?.container_extension ?? '').replace(/[^a-zA-Z0-9]/g, ''),
    plot: decodeProviderText(result?.info?.plot),
  }
}

function addedTimestamp(value: string | number | undefined): number {
  if (value === undefined || value === '') return 0
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 10_000_000_000 ? numeric / 1000 : numeric
  const parsed = Date.parse(String(value))
  return Number.isNaN(parsed) ? 0 : parsed / 1000
}

function durationSeconds(seconds: string | number | undefined, duration: string | undefined): number {
  const numeric = Number(seconds)
  if (Number.isFinite(numeric) && numeric > 0) return numeric
  if (!duration) return 0
  const parts = duration.split(':').map(Number)
  if (parts.length === 3 && parts.every(Number.isFinite)) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

export async function loadChannelArchiveEpg(streamId: string) {
  if (!/^\d+$/.test(streamId)) throw new Error('Invalid channel ID.')
  const credentials = await readProviderCredentials()
  if (!credentials) throw new Error('Connect your provider account before loading catch-up information.')
  const result = await fetchAction(credentials, 'get_simple_data_table', { stream_id: streamId }) as { epg_listings?: XtreamEpgItem[] }
  if (!Array.isArray(result?.epg_listings)) return []

  return result.epg_listings.map((item) => ({
    title: decodeProviderText(item.title) || 'Untitled program',
    description: decodeProviderText(item.description),
    start: item.start ?? '',
    end: item.end ?? '',
    startTimestamp: timestamp(item.start_timestamp, item.start),
    endTimestamp: timestamp(item.stop_timestamp, item.end),
  }))
}