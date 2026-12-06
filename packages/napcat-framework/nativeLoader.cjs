const path = require('path');
const { pathToFileURL } = require('url');

async function initializeNapCat (session, loginService, registerCallback) {
  console.log('[NapCat] [Info] 开始初始化NapCat');

  try {
    const currentPath = path.dirname(__filename);
    const { NCoreInitFramework } = await import(pathToFileURL(path.join(currentPath, './napcat.mjs')).href);
    await NCoreInitFramework(session, loginService, (callback) => { registerCallback(callback); });
  } catch (error) {
    console.log('[NapCat] [Error] 初始化NapCat', error);
    throw error;
  }
}

module.exports = {
  initializeNapCat,
};
