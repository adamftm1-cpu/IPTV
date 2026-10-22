import { app, net, protocol } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import { Readable } from 'node:stream'
import ffmpegPath from 'ffmpeg-static'
import { SUBTITLE_WINDOW_SECONDS, type PlaybackMediaDetails, type PlaybackRequest, type PlaybackSession, type PlaybackTrack } from '../shared/provider'
import { loadChannelArchiveEpg, loadChannelEpg, loadSeriesEpisodes } from './provider'
import { readProviderCredentials } from './provider'

interface StreamSession {
  upstreamUrl: URL
  streamPathPrefix: string
  transcodeMode: 'full' | 'audio' | null
  startOffsetSeconds: number
  durationSeconds: number
  requestedAudioTrackIndex?: number
  transcoder?: ChildProcess
  auxiliaryProcesses: Set<ChildProcess>
  tracks: PlaybackTrack[]
  trackDiscoveryComplete: boolean
  trackDiscoveryError?: string
}

const sessions = new Map<string, StreamSession>()
const transcodeExtensions = new Set(['mkv', 'avi', 'flv', 'wmv', 'mov'])
const textSubtitleCodecs = new Set(['ass', 'ssa', 'subrip', 'srt', 'mov_text', 'webvtt', 'text'])

protocol.registerSchemesAsPrivileged([{
  scheme: 'signal-stream',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}])

function corsHeaders(): Headers {
  return new Headers({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Content-Type',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range',
  })
}

function localStreamUri(rawUri: string, manifestUrl: URL, token: string, prefix: string): string {
  let target: URL
  try {
    target = new URL(rawUri, manifestUrl)
  } catch {
    return rawUri
  }

  if (target.origin !== manifestUrl.origin) return rawUri
  let relativePath = target.pathname.startsWith(prefix)
    ? target.pathname.slice(prefix.length)
    : posix.relative(posix.dirname(manifestUrl.pathname), target.pathname)
  if (!relativePath || relativePath === '.' || relativePath.startsWith('../') || posix.isAbsolute(relativePath)) return rawUri

  const encodedPath = relativePath.split('/').map(encodeURIComponent).join('/')
  return `signal-stream://stream/${token}/${encodedPath}${target.search}`
}

function rewriteManifest(text: string, manifestUrl: URL, token: string, prefix: string): string {
  return text
    .replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${localStreamUri(uri, manifestUrl, token, prefix)}"`)
    .split(/\r?\n/)
    .map((line) => line && !line.startsWith('#') ? localStreamUri(line, manifestUrl, token, prefix) : line)
    .join('\n')
}

function resolveFfmpegPath(): string | null {
  if (!ffmpegPath) return null
  return app.isPackaged ? ffmpegPath.replace('app.asar', 'app.asar.unpacked') : ffmpegPath
}

