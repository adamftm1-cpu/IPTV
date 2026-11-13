import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  appendFfmpegTimestampDiagnostic,
  getFfmpegInputReadStatus,
  getFfmpegMuxerError,
  getFfmpegTimestampDiagnostic,
  getFfmpegVersion,
  MAX_FFMPEG_TIMESTAMP_DIAGNOSTICS,
} from '../src/shared/transcodeDiagnostics.ts'

test('captures bounded timestamp diagnostics across demux, encode, and mux stages', () => {
  assert.equal(
    getFfmpegTimestampDiagnostic('[ffmpeg] muxer <- type:video pkt_pts:12 pkt_dts:10 time_base:1/90000'),
    '[ffmpeg] muxer <- type:video pkt_pts:12 pkt_dts:10 time_base:1/90000',
  )
  assert.equal(getFfmpegTimestampDiagnostic('ordinary FFmpeg log line'), null)

  const diagnostics: string[] = []
  for (let index = 0; index <= MAX_FFMPEG_TIMESTAMP_DIAGNOSTICS; index += 1) {
    appendFfmpegTimestampDiagnostic(diagnostics, `demuxer -> pkt_pts:${index}`)
  }
  assert.equal(diagnostics.length, MAX_FFMPEG_TIMESTAMP_DIAGNOSTICS)
  assert.equal(diagnostics[0], 'demuxer -> pkt_pts:1')
  assert.equal(diagnostics.at(-1), `demuxer -> pkt_pts:${MAX_FFMPEG_TIMESTAMP_DIAGNOSTICS}`)
})

test('summarizes FFmpeg version, muxer error, and input read status', () => {
  assert.equal(getFfmpegVersion('ffmpeg version n7.1.2-static Copyright'), 'n7.1.2-static')
  assert.equal(
    getFfmpegMuxerError('[vost#0:0] Error submitting a packet to the muxer: Invalid argument'),
    '[vost#0:0] Error submitting a packet to the muxer: Invalid argument',
  )
  assert.equal(getFfmpegMuxerError('frame=123 progress=end'), null)
  assert.equal(getFfmpegInputReadStatus('No input errors', false), 'no-read-error-reported')
  assert.equal(getFfmpegInputReadStatus('Error reading packet', false), 'read-error-reported')
  assert.equal(getFfmpegInputReadStatus('', true), 'read-error-reported')
})
