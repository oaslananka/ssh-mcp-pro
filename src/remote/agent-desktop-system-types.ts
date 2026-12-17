/** Clipboard and application launch for the computer the agent runs on. */
export interface DesktopSystem {
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  launch(target: string, args: string[]): Promise<void>;
}
