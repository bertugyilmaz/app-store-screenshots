import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import sharp from 'sharp';

// Standard iPhone and iPad in landscape: their own decks beside the portrait
// ones, a real landscape canvas, an upright capture in a turned frame, and
// exports at App Store Connect's landscape sizes.

type State = Record<string, any>;
const slide = (id: string, layout = 'no-device', extra: State = {}) => ({ id, layout, screenshot: '', label: { en: 'FEATURE' }, headline: { en: id }, ...extra });
const project = (device: string, slidesByDevice: State, extra: State = {}): State => ({
  schemaVersion: 3, appName: 'Landscape Army', themeId: 'clean-light', connectedCanvas: true, locales: ['en'], locale: 'en',
  device, orientation: device.endsWith('-landscape') ? 'landscape' : 'portrait', slidesByDevice, ...extra,
});

async function mock(browser: Browser, initial: State) {
  const store = { state: initial };
  await browser.route('**/api/project', async route => {
    if (route.request.method === 'POST') store.state = JSON.parse(route.request.postData!);
    await route.fulfill({ json: { ok: true, state: store.state }, headers: { etag: '"mock"' } });
  });
  return store;
}

async function eventually(check: () => unknown | Promise<unknown>, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try { await check(); return; } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
}

async function zipFrom(download: { absolutePath: string }) {
  return JSZip.loadAsync(await readFile(download.absolutePath));
}

/** A landscape game capture: red on the left half, blue on the right. */
function sidewaysCapture(width: number, height: number) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="50%" height="100%" fill="#ff0000"/><rect x="50%" width="50%" height="100%" fill="#0000ff"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

/** Where the red and blue halves of the capture landed in an exported PNG. */
async function captureBox(bytes: Buffer) {
  const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const sum = { red: [0, 0, 0], blue: [0, 0, 0] };
  for (let y = 0; y < info.height; y += 2) {
    for (let x = 0; x < info.width; x += 2) {
      const i = (y * info.width + x) * info.channels;
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      const red = r > 230 && g < 25 && b < 25;
      const blue = b > 230 && r < 25 && g < 25;
      if (!red && !blue) continue;
      const s = red ? sum.red : sum.blue;
      s[0] += x; s[1] += y; s[2] += 1;
      box.minX = Math.min(box.minX, x); box.maxX = Math.max(box.maxX, x);
      box.minY = Math.min(box.minY, y); box.maxY = Math.max(box.maxY, y);
    }
  }
  const centre = (s: number[]) => ({ x: s[0] / s[2], y: s[1] / s[2], n: s[2] });
  return { width: info.width, height: info.height, box, red: centre(sum.red), blue: centre(sum.blue) };
}

const SIZES: Record<string, [number, number][]> = {
  'iphone-landscape': [[2868, 1320], [2778, 1284], [2622, 1206], [2436, 1125]],
  'ipad-landscape': [[2752, 2064], [2732, 2048]],
};

for (const [device, sizes] of Object.entries(SIZES)) {
  test(`${device} exports upright, unstretched, uncropped captures at every landscape size and language`, { timeout: 300_000 }, async ({ app, browser, screen }) => {
    const [cw, ch] = sizes[0];
    const screenshot = sidewaysCapture(cw, ch);
    await mock(browser, project(device, {
      [device]: [
        slide('Play wide', 'hero', { screenshot, headline: { en: 'Play wide', de: 'Breit spielen' } }),
        slide('More', 'no-device', { headline: { en: 'More', de: 'Mehr' } }),
      ],
    }, { locales: ['en', 'de'] }));
    await app.open('/');
    const headline = screen.getByRole('textbox', 'Headline');
    await expect(headline).toHaveValue('Play wide');
    await expect(screen.getByRole('combobox', 'Orientation')).toContainText('Landscape');
    // The canvas is landscape and the copy on it runs horizontally.
    const canvas = await browser.evaluate(() => {
      const text = document.querySelectorAll('main [contenteditable="plaintext-only"]')[1].getBoundingClientRect();
      return { textW: text.width, textH: text.height };
    });
    await expect(canvas.textW > canvas.textH).toBe(true);

    const download = await browser.waitForDownload(() => screen.getByRole('button', 'Export bundle', { exact: true }).tap(), { timeout: 280_000 });
    const zip = await zipFrom(download);
    const names = Object.values(zip.files).filter(file => file.name.endsWith('.png')).map(file => file.name).sort();
    const expected = sizes.flatMap(([w, h]) => ['de', 'en'].flatMap(locale =>
      ['01-hero', '02-no-device'].map(name => `ios/${device}/${w}x${h}/${locale}/${name}.png`))).sort();
    await expect(names).toEqual(expected);

    for (const name of names) {
      const bytes = await zip.file(name)!.async('nodebuffer');
      const meta = await sharp(bytes).metadata();
      const [, w, h] = name.match(/(\d+)x(\d+)/)!.map(Number);
      await expect([meta.width, meta.height]).toEqual([w, h]);
      await expect(bytes[25]).toBe(2);
      await expect(meta.hasAlpha).toBe(false);
      if (!name.endsWith('01-hero.png')) continue;
      const found = await captureBox(bytes);
      // Both halves are drawn, side by side: the capture was not turned with the frame.
      await expect(found.red.n > 100 && found.blue.n > 100).toBe(true);
      await expect(found.red.x < found.blue.x).toBe(true);
      await expect(Math.abs(found.red.y - found.blue.y) < h * 0.02).toBe(true);
      // The screen keeps the capture's aspect (no stretch) and sits wholly inside the PNG (no crop).
      const boxW = found.box.maxX - found.box.minX + 2;
      const boxH = found.box.maxY - found.box.minY + 2;
      await expect(Math.abs(boxW / boxH / (cw / ch) - 1) < 0.04).toBe(true);
      await expect(found.box.minX > 0 && found.box.minY > 0 && found.box.maxX < w - 2 && found.box.maxY < h - 2).toBe(true);
    }
  });
}

