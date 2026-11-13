import { app, net, protocol } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import { Readable } from 'node:stream'
import ffmpegPath from 'ffmpeg-static'
import { SUBTITLE_WINDOW_SECONDS, type PlaybackDiagnosticEntry, type PlaybackMediaDetails, type PlaybackRequest, type PlaybackSession, type PlaybackTrack, type ProviderPlaybackHeaders } from '../shared/provider'
import { getPlaybackHeaders, redactPlaybackHeaderValues } from '../shared/playbackHeaders'
import { appendFfmpegTimestampDiagnostic, getFfmpegInputReadStatus, getFfmpegMuxerError, getFfmpegVersion } from '../shared/transcodeDiagnostics'
import { loadChannelArchiveEpg, loadChannelEpg, loadSeriesEpisodes } from './provider'
import { readProviderCredentials } from './provider'

interface StreamSession {
  upstreamUrl: URL
  requestHeaders: ProviderPlaybackHeaders
  streamResources: Map<string, URL>
  streamResourceIds: Map<string, string>
  kind: PlaybackRequest['kind']
  extension: string
  createdAt: number
  diagnostics: PlaybackDiagnosticEntry[]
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
const closedSessionDiagnostics = new Map<string, PlaybackDiagnosticEntry[]>()
const transcodeExtensions = new Set(['mkv', 'avi', 'flv', 'wmv', 'mov'])
const textSubtitleCodecs = new Set(['ass', 'ssa', 'subrip', 'srt', 'mov_text', 'webvtt', 'text'])
const MAX_SESSION_DIAGNOSTICS = 2000
const MAX_SESSION_STREAM_RESOURCES = 2000
const MAX_TRANSCODE_DIAGNOSTIC_TEXT = 32 * 1024
const MAX_REDACTED_TRANSCODE_LOG_LENGTH = 40 * 1024
let previousSystemCpuTimes: Array<{ idle: number; total: number }> | undefined
const SAFE_HTTP_RESPONSE_HEADERS = new Set([
  'accept-ranges',
  'cache-control',
  'content-encoding',
  'content-length',
  'content-range',
  'content-type',
  'date',
  'retry-after',
  'server',
  'transfer-encoding',
])
const TRANSCODE_PROGRESS_KEYS = new Set([
  'frame',
  'fps',
  'bitrate',
  'total_size',
  'out_time_us',
  'out_time_ms',
  'out_time',
  'dup_frames',
  'drop_frames',
  'speed',
  'progress',
])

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

function localStreamUri(rawUri: string, manifestUrl: URL, token: string, session: StreamSession): string {
  let target: URL
  try {
    target = new URL(rawUri, manifestUrl)
  } catch {
    return rawUri
  }

  if (target.origin !== manifestUrl.origin) return rawUri
  let resourceId = session.streamResourceIds.get(target.href)
  if (!resourceId) {
    resourceId = randomBytes(12).toString('hex')
    session.streamResourceIds.set(target.href, resourceId)
    session.streamResources.set(resourceId, target)
    if (session.streamResources.size > MAX_SESSION_STREAM_RESOURCES) {
      const oldestResourceId = session.streamResources.keys().next().value
      if (oldestResourceId) {
        const oldestUrl = session.streamResources.get(oldestResourceId)
        session.streamResources.delete(oldestResourceId)
        if (oldestUrl) session.streamResourceIds.delete(oldestUrl.href)
      }
    }
  }
  return `signal-stream://stream/${token}/${resourceId}`
}

function rewriteManifest(text: string, manifestUrl: URL, token: string, session: StreamSession): string {
  return text
    .replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${localStreamUri(uri, manifestUrl, token, session)}"`)
    .split(/\r?\n/)
    .map((line) => line && !line.startsWith('#') ? localStreamUri(line, manifestUrl, token, session) : line)
    .join('\n')
}

function resolveFfmpegPath(): string | null {
  if (!ffmpegPath) return null
  return app.isPackaged ? ffmpegPath.replace('app.asar', 'app.asar.unpacked') : ffmpegPath
}

function ffmpegHttpInputOptions(headers: ProviderPlaybackHeaders): string[] {
  const options: string[] = []
  if (headers.userAgent) options.push('-user_agent', headers.userAgent)
  if (headers.referer) options.push('-referer', headers.referer)
  if (headers.origin) options.push('-headers', `Origin: ${headers.origin}\r\n`)
  return options
}

function providerRequestHeaders(headers: ProviderPlaybackHeaders): Headers {
  const requestHeaders = new Headers()
  if (headers.userAgent) requestHeaders.set('User-Agent', headers.userAgent)
  if (headers.referer) requestHeaders.set('Referer', headers.referer)
  if (headers.origin) requestHeaders.set('Origin', headers.origin)
  return requestHeaders
}

function recordSessionDiagnostic(
  session: StreamSession,
  event: string,
  details?: Record<string, string | number | boolean | null>,
): void {
  session.diagnostics.push({
    timestamp: new Date().toISOString(),
    elapsedMs: Date.now() - session.createdAt,
    event,
    details: {
      kind: session.kind,
      format: session.extension,
      transcoded: session.transcodeMode !== null,
      ...details,
    },
  })
  if (session.diagnostics.length > MAX_SESSION_DIAGNOSTICS) session.diagnostics.shift()
}

function redactDiagnosticText(
  text: string,
  upstreamUrl: URL,
  maxLength = 8000,
  requestHeaders: ProviderPlaybackHeaders = {},
): string {
  const sourceUrl = new URL(upstreamUrl)
  sourceUrl.search = ''
  const sourcePrefix = `${sourceUrl.origin}${sourceUrl.pathname}`
  let redacted = text.split(sourcePrefix).join(`${sourceUrl.origin}/[redacted-stream-path]`)
  redacted = redactPlaybackHeaderValues(redacted, requestHeaders)
  redacted = redacted.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const url = new URL(match)
      return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}/[redacted-path]`
    } catch {
      return '[redacted-url]'
    }
  })
  redacted = redacted.replace(/([?&](?:username|user|password|pass|token|auth|key|apikey|secret|signature)=)[^&\s"'<>]*/gi, '$1[redacted]')
  redacted = redacted.replace(/\b(?:username|user|password|pass|token|auth|api[_-]?key|secret|signature)\s*[:=]\s*[^&\s"'<>]+/gi, (match) => `${match.split(/[:=]/, 1)[0]}=[redacted]`)
  redacted = redacted.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '[redacted-authorization]')
  redacted = redacted.replace(/\/(live|movie|series|timeshift)\/[^\s"'<>]*/gi, '/$1/[redacted-stream-path]')
  redacted = redacted.replace(/((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*)[^\r\n]*/gi, '$1[redacted]')
  return redacted.slice(0, maxLength)
}

function getTranscodeResourceDetails(): Record<string, string | number | boolean | null> {
  const memory = process.memoryUsage()
  const cpus = os.cpus()
  const currentCpuTimes = cpus.map(({ times }) => ({
    idle: times.idle,
    total: times.user + times.nice + times.sys + times.idle + times.irq,
  }))
  const [loadAverage1m, loadAverage5m, loadAverage15m] = os.loadavg()
  const supportsLoadAverage = process.platform !== 'win32'
  const previousCpuTimes = previousSystemCpuTimes
  let systemCpuUsagePercent: number | null = null
  if (previousCpuTimes?.length === currentCpuTimes.length) {
    const totalDelta = currentCpuTimes.reduce((sum, cpu, index) =>
      sum + cpu.total - previousCpuTimes[index].total, 0)
    const idleDelta = currentCpuTimes.reduce((sum, cpu, index) =>
      sum + cpu.idle - previousCpuTimes[index].idle, 0)
    if (totalDelta > 0) {
      systemCpuUsagePercent = Math.min(100, Math.max(0, Math.round((1 - idleDelta / totalDelta) * 1000) / 10))
    }
  }
  previousSystemCpuTimes = currentCpuTimes
  return {
    systemPlatform: process.platform,
    systemArchitecture: process.arch,
    logicalCpuCount: cpus.length,
    systemCpuUsagePercent,
    systemTotalMemoryBytes: os.totalmem(),
    systemFreeMemoryBytes: os.freemem(),
    systemLoadAverage1m: supportsLoadAverage ? loadAverage1m : null,
    systemLoadAverage5m: supportsLoadAverage ? loadAverage5m : null,
    systemLoadAverage15m: supportsLoadAverage ? loadAverage15m : null,
    appProcessRssBytes: memory.rss,
    appProcessHeapUsedBytes: memory.heapUsed,
  }
}

async function startTranscode(session: StreamSession, requestSignal: AbortSignal): Promise<Response> {
  const executable = resolveFfmpegPath()
  if (!executable) return new Response('MKV transcoding is unavailable.', { status: 501, headers: corsHeaders() })

  const audioMap = session.requestedAudioTrackIndex === undefined
    ? ['-map', '0:a:0?']
    : ['-map', `0:${session.requestedAudioTrackIndex}?`]
  const codecArguments = session.transcodeMode === 'audio'
    ? ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ac', '2']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-ac', '2']
  const transcoder = spawn(executable, [
    '-loglevel', 'debug', '-debug_ts', '-nostdin',
    '-stats_period', '5', '-progress', 'pipe:2',
    ...(session.startOffsetSeconds > 0 ? ['-ss', String(session.startOffsetSeconds)] : []),
    '-fflags', '+genpts+discardcorrupt',
    ...ffmpegHttpInputOptions(session.requestHeaders),
    '-re',
    '-i', session.upstreamUrl.href,
    '-map', '0:v:0?', ...audioMap,
    ...codecArguments,
    '-avoid_negative_ts', 'make_zero',
    '-muxdelay', '0',
    '-muxpreload', '0',
    '-mpegts_flags', '+initial_discontinuity',
    '-f', 'mpegts', 'pipe:1',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  session.transcoder = transcoder
  const startedAt = Date.now()
  let stderrHead = ''
  let stderrTail = ''
  let stderrLength = 0
  let stderrPending = ''
  let outputBytes = 0
  let lastProgressDiagnosticAt = startedAt
  let lastOutputSampleAt = startedAt
  let lastOutputSampleBytes = 0
  let requestMethod: string | null = null
  let requestStartedAt: number | null = null
  let httpRequestCount = 0
  let pendingHttpResponse: {
    requestMethod: string | null
    status: number
    statusText: string
    headers: Record<string, string>
    hasHeaders: boolean
    requestElapsedMs: number | null
  } | null = null
  let httpResponseCount = 0
  const transcodeProgress: Record<string, string> = {}
  const timestampDiagnostics: string[] = []
  let ffmpegVersion: string | null = null
  let lastMuxerError: string | null = null
  let requestSignalAborted = false
  let responseBodyCancelled = false
  let cancellationOrigin: 'request-abort' | 'response-body-cancel' | null = null
  const flushHttpResponse = (): void => {
    if (!pendingHttpResponse) return
    httpResponseCount += 1
    if (httpResponseCount <= 20) {
      recordSessionDiagnostic(session, 'transcode-http-response', {
        responseIndex: httpResponseCount,
        requestMethod: pendingHttpResponse.requestMethod,
        status: pendingHttpResponse.status,
        statusText: redactDiagnosticText(pendingHttpResponse.statusText, session.upstreamUrl, 200, session.requestHeaders),
        requestElapsedMs: pendingHttpResponse.requestElapsedMs,
        safeHeaders: JSON.stringify(pendingHttpResponse.headers),
      })
    }
    pendingHttpResponse = null
  }
  const appendDiagnosticLine = (line: string): void => {
    ffmpegVersion ??= getFfmpegVersion(line)
    appendFfmpegTimestampDiagnostic(
      timestampDiagnostics,
      redactDiagnosticText(line, session.upstreamUrl, 600, session.requestHeaders),
    )
    const muxerError = getFfmpegMuxerError(line)
    if (muxerError) {
      lastMuxerError = redactDiagnosticText(muxerError, session.upstreamUrl, 500, session.requestHeaders)
    }
    const text = `${redactDiagnosticText(line, session.upstreamUrl, 8000, session.requestHeaders)}\n`
    stderrLength += text.length
    stderrHead = (stderrHead + text).slice(0, 8 * 1024)
    stderrTail = (stderrTail + text).slice(-MAX_TRANSCODE_DIAGNOSTIC_TEXT)
    const requestMatch = line.match(/\brequest:\s*(GET|HEAD|POST|PUT|DELETE)\b/i)
    if (requestMatch) {
      flushHttpResponse()
      requestMethod = requestMatch[1].toUpperCase()
      requestStartedAt = Date.now()
      httpRequestCount += 1
      if (httpRequestCount <= 20) {
        recordSessionDiagnostic(session, 'transcode-http-request', {
          requestIndex: httpRequestCount,
          requestMethod,
        })
      }
    }
    const statusMatch = line.match(/\bHTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+([^\r\n]*))?/i)
    const statusCode = Number(statusMatch?.[1] ?? line.match(/\bhttp_code=(\d{3})\b/i)?.[1])
    if (statusCode) {
      if (pendingHttpResponse?.status === statusCode) {
        pendingHttpResponse.statusText ||= (statusMatch?.[2] ?? '').trim()
        return
      }
      flushHttpResponse()
      pendingHttpResponse = {
        requestMethod,
        status: statusCode,
        statusText: (statusMatch?.[2] ?? '').trim(),
        headers: {},
        hasHeaders: false,
        requestElapsedMs: requestStartedAt === null ? null : Date.now() - requestStartedAt,
      }
      return
    }
    const headerMatch = line.match(/\bheader=['"]?([A-Za-z0-9-]+):\s*(.*?)['"]?\s*$/i)
      ?? line.match(/^\s*(?:\[[^\]]+\]\s*)?([A-Za-z0-9-]+):\s*(.*?)\s*$/)
    if (!pendingHttpResponse) return
    if (headerMatch) {
      pendingHttpResponse.hasHeaders = true
      const name = headerMatch[1].toLowerCase()
      const value = redactDiagnosticText(headerMatch[2].replace(/['"]\s*$/, ''), session.upstreamUrl, 500, session.requestHeaders)
      if (SAFE_HTTP_RESPONSE_HEADERS.has(name)) pendingHttpResponse.headers[name] = value
      return
    }
    if (pendingHttpResponse.hasHeaders && line.trim()) flushHttpResponse()
  }
  transcoder.stderr?.on('data', (chunk: Buffer) => {
    const lines = (stderrPending + chunk.toString('utf8')).split(/[\r\n]+/)
    const pending = lines.pop() ?? ''
    stderrPending = pending.length <= MAX_TRANSCODE_DIAGNOSTIC_TEXT ? pending : ''
    if (pending.length > MAX_TRANSCODE_DIAGNOSTIC_TEXT) {
      appendDiagnosticLine('[oversized FFmpeg diagnostic line omitted]')
    }
    for (const line of lines) {
      appendDiagnosticLine(line)
      const separator = line.indexOf('=')
      if (separator <= 0) continue
      const key = line.slice(0, separator)
      if (!TRANSCODE_PROGRESS_KEYS.has(key)) continue
      transcodeProgress[key] = line.slice(separator + 1)
      if (key !== 'progress') continue
      const now = Date.now()
      if (now - lastProgressDiagnosticAt < 5_000 && transcodeProgress.progress !== 'end') continue
      lastProgressDiagnosticAt = now
      const outputBytesPerSecond = now > lastOutputSampleAt
        ? Math.max(0, Math.round((outputBytes - lastOutputSampleBytes) * 1000 / (now - lastOutputSampleAt)))
        : 0
      lastOutputSampleAt = now
      lastOutputSampleBytes = outputBytes
      recordSessionDiagnostic(session, 'transcode-progress', {
        ...transcodeProgress,
        outputBytes,
        outputBytesPerSecond,
        ...getTranscodeResourceDetails(),
        ffmpegLogTail: redactDiagnosticText(stderrTail.slice(-2000), session.upstreamUrl, 2000, session.requestHeaders),
      })
    }
  })
  transcoder.stdout?.on('close', () => {
    recordSessionDiagnostic(session, 'transcode-output-closed', {
      outputBytes,
      elapsedMs: Date.now() - startedAt,
      progress: transcodeProgress.progress ?? null,
      readableEnded: transcoder.stdout?.readableEnded ?? false,
      requestSignalAborted,
      responseBodyCancelled,
      cancellationOrigin,
    })
  })
  transcoder.stdout?.on('error', (error: Error) => {
    recordSessionDiagnostic(session, 'transcode-output-error', {
      errorName: error.name,
      errorMessage: redactDiagnosticText(error.message, session.upstreamUrl, 500, session.requestHeaders),
      outputBytes,
      requestSignalAborted,
      responseBodyCancelled,
      cancellationOrigin,
      ...transcodeProgress,
    })
  })
  transcoder.once('close', (code, signal) => {
    if (stderrPending) appendDiagnosticLine(stderrPending)
    stderrPending = ''
    flushHttpResponse()
    const stderr = stderrLength > MAX_TRANSCODE_DIAGNOSTIC_TEXT
      ? `${stderrHead}\n[... FFmpeg diagnostics truncated ...]\n${stderrTail}`
      : stderrTail
    const inputTruncated = /stream ends prematurely|error during demuxing|error retrieving a packet|input\/output error|i\/o error/i.test(stderr)
    const outputMuxFailed = /error submitting a packet to the muxer|error muxing a packet|error writing trailer|error closing file/i.test(stderr)
    const exitCode = code !== null && code > 0x7fffffff ? code - 0x1_0000_0000 : code
    const failureDetails = {
      ffmpegVersion,
      inputReadStatus: getFfmpegInputReadStatus(stderr, inputTruncated),
      lastMuxerError,
      requestSignalAborted,
      responseBodyCancelled,
      cancellationOrigin,
    }
    if (inputTruncated) {
      recordSessionDiagnostic(session, 'transcode-input-truncated', {
        outputBytes,
        elapsedMs: Date.now() - startedAt,
        ...failureDetails,
        ...transcodeProgress,
        ...getTranscodeResourceDetails(),
      })
    }
    if (outputMuxFailed || code !== 0 && signal === null) {
      recordSessionDiagnostic(session, 'transcode-output-failed', {
        exitCode,
        signal,
        outputBytes,
        elapsedMs: Date.now() - startedAt,
        muxerError: outputMuxFailed,
        ...failureDetails,
        ...transcodeProgress,
        ...getTranscodeResourceDetails(),
      })
    }
    recordSessionDiagnostic(session, 'transcode-process-closed', {
      exitCode,
      signal,
      outputBytes,
      elapsedMs: Date.now() - startedAt,
      inputTruncated,
      outputMuxFailed,
      ...failureDetails,
      ...((outputMuxFailed || code !== 0 && signal === null) ? {
        timestampDiagnostics: JSON.stringify(timestampDiagnostics),
      } : {}),
      ...transcodeProgress,
      ...getTranscodeResourceDetails(),
      stderr: redactDiagnosticText(stderr, session.upstreamUrl, MAX_REDACTED_TRANSCODE_LOG_LENGTH, session.requestHeaders),
    })
    if (session.transcoder === transcoder) session.transcoder = undefined
  })
  let processStarted = false
  let resolveStartup: (started: boolean) => void = () => {}
  const startup = new Promise<boolean>((resolve) => { resolveStartup = resolve })
  transcoder.once('spawn', () => {
    processStarted = true
    recordSessionDiagnostic(session, 'transcode-process-started', {
      elapsedMs: Date.now() - startedAt,
      ...getTranscodeResourceDetails(),
    })
    resolveStartup(true)
  })
  transcoder.on('error', () => {
    recordSessionDiagnostic(session, 'transcode-process-error', {
      outputBytes,
      ...transcodeProgress,
      ...getTranscodeResourceDetails(),
      stderr: redactDiagnosticText(`${stderrTail}\n${stderrPending}`, session.upstreamUrl, MAX_REDACTED_TRANSCODE_LOG_LENGTH, session.requestHeaders),
    })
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
  const sourceBody = Readable.toWeb(transcoder.stdout!) as ReadableStream<Uint8Array>
  const reader = sourceBody.getReader()
  let cancellationPromise: Promise<void> | null = null
  let removeRequestAbortListener = (): void => {}
  const cancelOutput = (origin: 'request-abort' | 'response-body-cancel'): Promise<void> => {
    if (cancellationPromise) return cancellationPromise

    cancellationOrigin = origin
    requestSignalAborted ||= origin === 'request-abort'
    responseBodyCancelled ||= origin === 'response-body-cancel'
    recordSessionDiagnostic(session, origin === 'request-abort'
      ? 'transcode-request-aborted'
      : 'transcode-response-body-cancelled', {
      outputBytes,
      processRunning: transcoder.exitCode === null && transcoder.signalCode === null,
    })
    removeRequestAbortListener()
    cancellationPromise = reader.cancel().then(() => {
      if (transcoder.exitCode !== null || transcoder.signalCode !== null || transcoder.killed) return
      const killRequested = transcoder.kill()
      recordSessionDiagnostic(session, 'transcode-process-cancel-requested', { origin, killRequested })
    }).catch((error: unknown) => {
      recordSessionDiagnostic(session, 'transcode-response-cancel-failed', {
        origin,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
      if (transcoder.exitCode === null && transcoder.signalCode === null && !transcoder.killed) {
        const killRequested = transcoder.kill()
        recordSessionDiagnostic(session, 'transcode-process-cancel-requested', { origin, killRequested })
      }
    })
    return cancellationPromise
  }
  const onRequestAbort = (): void => { void cancelOutput('request-abort') }
  removeRequestAbortListener = () => requestSignal.removeEventListener('abort', onRequestAbort)
  requestSignal.addEventListener('abort', onRequestAbort, { once: true })
  if (requestSignal.aborted) onRequestAbort()
  const measuredBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          removeRequestAbortListener()
          reader.releaseLock()
          if (controller.desiredSize !== null) controller.close()
          return
        }
        outputBytes += value.byteLength
        if (controller.desiredSize !== null) controller.enqueue(value)
      } catch (error) {
        removeRequestAbortListener()
        if (controller.desiredSize !== null) controller.error(error)
      }
    },
    cancel() {
      return cancelOutput('response-body-cancel')
    },
  })
  return new Response(measuredBody, { headers })
}

function discoverTracks(
  url: URL,
  requestHeaders: ProviderPlaybackHeaders = {},
  activeProcesses?: Set<ChildProcess>,
): Promise<{ tracks: PlaybackTrack[]; mediaDetails?: PlaybackMediaDetails; error?: string }> {
  const executable = resolveFfmpegPath()
  if (!executable) return Promise.resolve({ tracks: [], error: 'Track discovery is unavailable because FFmpeg could not be found.' })

  return new Promise((resolve) => {
    const child = spawn(executable, [
      '-hide_banner', '-nostdin', ...ffmpegHttpInputOptions(requestHeaders), '-i', url.href, '-t', '0', '-f', 'null', '-',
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

    const resourceId = relativeParts.join('/')
    const upstreamUrl = !resourceId || resourceId === 'index.m3u8'
      ? session.upstreamUrl
      : relativeParts.length === 1
        ? session.streamResources.get(resourceId)
        : undefined
    if (!upstreamUrl) return new Response('Stream resource not found', { status: 404, headers: corsHeaders() })

    try {
      if (session.transcodeMode) {
        recordSessionDiagnostic(session, 'transcode-request-received')
        return await startTranscode(session, request.signal)
      }
      const headers = new Headers()
      providerRequestHeaders(session.requestHeaders).forEach((value, name) => headers.set(name, value))
      const range = request.headers.get('range')
      if (range) headers.set('Range', range)
      const requestStartedAt = Date.now()
      const upstream = await net.fetch(upstreamUrl.href, { method: request.method, headers, redirect: 'follow' })
      const responseHeaders = new Headers(upstream.headers)
      corsHeaders().forEach((value, name) => responseHeaders.set(name, value))
      const diagnosticHeaders = Object.fromEntries([
        'accept-ranges',
        'cache-control',
        'content-encoding',
        'content-length',
        'content-range',
        'content-type',
        'date',
        'last-modified',
        'retry-after',
        'server',
        'transfer-encoding',
      ].flatMap((name) => {
        const value = upstream.headers.get(name)
        return value === null ? [] : [[name, value]]
      }))
      recordSessionDiagnostic(session, 'provider-response', {
        status: upstream.status,
        ok: upstream.ok,
        method: request.method,
        providerHost: session.upstreamUrl.hostname,
        contentType: upstream.headers.get('content-type'),
        contentLength: Number(upstream.headers.get('content-length')) || null,
        contentRange: upstream.headers.get('content-range'),
        safeHeaders: JSON.stringify(diagnosticHeaders),
        elapsedMs: Date.now() - requestStartedAt,
        manifest: upstream.headers.get('content-type')?.toLowerCase().includes('mpegurl')
          || upstreamUrl.pathname.toLowerCase().endsWith('.m3u8'),
      })

      if (upstream.headers.get('content-type')?.toLowerCase().includes('mpegurl') || upstreamUrl.pathname.toLowerCase().endsWith('.m3u8')) {
        const manifest = await upstream.text()
        recordSessionDiagnostic(session, 'provider-manifest-read', {
          byteLength: Buffer.byteLength(manifest, 'utf8'),
          elapsedMs: Date.now() - requestStartedAt,
        })
        const body = rewriteManifest(manifest, new URL(upstream.url || upstreamUrl), token!, session)
        return new Response(body, { status: upstream.status, headers: responseHeaders })
      }

      if (request.method === 'HEAD' || !upstream.body) {
        return new Response(null, { status: upstream.status, headers: responseHeaders })
      }
      let outputBytes = 0
      const observedBody = upstream.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          outputBytes += chunk.byteLength
          controller.enqueue(chunk)
        },
        flush() {
          recordSessionDiagnostic(session, 'provider-stream-complete', {
            outputBytes,
            elapsedMs: Date.now() - requestStartedAt,
          })
        },
      }))
      return new Response(observedBody, { status: upstream.status, headers: responseHeaders })
    } catch (error) {
      recordSessionDiagnostic(session, 'provider-request-failed', {
        providerHost: session.upstreamUrl.hostname,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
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
  const transcodeMode = request.forceVideoTranscode
    ? 'full'
    : request.forceAudioTranscode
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
    ? await discoverTracks(upstreamUrl, getPlaybackHeaders(credentials))
    : null
  if (selectedAudioTrackDiscovery?.error) throw new Error(selectedAudioTrackDiscovery.error)
  if (request.audioTrackIndex !== undefined
    && !selectedAudioTrackDiscovery?.tracks.some((track) => track.kind === 'audio' && track.index === request.audioTrackIndex)) {
    throw new Error('The selected audio track is no longer available in this stream.')
  }
  const token = randomBytes(24).toString('hex')
  sessions.set(token, {
    upstreamUrl,
    requestHeaders: getPlaybackHeaders(credentials),
    kind: request.kind,
    extension,
    createdAt: Date.now(),
    diagnostics: [],
    transcodeMode,
    streamResources: new Map(),
    streamResourceIds: new Map(),
    startOffsetSeconds,
    durationSeconds,
    requestedAudioTrackIndex: request.audioTrackIndex,
    auxiliaryProcesses: new Set(),
    tracks: selectedAudioTrackDiscovery?.tracks ?? [],
    trackDiscoveryComplete: selectedAudioTrackDiscovery !== null,
  })
  const session = sessions.get(token)!
  recordSessionDiagnostic(session, 'session-created', {
    providerHost: upstreamUrl.hostname,
    transcodeMode,
    startOffsetSeconds,
    requestedAudioTrack: request.audioTrackIndex ?? null,
    hasCustomUserAgent: Boolean(session.requestHeaders.userAgent),
    hasCustomReferer: Boolean(session.requestHeaders.referer),
    hasCustomOrigin: Boolean(session.requestHeaders.origin),
  })

  return {
    url: `signal-stream://stream/${token}/index.m3u8`,
    token,
    format: transcodeMode ? 'ts' : extension,
    transcoded: transcodeMode !== null,
    transcodeMode,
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
  const result = await discoverTracks(session.upstreamUrl, session.requestHeaders, session.auxiliaryProcesses)
  if (!sessions.has(token)) throw new Error('Playback session expired while discovering tracks.')
  session.tracks = result.tracks
  session.trackDiscoveryError = result.error
  session.trackDiscoveryComplete = true
  return result
}

export function getPlaybackDiagnostics(token: string): PlaybackDiagnosticEntry[] {
  const session = sessions.get(token)
  return [...(session?.diagnostics ?? closedSessionDiagnostics.get(token) ?? [])]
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
      ...ffmpegHttpInputOptions(session.requestHeaders),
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
  if (session) {
    closedSessionDiagnostics.set(token, session.diagnostics)
    while (closedSessionDiagnostics.size > 20) {
      const oldestToken = closedSessionDiagnostics.keys().next().value
      if (oldestToken === undefined) break
      closedSessionDiagnostics.delete(oldestToken)
    }
  }
  session?.transcoder?.kill()
  session?.auxiliaryProcesses.forEach((process) => process.kill())
  sessions.delete(token)
}

export { loadChannelArchiveEpg, loadChannelEpg, loadSeriesEpisodes }