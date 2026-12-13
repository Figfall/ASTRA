// Electron's dev binary lives under node_modules. Use the same sibling
// resources/ layout that the portable build has beside its executable.
const path = require('node:path');
const { app } = require('electron');
if (!app.isPackaged) Object.defineProperty(process, 'resourcesPath', {
  value: path.resolve(__dirname, '..', 'resources')
});
require('../resources/app/desktop/main.cjs');
