import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopBridge, PlaybackDiagnosticEntry, PlaybackRequest, PlaybackSession, PlaybackTrackDiscovery, ProviderCatalog, ProviderCredentials, ProviderEpgProgram, ProviderLoadProgress, ProviderMediaInfo, ProviderPlaybackHeaders, ProviderSeriesInfo, ProviderStatus } from '../shared/provider'

const desktop: DesktopBridge = {
	connectProvider: (credentials: ProviderCredentials): Promise<ProviderStatus> =>
		ipcRenderer.invoke('provider:connect', credentials),
	getProviderStatus: (): Promise<ProviderStatus> => ipcRenderer.invoke('provider:status'),
	updateProviderPlaybackHeaders: (headers: ProviderPlaybackHeaders): Promise<ProviderStatus> =>
		ipcRenderer.invoke('provider:playback-headers:update', headers),
	disconnectProvider: (): Promise<ProviderStatus> => ipcRenderer.invoke('provider:disconnect'),
	loadStartupCatalog: (onProgress: (progress: ProviderLoadProgress) => void): Promise<ProviderCatalog> => {
		const handleProgress = (_event: Electron.IpcRendererEvent, progress: ProviderLoadProgress): void => onProgress(progress)
		ipcRenderer.on('provider:load-progress', handleProgress)
		return ipcRenderer.invoke('provider:startup-catalog').finally(() => {
			ipcRenderer.removeListener('provider:load-progress', handleProgress)
		})
	},
	openPlayback: (request: PlaybackRequest): Promise<PlaybackSession> => ipcRenderer.invoke('playback:open', request),
	loadPlaybackTracks: (token: string): Promise<PlaybackTrackDiscovery> =>
		ipcRenderer.invoke('playback:tracks', token),
	loadPlaybackSubtitle: (token: string, trackIndex: number, startOffsetSeconds: number): Promise<string> =>
		ipcRenderer.invoke('playback:subtitle', token, trackIndex, startOffsetSeconds),
	closePlayback: (token: string): Promise<void> => ipcRenderer.invoke('playback:close', token),
	getPlaybackDiagnostics: (token: string): Promise<PlaybackDiagnosticEntry[]> =>
		ipcRenderer.invoke('playback:diagnostics', token),
	exportPlaybackDiagnostics: (contents: string): Promise<boolean> => ipcRenderer.invoke('diagnostics:export-playback', contents),
	onPlayerPopoutClosed: (callback: () => void): (() => void) => {
		const handleClosed = (): void => callback()
		ipcRenderer.on('player-popout:closed', handleClosed)
		return () => ipcRenderer.removeListener('player-popout:closed', handleClosed)
	},
	loadChannelEpg: (streamId: string): Promise<ProviderEpgProgram[]> => ipcRenderer.invoke('provider:epg', streamId),
	loadChannelArchiveEpg: (streamId: string): Promise<ProviderEpgProgram[]> => ipcRenderer.invoke('provider:archive-epg', streamId),
	loadSeriesEpisodes: (seriesId: string): Promise<ProviderSeriesInfo> => ipcRenderer.invoke('provider:episodes', seriesId),
	loadVodInfo: (streamId: string): Promise<ProviderMediaInfo> => ipcRenderer.invoke('provider:vod-info', streamId),
}

contextBridge.exposeInMainWorld('desktop', desktop)