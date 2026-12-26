export type ServerChoice = "official" | "backup" | "custom";

export const OFFICIAL_SERVER_HOST = "wss://biumusic.xyz";
export const BACKUP_SERVER_HOST = "wss://frp.biumusic.xyz";

export function detectServerChoice(host: string): ServerChoice {
  const trimmed = host.trim();
  if (!trimmed || trimmed === OFFICIAL_SERVER_HOST) return "official";
  if (trimmed === BACKUP_SERVER_HOST) return "backup";
  return "custom";
}

export function serverHostForChoice(choice: ServerChoice, customHost?: string): string {
  if (choice === "backup") return BACKUP_SERVER_HOST;
  if (choice === "custom") return customHost?.trim() ?? "";
  return OFFICIAL_SERVER_HOST;
}

export function serverPortForChoice(choice: ServerChoice, customPort: number): number {
  return choice === "custom" ? customPort : 443;
}
