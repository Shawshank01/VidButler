import type { AppUpdater, ProgressInfo, UpdateInfo } from "electron-updater";

const RELEASES_PAGE_URL =
  "https://github.com/Shawshank01/Vidbutler/releases/latest";
const MAC_UPDATE_MANIFEST_URL = `${RELEASES_PAGE_URL}/download/latest-mac.yml`;

export const MAC_UPDATE_COMMAND =
  "brew update --force && brew upgrade --cask Shawshank01/tap/vidbutler";

interface UpdateCheckResult {
  supported: boolean;
  installSupported: boolean;
  hasUpdate: boolean;
  currentVersion: string;
  releaseUrl: string;
  message: string;
  error?: boolean;
  version?: string;
  downloaded?: boolean;
  releaseNotes?: string;
  updateMethod?: "homebrew" | "automatic";
  updateCommand?: string;
}

type UpdateDownloadResult =
  | { success: true; version: string }
  | { success: false; error: string };

type ProgressPayload = Pick<ProgressInfo, "percent" | "bytesPerSecond" | "transferred" | "total">;
type ProgressListener = (progress: ProgressPayload) => void;
type AvailableUpdate = Pick<UpdateInfo, "version" | "releaseNotes">;
interface UpdateServiceOptions {
  app: { isPackaged: boolean; getVersion(): string };
  updater: Pick<AppUpdater, "on" | "autoDownload" | "autoInstallOnAppQuit" | "checkForUpdates" | "downloadUpdate" | "quitAndInstall">;
  platform?: NodeJS.Platform;
  isStoreBuild?: boolean;
  env?: NodeJS.ProcessEnv;
  log?: Partial<Pick<Console, "error">>;
  fetchImpl?: typeof fetch;
}

/**
 * Compare two SemVer-like version strings.
 * Returns true when `latest` is newer than `current`.
 */
export function isNewerVersion(current: string, latest: string) {
  if (!current || !latest) return false;

  const cleanCurrent = String(current).replace(/^v/, "").trim();
  const cleanLatest = String(latest).replace(/^v/, "").trim();
  if (cleanCurrent === cleanLatest) return false;

  const parse = (version: string) => {
    const [core, prerelease] = version.split("-");
    const parts = core.split(".").map((part) => Number.parseInt(part, 10) || 0);
    return { parts, prerelease };
  };

  const currentVersion = parse(cleanCurrent);
  const latestVersion = parse(cleanLatest);
  const length = Math.max(
    currentVersion.parts.length,
    latestVersion.parts.length,
  );

  for (let i = 0; i < length; i += 1) {
    const currentPart = currentVersion.parts[i] || 0;
    const latestPart = latestVersion.parts[i] || 0;
    if (latestPart > currentPart) return true;
    if (latestPart < currentPart) return false;
  }

  if (currentVersion.prerelease && !latestVersion.prerelease) return true;
  if (!currentVersion.prerelease && latestVersion.prerelease) return false;
  return false;
}

function releaseNotesText(releaseNotes: AvailableUpdate["releaseNotes"] | string[] | undefined, version: string) {
  if (typeof releaseNotes === "string" && releaseNotes.trim()) {
    return releaseNotes.trim();
  }
  if (Array.isArray(releaseNotes)) {
    const text = releaseNotes
      .map((entry) => (typeof entry === "string" ? entry : entry?.note))
      .filter(Boolean)
      .join("\n\n")
      .trim();
    if (text) return text;
  }
  return version ? `Release v${version} is available.` : "";
}

function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : String(error || "Unknown update error");
}

/**
 * Main-process update coordinator. Electron and electron-updater are injected so this module stays
 * testable under plain Node. The updater never downloads until the user has explicitly agreed.
 */
export class AppUpdateService {
  declare app: UpdateServiceOptions["app"];
  declare updater: UpdateServiceOptions["updater"];
  declare platform: NodeJS.Platform;
  declare isStoreBuild: boolean;
  declare env: NodeJS.ProcessEnv;
  declare log: NonNullable<UpdateServiceOptions["log"]>;
  declare fetchImpl: typeof fetch;
  declare availableUpdate: AvailableUpdate | null;
  declare downloadedVersion: string | null;
  declare checkPromise: Promise<UpdateCheckResult> | null;
  declare downloadPromise: Promise<UpdateDownloadResult> | null;
  declare progressListeners: Set<ProgressListener>;
  constructor({
    app,
    updater,
    platform = process.platform,
    isStoreBuild = false,
    env = process.env,
    log = console,
    fetchImpl = globalThis.fetch,
  }: UpdateServiceOptions) {
    this.app = app;
    this.updater = updater;
    this.platform = platform;
    this.isStoreBuild = isStoreBuild;
    this.env = env;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.availableUpdate = null;
    this.downloadedVersion = null;
    this.checkPromise = null;
    this.downloadPromise = null;
    this.progressListeners = new Set();

    // Downloading and restarting each require consent. A normal quit leaves the update cached.
    this.updater.autoDownload = false;
    this.updater.autoInstallOnAppQuit = false;

    this.updater.on("download-progress", (progress) => {
      const payload = {
        percent: Math.max(0, Math.min(100, Number(progress?.percent) || 0)),
        bytesPerSecond: Number(progress?.bytesPerSecond) || 0,
        transferred: Number(progress?.transferred) || 0,
        total: Number(progress?.total) || 0,
      };
      for (const listener of this.progressListeners) listener(payload);
    });

    // EventEmitter treats an unhandled `error` event as fatal. The public methods still catch
    // and return these failures to the caller, while this listener records diagnostic context.
    this.updater.on("error", (error) => {
      this.log.error?.(`[update] ${errorMessage(error)}`);
    });
  }

