import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { normalizePlaybackHeaders, redactPlaybackHeaderValues } from '../src/shared/playbackHeaders.ts'

test('normalizes configured playback headers', () => {
  assert.deepEqual(normalizePlaybackHeaders({
    userAgent: '  Provider Player/1.0  ',
    referer: 'https://provider.example/watch?id=123#player',
    origin: 'https://provider.example/',
  }), {
    userAgent: 'Provider Player/1.0',
    referer: 'https://provider.example/watch?id=123',
    origin: 'https://provider.example',
  })
})

test('omits empty optional playback headers', () => {
  assert.deepEqual(normalizePlaybackHeaders({
    userAgent: ' ',
    referer: '',
    origin: undefined,
  }), {})
})

test('redacts configured playback header values from diagnostics', () => {
  assert.equal(
    redactPlaybackHeaderValues(
      'User-Agent: Private Player; Referer: https://provider.example/?token=secret',
      {
        userAgent: 'Private Player',
        referer: 'https://provider.example/?token=secret',
      },
    ),
    'User-Agent: [redacted-playback-header]; Referer: [redacted-playback-header]',
  )
})

test('rejects control characters that could inject HTTP headers', () => {
  assert.throws(
    () => normalizePlaybackHeaders({ userAgent: 'Player\r\nAuthorization: secret' }),
    /User-Agent is invalid/,
  )
})

test('requires HTTP URLs without embedded credentials for Referer and Origin', () => {
  assert.throws(
    () => normalizePlaybackHeaders({ referer: 'javascript:alert(1)' }),
    /Referer must be a valid HTTP or HTTPS URL/,
  )
  assert.throws(
    () => normalizePlaybackHeaders({ origin: 'https://user:pass@provider.example' }),
    /Origin must be a valid HTTP or HTTPS URL without embedded credentials/,
  )
  assert.throws(
    () => normalizePlaybackHeaders({ origin: 'https://provider.example/path' }),
    /Origin must contain only the scheme, host, and optional port/,
  )
})