async function startTranscode(session: StreamSession): Promise<Response> {
  const executable = resolveFfmpegPath()
  if (!executable) return new Response('MKV transcoding is unavailable.', { status: 501, headers: corsHeaders() })

  const audioMap = session.requestedAudioTrackIndex === undefined
    ? ['-map', '0:a:0?']
    : ['-map', `0:${session.requestedAudioTrackIndex}?`]
  const codecArguments = session.transcodeMode === 'audio'
    ? ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ac', '2']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-ac', '2']
  const transcoder = spawn(executable, [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    ...(session.startOffsetSeconds > 0 ? ['-ss', String(session.startOffsetSeconds)] : []),
    '-i', session.upstreamUrl.href,
    '-map', '0:v:0?', ...audioMap,
    ...codecArguments, '-f', 'mpegts', 'pipe:1',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  session.transcoder = transcoder
  let processStarted = false
  let resolveStartup: (started: boolean) => void = () => {}
  const startup = new Promise<boolean>((resolve) => { resolveStartup = resolve })
  transcoder.once('spawn', () => {
    processStarted = true
    resolveStartup(true)
  })
  transcoder.on('error', () => {
    if (!processStarted) {
      resolveStartup(false)
      return
    }
    if (session.transcoder === transcoder) session.transcoder = undefined
    transcoder.stdout?.destroy(new Error('FFmpeg transcoding failed.'))
  })
  if (!await startup) {
    if (session.transcoder === transcoder) session.transcoder = undefined
    return new Response('FFmpeg could not be started.', { status: 502, headers: corsHeaders() })
  }

  const headers = corsHeaders()
  headers.set('Content-Type', 'video/mp2t')
  headers.set('Cache-Control', 'no-store')
  return new Response(Readable.toWeb(transcoder.stdout!) as ReadableStream<Uint8Array>, { headers })
}

function discoverTracks(url: URL, activeProcesses?: Set<ChildProcess>): Promise<{ tracks: PlaybackTrack[]; mediaDetails?: PlaybackMediaDetails; error?: string }> {
  const executable = resolveFfmpegPath()
  if (!executable) return Promise.resolve({ tracks: [], error: 'Track discovery is unavailable because FFmpeg could not be found.' })

  return new Promise((resolve) => {
    const child = spawn(executable, [
      '-hide_banner', '-nostdin', '-i', url.href, '-t', '0', '-f', 'null', '-',
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    activeProcesses?.add(child)
    let stderr = ''
    let settled = false
    const finish = (result: { tracks: PlaybackTrack[]; mediaDetails?: PlaybackMediaDetails; error?: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      activeProcesses?.delete(child)
      resolve(result)
    }
    const timeout = setTimeout(() => {
      child.kill()
      finish({ tracks: [], error: 'Track discovery timed out while reading the provider stream.' })
    }, 15_000)
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8').slice(0, 64 * 1024 - stderr.length)
    })
    child.once('error', () => finish({ tracks: [], error: 'Track discovery could not start FFmpeg.' }))
    child.once('close', () => {
      const inputSummary = stderr.split('Stream mapping:')[0]
      const streamMatches = Array.from(inputSummary.matchAll(/Stream #\d+:(\d+)(?:\[.*?\])?(?:\(([^)]+)\))?:\s*(Video|Audio|Subtitle):\s*([^,\s]+)([^\r\n]*)/gi))
      const tracks = streamMatches
        .flatMap((match): PlaybackTrack[] => {
          const kind = match[3].toLowerCase()
          if (kind !== 'audio' && kind !== 'subtitle') return []
          const codec = match[4].trim().toLowerCase()
          if (kind === 'subtitle' && !textSubtitleCodecs.has(codec)) return []
          return [{
            index: Number(match[1]),
            kind,
            language: match[2]?.trim() ?? '',
            codec,
            default: /\(default\)/i.test(match[5]),
          }]
        })
      const videoStream = streamMatches.find((match) => match[3].toLowerCase() === 'video')
      const audioStream = streamMatches.find((match) => match[3].toLowerCase() === 'audio')
      const videoResolution = videoStream?.[5].match(/\b(\d{2,5})x(\d{2,5})\b/)
      const audioChannels = audioStream?.[5].match(/,\s*(mono|stereo|[1-9](?:\.\d)?(?:\([^)]*\))?)\s*,/i)
      const audioSampleRate = audioStream?.[5].match(/\b(\d{4,6})\s*Hz\b/)
      const mediaDetails: PlaybackMediaDetails = {
        ...(videoStream ? { videoCodec: videoStream[4].toLowerCase() } : {}),
        ...(videoResolution ? { videoResolution: `${videoResolution[1]} x ${videoResolution[2]}` } : {}),
        ...(audioStream ? { audioCodec: audioStream[4].toLowerCase() } : {}),
        ...(audioChannels ? { audioChannels: audioChannels[1].toLowerCase() } : {}),
        ...(audioSampleRate ? { audioSampleRate: Number(audioSampleRate[1]) } : {}),
      }
      finish({ tracks, mediaDetails })
    })
  })
}

export function registerPlaybackProtocol(): void {
  protocol.handle('signal-stream', async (request) => {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() })
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 })

    const url = new URL(request.url)
    const [token, ...relativeParts] = url.pathname.split('/').filter(Boolean)
    const session = token ? sessions.get(token) : undefined
    if (!session) return new Response('Playback session expired', { status: 410, headers: corsHeaders() })

    const relativePath = relativeParts.map((part) => decodeURIComponent(part)).join('/')
    if (relativePath.split('/').some((part) => part === '..')) return new Response('Invalid stream path', { status: 400, headers: corsHeaders() })
    const upstreamUrl = relativePath && relativePath !== 'index.m3u8'
      ? new URL(relativePath.split('/').map(encodeURIComponent).join('/') + url.search, session.upstreamUrl)
      : session.upstreamUrl

    try {
      if (session.transcodeMode) return await startTranscode(session)
      const headers = new Headers()
      const range = request.headers.get('range')
      if (range) headers.set('Range', range)
      const upstream = await net.fetch(upstreamUrl.href, { method: request.method, headers, redirect: 'follow' })
      const responseHeaders = new Headers(upstream.headers)
      corsHeaders().forEach((value, name) => responseHeaders.set(name, value))

      if (upstream.headers.get('content-type')?.toLowerCase().includes('mpegurl') || upstreamUrl.pathname.toLowerCase().endsWith('.m3u8')) {
        const body = rewriteManifest(await upstream.text(), new URL(upstream.url || upstreamUrl), token!, session.streamPathPrefix)
        return new Response(body, { status: upstream.status, headers: responseHeaders })
      }

      return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers: responseHeaders })
    } catch {
      return new Response('Could not read the provider stream.', { status: 502, headers: corsHeaders() })
    }
  })
}

