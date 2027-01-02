### Changed

- Desktop: runs on Electron 45, so its gateway and buyer now run on Node 24 instead of Node 20.
  - macOS 13 (Ventura) or later is needed from this version on. Older Macs keep the app they have and are not offered the update.
  - Linux needs glibc 2.34 or later (Ubuntu 22.04, Debian 12 or newer). On Ubuntu 20.04 and Debian 11, do not install this update: the AppImage replaces your working app and then cannot open its databases. The `.deb` refuses to install there and keeps the app you have, but the app may offer the update again.
