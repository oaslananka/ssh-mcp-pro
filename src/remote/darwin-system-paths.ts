/** macOS exposes `/var`, `/tmp`, and `/etc` through `/private` firmlinks. */
export function unfoldDarwinSystemAlias(absolutePosixPath: string): string {
  if (process.platform !== "darwin") return absolutePosixPath;
  for (const alias of ["/var", "/tmp", "/etc"] as const) {
    if (absolutePosixPath === alias || absolutePosixPath.startsWith(`${alias}/`)) {
      return `/private${absolutePosixPath}`;
    }
  }
  return absolutePosixPath;
}
