const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('astraDesktop', {
  windowAction: action => ipcRenderer.invoke('astra:window', action),
  windowChrome: surface => ipcRenderer.invoke('astra:window-chrome', surface),
  windowState: () => ipcRenderer.invoke('astra:window-state'),
  onWindowState: notify => { ipcRenderer.on('astra:window-changed', (_event, state) => notify(state)); },
  setPlaybackAwake: playing => ipcRenderer.invoke('astra:playback-awake', playing),
  saveText: (name, text) => ipcRenderer.invoke('astra:save-text', name, text),
  copyText: text => ipcRenderer.invoke('astra:copy-text', text),
  registerDocument: (file, previous) => {
    const selected = webUtils.getPathForFile(file);
    if (!selected) return Promise.reject(new Error('请选择本机文件。'));
    return ipcRenderer.invoke('astra:source-register', selected, previous);
  },
  registerDocuments: async files => {
    if (!Array.isArray(files) || files.length > 16) throw new Error('单批最多登记 16 个原文件。');
    if (!files.length) return [];
    // Only Electron can resolve the backing path. Keep invalid slots so the
    // renderer can associate each failure with the correct selection.
    const selected = Array.from(files, file => {
      try { return webUtils.getPathForFile(file) || null; }
      catch { return null; }
    });
    return ipcRenderer.invoke('astra:source-register-batch', selected);
  },
  registerArchive: file => {
    const selected = webUtils.getPathForFile(file);
    if (!selected) return Promise.reject(new Error('请选择本机 ZIP 书籍合集。'));
    return ipcRenderer.invoke('astra:archive-register', selected);
  },
  registerArchiveSource: id => ipcRenderer.invoke('astra:archive-register-launch', id),
  documentStatus: (id, options) => ipcRenderer.invoke('astra:source-status', id, options),
  documentStatuses: ids => ipcRenderer.invoke('astra:source-statuses', ids),
  documentBytes: (id, offset, length, revision) => ipcRenderer.invoke('astra:source-read', { id, offset, length, revision }),
  wordDocument: bytes => ipcRenderer.invoke('astra:word-document', bytes),
  takeLaunchFiles: () => ipcRenderer.invoke('astra:take-launch-files'),
  onLaunchFiles: notify => { ipcRenderer.on('astra:documents-pending', () => notify()); },
  backupDirectory: () => ipcRenderer.invoke('astra:backup-directory'),
  chooseBackupSource: () => ipcRenderer.invoke('astra:backup-source'),
  chooseBackupOutput: () => ipcRenderer.invoke('astra:backup-output'),
  saveBackup: (payload, output, source) => ipcRenderer.invoke('astra:backup-export', payload, output, source),
  chooseRecoverySource: kind => ipcRenderer.invoke('astra:recovery-source', kind),
  previewRecovery: token => ipcRenderer.invoke('astra:recovery-preview', token),
  chooseRecoveryTarget: (token, createNew) => ipcRenderer.invoke('astra:recovery-target', token, createNew),
  checkRecoveryTarget: token => ipcRenderer.invoke('astra:recovery-check', token),
  commitRecovery: token => ipcRenderer.invoke('astra:recovery-commit', token),
  openRecovered: token => ipcRenderer.invoke('astra:recovery-open', token),
  cancelBackup: () => ipcRenderer.invoke('astra:backup-cancel'),
  recoverOnStartup: () => ipcRenderer.invoke('astra:recovery-startup'),
  recoveryReady: () => ipcRenderer.invoke('astra:recovery-ready'),
  recoveryFailed: () => ipcRenderer.invoke('astra:recovery-failed'),
  localStatus: () => ipcRenderer.invoke('nova:local-status'),
  chooseModels: () => ipcRenderer.invoke('nova:local-select-bundle'),
  recognize: input => ipcRenderer.invoke('nova:ocr-image', input),
  translate: input => ipcRenderer.invoke('nova:translate-local', input),
  cancelTranslation: id => ipcRenderer.invoke('nova:translate-cancel', id),
  voiceStatus: () => ipcRenderer.invoke('nova:azure-status'),
  voiceConfigure: input => ipcRenderer.invoke('nova:azure-configure', input),
  voiceSynthesize: input => ipcRenderer.invoke('nova:azure-synthesize', input),
  voiceCancel: id => ipcRenderer.invoke('nova:azure-cancel', id),
  localVoiceStatus: () => ipcRenderer.invoke('astra:local-voice-status'),
  localVoiceWarmup: voice => ipcRenderer.invoke('astra:local-voice-warmup', voice),
  localVoiceSynthesize: input => ipcRenderer.invoke('astra:local-voice-synthesize', input),
  localVoiceCachedStream: input => ipcRenderer.invoke('astra:local-voice-cached-stream', input),
  localVoiceStreamOpen: input => ipcRenderer.invoke('astra:local-voice-stream-open', input),
  localVoiceStreamWait: id => ipcRenderer.invoke('astra:local-voice-stream-wait', id),
  localVoiceStreamRead: id => ipcRenderer.invoke('astra:local-voice-stream-read', id),
  localVoiceCancel: id => ipcRenderer.invoke('astra:local-voice-cancel', id),
  sapiAvailable: () => ipcRenderer.invoke('astra:sapi-list'),
  sapiSpeak: input => ipcRenderer.invoke('astra:sapi-speak', input),
  sapiStatus: () => ipcRenderer.invoke('astra:sapi-status'),
  sapiPause: id => ipcRenderer.invoke('astra:sapi-pause', id),
  sapiResume: id => ipcRenderer.invoke('astra:sapi-resume', id),
  sapiStop: id => ipcRenderer.invoke('astra:sapi-stop', id),
  sapiPreviewSpeak: input => ipcRenderer.invoke('astra:sapi-preview-speak', input),
  sapiPreviewStatus: () => ipcRenderer.invoke('astra:sapi-preview-status'),
  sapiPreviewPause: id => ipcRenderer.invoke('astra:sapi-preview-pause', id),
  sapiPreviewResume: id => ipcRenderer.invoke('astra:sapi-preview-resume', id),
  sapiPreviewStop: id => ipcRenderer.invoke('astra:sapi-preview-stop', id),
});