export async function openPlayback(input: unknown): Promise<PlaybackSession> {
  if (input === null || typeof input !== 'object') throw new Error('Invalid playback request.')
  const request = input as PlaybackRequest
  if (!['live', 'movie', 'episode', 'catchup'].includes(request.kind) || !/^\d+$/.test(request.id)) {
    throw new Error('Invalid provider stream ID.')
  }

  const credentials = await readProviderCredentials()
  if (!credentials) throw new Error('Reconnect your provider account to start playback.')
  const streamType = request.kind === 'episode' ? 'series' : request.kind === 'catchup' ? 'live' : request.kind
  const extension = String(request.extension ?? '').trim().toLowerCase() || (request.kind === 'live' ? 'ts' : 'mp4')
  if (!/^[a-zA-Z0-9]{1,8}$/.test(extension)) throw new Error('The provider did not supply a valid stream format.')
  if (request.audioTrackIndex !== undefined && (!Number.isInteger(request.audioTrackIndex) || request.audioTrackIndex < 0 || request.audioTrackIndex > 255)) {
    throw new Error('Invalid audio track selection.')
  }
  const transcodeMode = request.forceAudioTranscode
    ? 'audio'
    : transcodeExtensions.has(extension)
      ? 'full'
      : request.audioTrackIndex !== undefined
        ? 'audio'
        : null
  const durationSeconds = Math.max(0, Number(request.durationSeconds) || (request.kind === 'catchup'
    ? Number(request.endTimestamp) - Number(request.startTimestamp)
    : 0))
  const startOffsetSeconds = Math.max(0, Number(request.startOffsetSeconds) || 0)
  if (durationSeconds > 0 && startOffsetSeconds >= durationSeconds) throw new Error('Seek position must be before the end of the programme.')

  const server = new URL(credentials.serverUrl)
  const serverPath = server.pathname.replace(/\/+$/, '')
  const encodedUsername = encodeURIComponent(credentials.username)
  const encodedPassword = encodeURIComponent(credentials.password)
  let streamPathPrefix = `${serverPath}/${streamType}/${encodedUsername}/${encodedPassword}/`
  let upstreamUrl: URL
  if (request.kind === 'catchup') {
    const start = Number(request.startTimestamp)
    const end = Number(request.endTimestamp)
    const durationMinutes = Math.ceil((end - start) / 60)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end <= start || end > Date.now() / 1000 || durationMinutes > 720) {
      throw new Error('Choose a past EPG programme with a valid start and end time.')
    }
    const startText = formatProviderTime(start, credentials.serverTimezone)
    streamPathPrefix = `${serverPath}/timeshift/${encodedUsername}/${encodedPassword}/${durationMinutes}/${startText}/`
    upstreamUrl = new URL(`${streamPathPrefix}${request.id}.${extension}`, server.origin)
  } else {
    upstreamUrl = new URL(`${streamPathPrefix}${request.id}.${extension}`, server.origin)
  }
  const selectedAudioTrackDiscovery = request.audioTrackIndex !== undefined
    ? await discoverTracks(upstreamUrl)
    : null
  if (selectedAudioTrackDiscovery?.error) throw new Error(selectedAudioTrackDiscovery.error)
  if (request.audioTrackIndex !== undefined
    && !selectedAudioTrackDiscovery?.tracks.some((track) => track.kind === 'audio' && track.index === request.audioTrackIndex)) {
    throw new Error('The selected audio track is no longer available in this stream.')
  }
  const token = randomBytes(24).toString('hex')
  sessions.set(token, {
    upstreamUrl,
    streamPathPrefix,
    transcodeMode,
    startOffsetSeconds,
    durationSeconds,
    requestedAudioTrackIndex: request.audioTrackIndex,
    auxiliaryProcesses: new Set(),
    tracks: selectedAudioTrackDiscovery?.tracks ?? [],
    trackDiscoveryComplete: selectedAudioTrackDiscovery !== null,
  })

  return {
    url: `signal-stream://stream/${token}/index.m3u8`,
    token,
    format: transcodeMode ? 'ts' : extension,
    transcoded: transcodeMode !== null,
    durationSeconds,
  }
}

