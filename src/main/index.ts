import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectProvider, disconnectProvider, getProviderStatus, loadStartupCatalog, loadVodInfo, updateProviderPlaybackHeaders } from './provider'
import { closePlayback, getPlaybackDiagnostics, loadChannelArchiveEpg, loadChannelEpg, loadPlaybackSubtitle, loadPlaybackTracks, loadSeriesEpisodes, openPlayback, registerPlaybackProtocol } from './playback'

const currentDirectory = dirname(fileURLToPath(import.meta.url))

app.setPath('userData', join(app.getPath('appData'), 'Signal Desktop'))

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 800,
    minHeight: 600,
    backgroundColor: '#101311',
    title: 'IPTV',
    webPreferences: {
      preload: join(currentDirectory, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  window.webContents.on('did-create-window', (childWindow, details) => {
    if (details.url !== 'about:blank') return
    childWindow.on('closed', () => {
      if (!window.webContents.isDestroyed()) window.webContents.send('player-popout:closed')
    })
  })
  window.webContents.setWindowOpenHandler(({ url }) => url === 'about:blank'
    ? {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1080,
          height: 680,
          minWidth: 480,
          minHeight: 320,
          backgroundColor: '#101311',
          title: 'IPTV Player',
          autoHideMenuBar: true,
          webPreferences: {
            preload: join(currentDirectory, '../preload/index.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      }
    : { action: 'deny' })

  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(join(currentDirectory, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  registerPlaybackProtocol()
  ipcMain.handle('provider:connect', (_event, credentials: unknown) => connectProvider(credentials))
  ipcMain.handle('provider:status', () => getProviderStatus())
  ipcMain.handle('provider:playback-headers:update', (_event, headers: unknown) => updateProviderPlaybackHeaders(headers))
  ipcMain.handle('provider:disconnect', () => disconnectProvider())
  ipcMain.handle('provider:startup-catalog', (event) => loadStartupCatalog((progress) => {
    if (!event.sender.isDestroyed()) event.sender.send('provider:load-progress', progress)
  }))
  ipcMain.handle('playback:open', (_event, request: unknown) => openPlayback(request))
  ipcMain.handle('playback:tracks', (_event, token: string) => loadPlaybackTracks(token))
  ipcMain.handle('playback:subtitle', (_event, token: string, trackIndex: number, startOffsetSeconds: number) =>
    loadPlaybackSubtitle(token, trackIndex, startOffsetSeconds))
  ipcMain.handle('playback:close', (_event, token: string) => closePlayback(token))
  ipcMain.handle('playback:diagnostics', (_event, token: string) => getPlaybackDiagnostics(token))
  ipcMain.handle('diagnostics:export-playback', async (event, contents: unknown): Promise<boolean> => {
    if (typeof contents !== 'string' || Buffer.byteLength(contents, 'utf8') > 10 * 1024 * 1024) {
      throw new Error('Playback diagnostics are invalid or exceed the 10 MB export limit.')
    }
    try {
      JSON.parse(contents)
    } catch {
      throw new Error('Playback diagnostics could not be exported because the log is invalid.')
    }
    const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
    const options = {
      title: 'Export playback diagnostics',
      defaultPath: `iptv-playback-diagnostics-${timestamp}.json`,
      filters: [{ name: 'JSON files', extensions: ['json'] }],
    }
    const result = parent
      ? await dialog.showSaveDialog(parent, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return false
    await writeFile(result.filePath, contents, { encoding: 'utf8' })
    return true
  })
  ipcMain.handle('provider:epg', (_event, streamId: string) => loadChannelEpg(streamId))
  ipcMain.handle('provider:archive-epg', (_event, streamId: string) => loadChannelArchiveEpg(streamId))
  ipcMain.handle('provider:episodes', (_event, seriesId: string) => loadSeriesEpisodes(seriesId))
  ipcMain.handle('provider:vod-info', (_event, streamId: string) => loadVodInfo(streamId))
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})