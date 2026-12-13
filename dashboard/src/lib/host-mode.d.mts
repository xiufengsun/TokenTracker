export function isProductionHost(hostname: string): boolean;
export function normalizeLocalHostname(hostname: string): string | null;
export function isLoopbackHostname(hostname: string): boolean;
export function getConfiguredLocalHosts(): string[];
export function isLocalDashboardHost(hostname?: string): boolean;
export function getDashboardEntryPath(): string;
