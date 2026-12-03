import open from "open";

const FAILED = "Failed to open browser automatically. Please open the URL above manually.";

/**
 * Open a URL in the default browser, telling `warn` when that fails so the caller's server keeps
 * running.
 * @param url - The page to open
 * @param warn - Receives the message when no browser could be opened
 */
export async function openBrowser(url: string, warn: (message: string) => void): Promise<void> {
  try {
    const launcher = await open(url);
    if (!launcher) return;
    if (launcher.exitCode) warn(FAILED);
    else
      launcher.once("exit", (code) => {
        if (code) warn(FAILED);
      });
  } catch {
    warn(FAILED);
  }
}
