// Local adaptation for remote deployment: same Tencent QR flow and the
// bridge's own saveSetup(), but renders the QR to a private image file so the
// owner can scan it from chat. Credentials never pass through chat.
import { createRequire } from 'node:module';
import { writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { startQrConnect } from '@tencent-connect/qqbot-connector';
import { createStore } from './src/state.mjs';
import { saveSetup } from './src/cli.mjs';

const require = createRequire(import.meta.url);
const QRCode = require('qrcode-terminal/vendor/QRCode');
const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel');

const qrPath = new URL('./qq-auth-qr.pgm', import.meta.url).pathname;

function renderQr(url) {
  const qr = new QRCode(-1, QRErrorCorrectLevel.M);
  qr.addData(url);
  qr.make();
  const n = qr.getModuleCount();
  const scale = 12, border = 4;
  const size = (n + border * 2) * scale;
  const pixels = Buffer.alloc(size * size, 255);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!qr.modules[r][c]) continue;
    for (let y = 0; y < scale; y++) for (let x = 0; x < scale; x++) {
      pixels[((r + border) * scale + y) * size + (c + border) * scale + x] = 0;
    }
  }
  writeFileSync(qrPath, Buffer.concat([Buffer.from(`P5\n${size} ${size}\n255\n`), pixels]), { mode: 0o600 });
}

const store = createStore();
if (store.get('credentials')) { console.log('ALREADY_CONFIGURED'); process.exit(0); }
const unlock = store.lock();
const cleanup = () => { if (existsSync(qrPath)) unlinkSync(qrPath); unlock(); };

const cancel = startQrConnect({
  onQrDisplayed(url) { renderQr(url); console.log('QR_READY'); },
  onQrExpired() { console.log('QR_EXPIRED_REFRESHING'); },
  async onSuccess(list) {
    try {
      if (list.length !== 1) throw new Error('仅支持一次接入一个机器人。');
      await saveSetup(store, list[0]);
      console.log('SETUP_OK');
      cleanup(); process.exit(0);
    } catch (e) { console.log('SETUP_FAILED: ' + e.message); cleanup(); process.exit(1); }
  },
  onFailure(e) { console.log('SETUP_FAILED: ' + (e?.message || '扫码未完成')); cleanup(); process.exit(1); },
}, { source: '', displayQrCodeToConsole: false });

setTimeout(() => { cancel(); }, 180_000).unref?.();
process.on('SIGTERM', () => cancel());
process.on('SIGINT', () => cancel());
