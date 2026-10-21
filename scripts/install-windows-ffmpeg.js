import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ffmpegPackage = resolve(projectRoot, 'node_modules', 'ffmpeg-static')
const installScript = resolve(ffmpegPackage, 'install.js')
const ffmpegExecutable = resolve(ffmpegPackage, 'ffmpeg.exe')

if (!existsSync(installScript)) {
  console.error('ffmpeg-static is missing. Run npm ci before packaging.')
  process.exit(1)
}

const result = spawnSync(process.execPath, [installScript], {
  cwd: ffmpegPackage,
  env: { ...process.env, npm_config_platform: 'win32', npm_config_arch: 'x64' },
  stdio: 'inherit',
})

if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)

if (!existsSync(ffmpegExecutable) || readFileSync(ffmpegExecutable).subarray(0, 2).toString('ascii') !== 'MZ') {
  console.error('A valid Windows x64 FFmpeg executable was not installed.')
  process.exit(1)
}