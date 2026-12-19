import type {Os} from '../../../parts/DownloadButton/useDesktopDownload';

/** Every Antseed Desktop build the versions dialog lists, and the releases page with the older ones. */
export type Build = {os: Os; id: string; detail: string};
export const BUILDS: Build[] = [
  {os: 'mac', id: 'mac-arm64', detail: 'Apple Silicon'},
  {os: 'mac', id: 'mac-x64', detail: 'Intel'},
  {os: 'win', id: 'win-x64', detail: 'x64 installer'},
  {os: 'linux', id: 'linux-x64', detail: 'AppImage · x86_64'},
  {os: 'linux', id: 'linux-arm64', detail: 'AppImage · ARM64'},
];
export const OLDER_BUILDS = 'https://github.com/AntSeed/antseed/releases';