export async function loadPlaybackTracks(token: string): Promise<{ tracks: PlaybackTrack[]; error?: string }> {
  const session = sessions.get(token)
  if (!session) throw new Error('Playback session expired. Reopen the stream and try again.')
  if (session.trackDiscoveryComplete) {
    return {
      tracks: session.tracks,
      ...(session.trackDiscoveryError ? { error: session.trackDiscoveryError } : {}),
    }
  }
  const result = await discoverTracks(session.upstreamUrl, session.auxiliaryProcesses)
  if (!sessions.has(token)) throw new Error('Playback session expired while discovering tracks.')
  session.tracks = result.tracks
  session.trackDiscoveryError = result.error
  session.trackDiscoveryComplete = true
  return result
}

export async function loadPlaybackSubtitle(token: string, trackIndex: number, startOffsetSeconds: number): Promise<string> {
  let session = sessions.get(token)
  if (!session) throw new Error('Playback session expired. Reopen the stream and try again.')
  if (!session.trackDiscoveryComplete) {
    const discovery = await loadPlaybackTracks(token)
    if (discovery.error) throw new Error(discovery.error)
    session = sessions.get(token)
    if (!session) throw new Error('Playback session expired while loading tracks.')
  }
  if (!Number.isInteger(trackIndex) || !session.tracks.some((track) => track.kind === 'subtitle' && track.index === trackIndex)) {
    throw new Error('The selected subtitle track is no longer available.')
  }
  if (!Number.isFinite(startOffsetSeconds) || startOffsetSeconds < 0) {
    throw new Error('Invalid subtitle playback position.')
  }
  const logicalOffset = Math.floor(startOffsetSeconds)
  const remainingDuration = session.durationSeconds > 0 ? session.durationSeconds - logicalOffset : SUBTITLE_WINDOW_SECONDS
  if (remainingDuration <= 0) return 'WEBVTT\n\n'
  const subtitleWindowSeconds = Math.min(SUBTITLE_WINDOW_SECONDS, remainingDuration)
  const executable = resolveFfmpegPath()
  if (!executable) throw new Error('Subtitle conversion is unavailable because FFmpeg could not be found.')

  return new Promise((resolve, reject) => {
    const child = spawn(executable, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-ss', String(logicalOffset),
      '-i', session.upstreamUrl.href,
      '-t', String(subtitleWindowSeconds), '-map', `0:${trackIndex}`,
      '-c:s', 'webvtt', '-output_ts_offset', String(logicalOffset), '-f', 'webvtt', 'pipe:1',
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    session.auxiliaryProcesses.add(child)
    const chunks: Buffer[] = []
    let byteLength = 0
    let settled = false
    const finish = (error?: Error, subtitles = ''): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      session.auxiliaryProcesses.delete(child)
      if (error) reject(error)
      else resolve(subtitles)
    }
    const timeout = setTimeout(() => {
      child.kill()
      finish(new Error('Subtitle conversion timed out while reading the provider stream.'))
    }, 30_000)
    child.stdout?.on('data', (chunk: Buffer) => {
      byteLength += chunk.length
      if (byteLength > 16 * 1024 * 1024) {
        child.kill()
        finish(new Error('The subtitle track is too large to display.'))
        return
      }
      chunks.push(chunk)
    })
    child.once('error', () => finish(new Error('Subtitle conversion could not start FFmpeg.')))
    child.once('close', (code) => {
      if (code !== 0) {
        finish(new Error('FFmpeg could not convert this subtitle track.'))
        return
      }
      const subtitles = Buffer.concat(chunks).toString('utf8')
      if (!subtitles.startsWith('WEBVTT')) {
        finish(new Error('The selected subtitle track could not be converted to WebVTT.'))
        return
      }
      finish(undefined, subtitles)
    })
  })
}

function formatProviderTime(timestamp: number, timezone = 'UTC'): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(timestamp * 1000))
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}:${values.hour}-${values.minute}`
}

export function closePlayback(token: string): void {
  const session = sessions.get(token)
  session?.transcoder?.kill()
  session?.auxiliaryProcesses.forEach((process) => process.kill())
  sessions.delete(token)
}

export { loadChannelArchiveEpg, loadChannelEpg, loadSeriesEpisodes }