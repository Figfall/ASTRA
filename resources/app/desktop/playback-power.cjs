function registerPlaybackPower(ipc, powerSaveBlocker) {
  let contents;
  let blocker;

  function release() {
    if (blocker === undefined) return;
    powerSaveBlocker.stop(blocker);
    blocker = undefined;
  }

  ipc.handle('astra:playback-awake', ({ sender }, active) => {
    if (sender !== contents) return;
    if (typeof active !== 'boolean') throw new TypeError('朗读状态无效。');
    if (!active) release();
    else if (blocker === undefined) blocker = powerSaveBlocker.start('prevent-app-suspension');
  });

  return {
    attach(reader) {
      release();
      contents = reader;
      const releaseReader = () => { if (contents === reader) release(); };
      reader.on('render-process-gone', releaseReader);
      reader.on('did-navigate', releaseReader);
      reader.once('destroyed', () => {
        if (contents !== reader) return;
        contents = undefined;
        release();
      });
    },
    dispose() {
      contents = undefined;
      release();
    },
  };
}

module.exports = { registerPlaybackPower };
