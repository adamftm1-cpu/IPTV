export const MAX_FFMPEG_TIMESTAMP_DIAGNOSTICS = 96

const TIMESTAMP_DIAGNOSTIC_PATTERN = /\b(?:demuxer(?:\+ffmpeg)?\s*->|encoder\s*(?:<-|->)|muxer\s*<-)/i
const MUXER_ERROR_PATTERN = /\b(?:Error submitting a packet to the muxer|Error muxing a packet|Error writing trailer|Error closing file)\b/i
const INPUT_READ_ERROR_PATTERN = /\b(?:error during demuxing|error retrieving a packet|input\/output error|i\/o error|error reading|failed to read|http error|server returned)\b/i

export function getFfmpegVersion(line: string): string | null {
  return line.match(/^\s*ffmpeg version\s+(\S+)/i)?.[1] ?? null
}

export function getFfmpegTimestampDiagnostic(line: string): string | null {
  if (!TIMESTAMP_DIAGNOSTIC_PATTERN.test(line)) return null
  return line.trim().slice(0, 600)
}

export function appendFfmpegTimestampDiagnostic(lines: string[], line: string): void {
  const diagnostic = getFfmpegTimestampDiagnostic(line)
  if (!diagnostic) return

  lines.push(diagnostic)
  if (lines.length > MAX_FFMPEG_TIMESTAMP_DIAGNOSTICS) {
    lines.splice(0, lines.length - MAX_FFMPEG_TIMESTAMP_DIAGNOSTICS)
  }
}

export function getFfmpegMuxerError(line: string): string | null {
  if (!MUXER_ERROR_PATTERN.test(line)) return null
  return line.trim().slice(0, 500)
}

export function getFfmpegInputReadStatus(stderr: string, inputTruncated: boolean): 'read-error-reported' | 'no-read-error-reported' {
  return inputTruncated || INPUT_READ_ERROR_PATTERN.test(stderr)
    ? 'read-error-reported'
    : 'no-read-error-reported'
}
