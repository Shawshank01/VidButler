type ElectronAPI = import('./types/electron.js').ElectronAPI;
type Invoke = import('./types/ipc.ts').Invoke;
type Subscribe = import('./types/ipc.ts').Subscribe;

const { contextBridge, ipcRenderer }: typeof import('electron') = require('electron');

// Electron's IPC methods are untyped at the transport boundary.

const invoke: Invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

const subscribe: Subscribe = (channel, callback) => {

    const listener = (_event: import('electron').IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => { ipcRenderer.removeListener(channel, listener); };
};

const electronAPI: ElectronAPI = {
    platform: process.platform,
    chooseFolder: () => invoke('choose-folder'),
    runCommand: (cmd) => invoke('run-command', cmd),
    onProgress: (callback) => subscribe('download-progress', callback),
    onDownloadFolderUpdated: (callback) => subscribe('download-folder-updated', callback),
    checkAppUpdate: () => invoke('check-app-update'),
    downloadAppUpdate: () => invoke('download-app-update'),
    installAppUpdate: () => invoke('install-app-update'),
    copyMacUpdateCommand: () => invoke('copy-mac-update-command'),
    onUpdateAvailable: (callback) => subscribe('app-update-available', callback),
    onUpdateProgress: (callback) => subscribe('app-update-progress', callback),
    getCurrentVersion: () => invoke('get-current-version'),
    getAppInfo: () => invoke('get-app-info'),
    deleteLocalData: () => invoke('delete-local-data'),
    checkDependencies: () => invoke('check-dependencies'),

    reEncodeToMp4: (downloadFolder, videoId) =>
        invoke('re-encode-to-mp4', downloadFolder, videoId),
    openExternal: (url) => invoke('open-external', url),
    openFilesAndFoldersSettings: () =>
        invoke(
            'open-external',
            'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_FilesAndFolders'
        ),
    // Hardsub feature APIs
    listSubtitles: (url, browser, proxy) => invoke('list-subtitles', url, browser, proxy),
    downloadSubtitle: (args) => invoke('download-subtitle', args),
    downloadWithHardsub: (options) => invoke('download-with-hardsub', options),
    // Generic command API
    cancelCommand: () => invoke('cancel-command'),
    deleteTemporaryFiles: (paths) => invoke('delete-temporary-files', paths),
    getFormatInfo: (args) => invoke('get-format-info', args),
    // Persistent user settings
    getSettings: () => invoke('get-settings'),
    setSettings: (updates) => invoke('set-settings', updates),
    // AI mode. API keys can be set or removed but are never readable from the renderer.
    ai: {
        getSettings: () => invoke('ai-get-settings'),
        setSettings: (update) => invoke('ai-set-settings', update),
        setApiKey: (type, apiKey) => invoke('ai-set-api-key', type, apiKey),
        removeApiKey: (type) => invoke('ai-remove-api-key', type),
        testConnection: (overrides) => invoke('ai-test-connection', overrides),
        send: (message, context) => invoke('ai-send', message, context),
        cancel: () => invoke('ai-cancel'),
        reset: () => invoke('ai-reset'),
        confirm: (requestId, approved) => invoke('ai-confirm-response', requestId, approved),
        onEvent: (callback) => subscribe('ai-event', callback)
    }
};

contextBridge.exposeInMainWorld('electronAPI', electronAPI);
