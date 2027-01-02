### Changed

- Desktop: runs on Electron 45, so its gateway and buyer now run on Node 24 instead of Node 20.
  - macOS 13 (Ventura) or later is needed from this version on. Older Macs keep the app they have and are not offered the update.
  - On Linux it needs glibc 2.34 (Ubuntu 22.04, Debian 12 or newer). The `.deb` refuses to install on an older system and leaves the installed app in place. The AppImage has no such check: stay on your current version there.
