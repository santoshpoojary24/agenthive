// electron-builder never copies a "node_modules" folder given as an extra resource, so the packages the server needs are copied
// into the finished app here. It stops the build when they are missing, so an app without them can not be released by accident.
const fs = require('node:fs');
const path = require('node:path');

exports.default = async function afterPack(context) {
  const from = path.join(__dirname, '..', 'resources', 'server', 'node_modules');
  if (!fs.existsSync(from)) throw new Error('resources/server/node_modules is missing. Run "npm run stage" first.');
  const resources = context.electronPlatformName === 'darwin' ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources') : path.join(context.appOutDir, 'resources');
  const to = path.join(resources, 'server', 'node_modules');
  fs.cpSync(from, to, { recursive: true });
  if (!fs.existsSync(path.join(to, 'express', 'package.json'))) throw new Error('The server packages were not copied into the app.');
  console.log(`  • copied the server's packages into ${path.relative(context.appOutDir, to)}`);
};
