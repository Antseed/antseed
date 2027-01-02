// Run by src/main/payments/checkout-window.test.ts inside Electron: opens a checkout popup from the
// app's window, as the payment SDKs do, and prints whether page and popup can still reach each other.
import { app } from 'electron';
import { createServer } from 'node:http';
import { createWindow, getMainWindow } from '../dist/main/ui/window.js';

if (process.platform === 'darwin') app.setActivationPolicy('prohibited'); // no window, no focus
app.setPath('userData', process.env.ANTSEED_TEST_USER_DATA);

async function probe() {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end('<title>checkout</title>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // localhost is the app's own origin in development; the payment page is on another one.
  const { port } = server.address();
  createWindow({ appName: 'test', appIconPath: undefined, isDev: false, rendererUrl: `http://localhost:${port}/` });
  const { webContents } = getMainWindow();
  await new Promise((resolve) => webContents.once('did-finish-load', resolve));
  const popup = new Promise((resolve) => webContents.once('did-create-window', resolve));
  const opened = await webContents.executeJavaScript(`
    window.received = new Promise((resolve) => addEventListener('message', (event) => resolve(event.data)));
    window.popup = window.open('about:blank', 'pay', 'width=420,height=600');
    window.popup?.document.body.append("Loading");
    Boolean(window.popup);`, true);
  const child = await popup;
  await child.loadURL(`http://127.0.0.1:${port}/`);
  const opener = await child.webContents.executeJavaScript('window.opener?.postMessage("paid", "*"); Boolean(window.opener)');
  const received = opener ? await webContents.executeJavaScript('window.received') : null;
  const bridge = (contents) => contents.executeJavaScript('typeof window.antseedDesktop');
  console.log(`RESULT ${JSON.stringify({
    opened,
    opener,
    received,
    appBridge: await bridge(webContents),
    popupBridge: await bridge(child.webContents),
    popupSandboxed: child.webContents.getLastWebPreferences().sandbox,
  })}`);
}

app.whenReady().then(probe).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
