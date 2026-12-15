/**
 * macOS Dock and app icon selection.
 *
 * A packaged `.app` already carries its icon (`Contents/Resources/icon.icns`,
 * named by `CFBundleIconFile`), and macOS draws the Dock tile from it.
 * `app.dock.setIcon()` replaces that tile with a bitmap for as long as the app
 * runs, so it is only used in unpackaged development runs, where the bundle is
 * Electron.app and the Dock would otherwise show Electron's icon.
 */
export function shouldSetMacDockIcon(platform: NodeJS.Platform, isPackaged: boolean): boolean {
  return platform === 'darwin' && !isPackaged;
}

/** The part of Electron's `app.dock` this module uses. */
export interface DockIconSetter {
  setIcon(image: string): void;
}

/** Sets the Dock icon when {@link shouldSetMacDockIcon} allows it. Returns whether it did. */
export function applyMacDockIcon(
  dock: DockIconSetter | undefined,
  platform: NodeJS.Platform,
  isPackaged: boolean,
  iconPath: string | undefined,
): boolean {
  if (!dock || !iconPath || !shouldSetMacDockIcon(platform, isPackaged)) return false;
  dock.setIcon(iconPath);
  return true;
}

/**
 * Asset file names to try for the app icon, in order. macOS uses a 1024x1024
 * asset with the shape at 824x824 (a 100px margin on every side), the size of
 * Apple's macOS app icon template; Windows and Linux keep `antseed-dock-icon.png`.
 */
export function appIconAssetCandidates(platform: NodeJS.Platform): readonly string[] {
  return platform === 'darwin'
    ? ['antseed-mac-icon.png', 'antseed-dock-icon.png', 'antseed-mark.png']
    : ['antseed-dock-icon.png', 'antseed-mark.png'];
}