test('portrait and landscape iPhone and iPad decks stay independent through orientation, device, undo, language and reload', { timeout: 180_000 }, async ({ app, browser, screen }) => {
  const placed = { device: { x: 120, y: 900, width: 900, height: 1900, rotation: 4 } };
  const store = await mock(browser, project('iphone', {
    iphone: [slide('Portrait copy', 'hero', { transforms: placed })],
    'iphone-landscape': [slide('Landscape copy', 'hero', { headline: { en: 'Landscape copy', de: 'Querformat' } })],
  }, { locales: ['en', 'de'] }));
  const pick = async (menu: string, option: string | RegExp) => {
    await screen.getByRole('combobox', menu).tap();
    await screen.getByRole('option', option, typeof option === 'string' ? { exact: true } : undefined).tap();
  };
  await app.open('/');
  const headline = screen.getByRole('textbox', 'Headline');
  const orientation = screen.getByRole('combobox', 'Orientation');
  await expect(headline).toHaveValue('Portrait copy');
  await expect(screen.getByRole('combobox', 'Device')).toContainText('iPhone');
  await expect(orientation).toContainText('Portrait');

  await pick('Orientation', 'Landscape');
  await expect(headline).toHaveValue('Landscape copy');
  await expect(screen.getByRole('combobox', 'Device')).toContainText('iPhone');
  await headline.fill('Landscape edited');
  await browser.locator('button[aria-label="Undo"]').tap();
  await expect(headline).toHaveValue('Landscape copy');
  await expect(orientation).toContainText('Landscape');
  await screen.getByRole('button', 'Redo').tap();
  await expect(headline).toHaveValue('Landscape edited');

  await pick('Locale', /^DE\b/);
  await expect(headline).toHaveValue('Querformat');
  await pick('Locale', /^EN\b/);
  await expect(headline).toHaveValue('Landscape edited');

  // Another device keeps the orientation being worked in.
  await pick('Device', 'iPad');
  await expect(orientation).toContainText('Landscape');
  await eventually(async () => await expect([store.state.device, store.state.orientation]).toEqual(['ipad-landscape', 'landscape']));
  await pick('Orientation', 'Portrait');
  await eventually(async () => await expect([store.state.device, store.state.orientation]).toEqual(['ipad', 'portrait']));
  await pick('Device', 'iPhone');
  await expect(headline).toHaveValue('Portrait copy');
  await eventually(async () => {
    await expect([store.state.device, store.state.orientation]).toEqual(['iphone', 'portrait']);
    await expect(store.state.schemaVersion).toBe(4);
    await expect(store.state.slidesByDevice.iphone[0].transforms).toEqual(placed);
    await expect(store.state.slidesByDevice['iphone-landscape'][0].headline).toEqual({ en: 'Landscape edited', de: 'Querformat' });
  });

  await expect(browser.locator('[title^="Project saved"]')).toBeVisible();
  await browser.reload();
  await expect(headline).toHaveValue('Portrait copy');
  await pick('Orientation', 'Landscape');
  await expect(headline).toHaveValue('Landscape edited');
});

test('all devices puts portrait, landscape and CarPlay decks in separate folders without name clashes', { timeout: 300_000 }, async ({ app, browser, screen }) => {
  await mock(browser, project('iphone-landscape', {
    iphone: [slide('Portrait')],
    'iphone-landscape': [slide('Landscape')],
    'ipad-landscape': [slide('iPad landscape')],
    carplay: [slide('CarPlay')],
  }));
  await app.open('/');
  await expect(screen.getByRole('textbox', 'Headline')).toHaveValue('Landscape');
  await screen.getByRole('button', 'More export options', { exact: true }).tap();
  const download = await browser.waitForDownload(() => screen.getByRole('menuitem', /^All devices/).tap(), { timeout: 280_000 });
  const files = Object.values((await zipFrom(download)).files).filter(file => file.name.endsWith('.png'));
  const names = files.map(file => file.name);
  await expect(new Set(names).size).toBe(names.length);
  await expect(names.filter(name => name.startsWith('ios/iphone/')).sort()).toEqual(
    ['1125x2436', '1206x2622', '1284x2778', '1320x2868'].map(size => `ios/iphone/${size}/en/01-no-device.png`));
  await expect(names.filter(name => name.startsWith('ios/iphone-landscape/')).sort()).toEqual(
    ['2436x1125', '2622x1206', '2778x1284', '2868x1320'].map(size => `ios/iphone-landscape/${size}/en/01-no-device.png`));
  await expect(names.filter(name => name.startsWith('ios/ipad-landscape/')).sort()).toEqual(
    ['2732x2048', '2752x2064'].map(size => `ios/ipad-landscape/${size}/en/01-no-device.png`));
  await expect(names.filter(name => name.startsWith('ios/carplay/'))).toHaveLength(4);
  for (const file of files) {
    const { width, height } = await sharp(await file.async('nodebuffer')).metadata();
    const [, w, h] = file.name.match(/\/(\d+)x(\d+)\//)!.map(Number);
    await expect([width, height]).toEqual([w, h]);
  }
});