  getCurrentVersion() {
    try {
      return this.app.getVersion();
    } catch {
      return "Unknown";
    }
  }

  canCheckForUpdates() {
    if (!this.app?.isPackaged || this.isStoreBuild) return false;
    if (this.platform === "darwin" || this.platform === "win32") return true;
    // AppImageUpdater replaces the AppImage named by this environment variable. Extracted
    // Linux builds and source runs cannot update themselves safely.
    return this.platform === "linux" && Boolean(this.env.APPIMAGE);
  }

  canInstallUpdate() {
    if (!this.app?.isPackaged || this.isStoreBuild) return false;
    if (this.platform === "win32") return true;
    return this.platform === "linux" && Boolean(this.env.APPIMAGE);
  }


  onProgress(listener: ProgressListener) {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  async checkForUpdates(): Promise<UpdateCheckResult> {
    if (!this.canCheckForUpdates()) {
      return {
        supported: false,
        installSupported: false,
        hasUpdate: false,
        currentVersion: this.getCurrentVersion(),
        releaseUrl: this.isStoreBuild ? "" : RELEASES_PAGE_URL,
        message: this.isStoreBuild
          ? "Microsoft Store manages updates for this build."
          : "Automatic updates are only available in an installed release build.",
      };
    }

    if (this.checkPromise) return this.checkPromise;
    this.checkPromise = this.#performCheck();
    try {
      return await this.checkPromise;
    } finally {
      this.checkPromise = null;
    }
  }

  async #performCheck(): Promise<UpdateCheckResult> {
    const currentVersion = this.getCurrentVersion();
    try {
      const updateInfo =
        this.platform === "darwin"
          ? await this.#checkMacManifest()
          : (await this.updater.checkForUpdates())?.updateInfo || null;
      const version = updateInfo?.version || "";
      const hasUpdate = isNewerVersion(currentVersion, version);
      this.availableUpdate = hasUpdate ? updateInfo : null;

      return {
        supported: true,
        installSupported: this.canInstallUpdate(),
        hasUpdate,
        currentVersion,
        version: version || currentVersion,
        ...(hasUpdate && version === this.downloadedVersion ? { downloaded: true } : {}),
        releaseNotes: releaseNotesText(updateInfo?.releaseNotes, version),
        releaseUrl: RELEASES_PAGE_URL,
        updateMethod: this.platform === "darwin" ? "homebrew" : "automatic",
        ...(this.platform === "darwin"
          ? { updateCommand: MAC_UPDATE_COMMAND }
          : {}),
        message: hasUpdate ? "Update available" : "App is up to date",
      };
    } catch (error) {
      return {
        supported: true,
        installSupported: this.canInstallUpdate(),
        hasUpdate: false,
        currentVersion,
        releaseUrl: RELEASES_PAGE_URL,
        message: `Error checking app update: ${errorMessage(error)}`,
        error: true,
      };
    }
  }

  async #checkMacManifest(): Promise<AvailableUpdate> {
    if (typeof this.fetchImpl !== "function") {
      throw new Error("Network requests are unavailable in this build.");
    }

    const abortSignal = globalThis.AbortSignal?.timeout?.(10_000);
    const response = await this.fetchImpl(MAC_UPDATE_MANIFEST_URL, {
      headers: {
        Accept: "text/yaml, text/plain",
        "User-Agent": `VidButler/${this.getCurrentVersion()}`,
      },
      cache: "no-store",
      ...(abortSignal ? { signal: abortSignal } : {}),
    });
    if (!response.ok) {
      throw new Error(`GitHub returned HTTP ${response.status}.`);
    }

    const manifest = await response.text();
    const version = manifest.match(/^version:\s*["']?([^\s"'#]+)["']?/m)?.[1];
    if (!version) {
      throw new Error("The macOS release manifest has no version.");
    }
    return { version };
  }

  async downloadUpdate(): Promise<UpdateDownloadResult> {
    if (!this.canInstallUpdate()) {
      return {
        success: false,
        error: "Automatic updates are not supported in this build.",
      };
    }
    if (this.downloadPromise) return this.downloadPromise;
    const version = this.availableUpdate?.version;
    if (!version) {
      return { success: false, error: "No update is ready to download." };
    }
    if (this.downloadedVersion === version) return { success: true, version };

    this.downloadedVersion = null;
    this.downloadPromise = this.#performDownload(version);
    try {
      return await this.downloadPromise;
    } finally {
      this.downloadPromise = null;
    }
  }

  async #performDownload(version: string): Promise<UpdateDownloadResult> {
    try {
      await this.updater.downloadUpdate();
      this.downloadedVersion = version;
      return { success: true, version };
    } catch (error) {
      return {
        success: false,
        error: `Update download failed: ${errorMessage(error)}`,
      };
    }
  }

  installUpdate() {
    if (!this.downloadedVersion || this.downloadedVersion !== this.availableUpdate?.version) return false;
    // NSIS receives /S so the approved update installs without another wizard; AppImage ignores
    // the silent flag. Force-run launches the newly installed version.
    this.updater.quitAndInstall(true, true);
    return true;
  }
}
