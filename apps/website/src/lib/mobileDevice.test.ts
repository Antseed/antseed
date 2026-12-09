import assert from 'node:assert/strict';
import {test} from 'node:test';
import {classifyDevice, type DeviceSignals} from './mobileDevice.ts';

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// a Mac's UA, and an iPad's in desktop mode: the same string
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
const LINUX_DESKTOP_SITE = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Safari/537.36';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

const kind = (userAgent: string, signals: Partial<DeviceSignals> = {}) =>
  classifyDevice({uaMobile: false, userAgent, touchOnly: false, touchPoints: 0, platform: '', ...signals});

test('phones are phones by their UA or the UA-CH mobile bit', () => {
  assert.equal(kind(ANDROID, {touchPoints: 5}), 'mobile');
  assert.equal(kind(IPHONE, {touchPoints: 5}), 'mobile');
  assert.equal(kind(WINDOWS, {uaMobile: true}), 'mobile');
});

test('an iPad in desktop mode is a tablet, with its touchscreen or a trackpad as its primary pointer', () => {
  assert.equal(kind(MAC, {touchOnly: true, touchPoints: 5}), 'mobile');
  assert.equal(kind(MAC, {touchOnly: false, touchPoints: 5}), 'mobile');
});

test('a Mac is a computer', () => {
  assert.equal(kind(MAC, {platform: 'macOS MacIntel'}), 'computer');
});

// the window's width plays no part: a phone in desktop-site mode often lays out 980px wide, above the 760px phone layout, and still
// gets the phone's ways in (html[data-mobile-device], Root.tsx)
test('touch-only hardware is the only sign of a phone in desktop-site mode, and of a touch-only Linux computer', () => {
  assert.equal(kind(LINUX_DESKTOP_SITE, {touchOnly: true, touchPoints: 5}), 'touch-only');
});

test('a phone in desktop-site mode that reports a Windows UA is still a phone, by the system it runs on', () => {
  assert.equal(kind(WINDOWS, {touchOnly: true, touchPoints: 5, platform: 'Android Linux armv81'}), 'mobile');
  assert.equal(kind(WINDOWS, {touchOnly: true, touchPoints: 5, platform: ' Linux aarch64'}), 'mobile');
});

test('an Android tablet in desktop-site mode is a tablet with a keyboard cover or trackpad as its primary pointer too, where UA-CH names Android', () => {
  assert.equal(kind(LINUX_DESKTOP_SITE, {touchPoints: 5, platform: 'Android Linux armv81'}), 'mobile');
});

test('a Linux computer with a mouse that sends a Windows UA (a UA switcher) is a computer', () => {
  assert.equal(kind(WINDOWS, {platform: 'Linux Linux x86_64'}), 'computer');
});

test('a touch-only Windows computer can run the app', () => {
  assert.equal(kind(WINDOWS, {touchOnly: true, touchPoints: 10, platform: 'Windows Win32'}), 'computer');
});

test('computers with a mouse or trackpad are computers, a touchscreen laptop too', () => {
  assert.equal(kind(WINDOWS, {platform: 'Windows Win32'}), 'computer');
  assert.equal(kind(WINDOWS, {touchPoints: 10, platform: 'Windows Win32'}), 'computer');
  assert.equal(kind(LINUX_DESKTOP_SITE, {touchPoints: 10}), 'computer');
});
