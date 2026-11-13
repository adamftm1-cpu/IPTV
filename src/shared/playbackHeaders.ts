import type { ProviderPlaybackHeaders } from './provider'

const MAX_PLAYBACK_HEADER_LENGTH = 1024
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

function normalizeHeaderValue(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${name} must be text.`)

  const normalized = value.trim()
  if (!normalized) return undefined
  if (normalized.length > MAX_PLAYBACK_HEADER_LENGTH || CONTROL_CHARACTERS.test(normalized)) {
    throw new Error(`${name} is invalid or too long.`)
  }
  return normalized
}

function normalizeHttpUrl(value: string | undefined, name: string, originOnly: boolean): string | undefined {
  if (!value) return undefined

  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} must be a valid HTTP or HTTPS URL.`)
  }

  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error(`${name} must be a valid HTTP or HTTPS URL without embedded credentials.`)
  }
  if (originOnly && (url.pathname !== '/' || url.search || url.hash)) {
    throw new Error('Origin must contain only the scheme, host, and optional port.')
  }

  if (originOnly) return url.origin
  url.hash = ''
  return url.href
}

export function normalizePlaybackHeaders(input: unknown): ProviderPlaybackHeaders {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Playback headers must be an object.')
  }

  const candidate = input as Record<string, unknown>
  const userAgent = normalizeHeaderValue(candidate.userAgent, 'User-Agent')
  const referer = normalizeHttpUrl(
    normalizeHeaderValue(candidate.referer, 'Referer'),
    'Referer',
    false,
  )
  const origin = normalizeHttpUrl(
    normalizeHeaderValue(candidate.origin, 'Origin'),
    'Origin',
    true,
  )

  return {
    ...(userAgent ? { userAgent } : {}),
    ...(referer ? { referer } : {}),
    ...(origin ? { origin } : {}),
  }
}

export function getPlaybackHeaders(headers: ProviderPlaybackHeaders): ProviderPlaybackHeaders {
  return {
    ...(headers.userAgent ? { userAgent: headers.userAgent } : {}),
    ...(headers.referer ? { referer: headers.referer } : {}),
    ...(headers.origin ? { origin: headers.origin } : {}),
  }
}

export function redactPlaybackHeaderValues(text: string, headers: ProviderPlaybackHeaders): string {
  let redacted = text
  for (const value of [headers.userAgent, headers.referer, headers.origin]) {
    if (value) redacted = redacted.split(value).join('[redacted-playback-header]')
  }
  return redacted
}
