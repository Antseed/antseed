import assert from 'node:assert/strict';
import {test} from 'node:test';
import {classifyDevice, classifyMobileDevice} from './mobileDevice.ts';

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
const LINUX_DESKTOP_SITE = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Safari/537.36';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

test('a touch-only Windows computer can run the app', () => {
  assert.equal(classifyMobileDevice({uaMobile: false, userAgent: WINDOWS, touchOnly: true}), false);
});

// the window's width plays no part: a phone in desktop-site mode often lays out 980px wide, above the 760px phone layout, and still
// gets the phone's ways in (html[data-mobile-device], Root.tsx)
test('an Android phone in desktop-site mode is still a phone, however wide it lays out', () => {
  assert.equal(classifyMobileDevice({uaMobile: false, userAgent: LINUX_DESKTOP_SITE, touchOnly: true}), true);
});

test('an iPad in desktop mode is a tablet', () => {
  assert.equal(classifyMobileDevice({uaMobile: false, userAgent: MAC, touchOnly: true}), true);
});

test('phones are phones by their UA or the UA-CH mobile bit', () => {
  assert.equal(classifyMobileDevice({uaMobile: false, userAgent: ANDROID, touchOnly: false}), true);
  assert.equal(classifyMobileDevice({uaMobile: false, userAgent: IPHONE, touchOnly: false}), true);
  assert.equal(classifyMobileDevice({uaMobile: true, userAgent: WINDOWS, touchOnly: false}), true);
});

test('computers with a mouse or trackpad are computers', () => {
  assert.equal(classifyMobileDevice({uaMobile: false, userAgent: WINDOWS, touchOnly: false}), false);
  assert.equal(classifyMobileDevice({uaMobile: false, userAgent: MAC, touchOnly: false}), false);
  assert.equal(classifyMobileDevice({uaMobile: false, userAgent: LINUX_DESKTOP_SITE, touchOnly: false}), false);
});

test('touch-only hardware alone is told apart from an explicit signal, so a touch-only Linux computer keeps its setup', () => {
  assert.equal(classifyDevice({uaMobile: false, userAgent: LINUX_DESKTOP_SITE, touchOnly: true}), 'touch-only');
  assert.equal(classifyDevice({uaMobile: false, userAgent: MAC, touchOnly: true}), 'mobile');
  assert.equal(classifyDevice({uaMobile: false, userAgent: ANDROID, touchOnly: false}), 'mobile');
  assert.equal(classifyDevice({uaMobile: false, userAgent: WINDOWS, touchOnly: true}), 'computer');
  assert.equal(classifyDevice({uaMobile: false, userAgent: LINUX_DESKTOP_SITE, touchOnly: false}), 'computer');
});
