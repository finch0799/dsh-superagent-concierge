export declare function resolveDataDir(
  env?: Record<string, string | undefined>,
  platform?: NodeJS.Platform,
  hereDir?: string,
): string

export declare function loadEnvFile(file: string): Record<string, string>
export declare function findFreePort(preferred?: number, tries?: number): Promise<number>
export declare function migrateLegacyDotEnv(dataDir: string, studioEnvFile?: string): void
export declare function syncCredentialsYaml(dshHome: string, envMap: Record<string, string>): void
export declare function buildOnboardingModelYaml(
  envMap: Record<string, string>,
  fallbackEnv?: Record<string, string | undefined>,
): string
export declare function ensureProfile(
  dataDir: string,
  port: number,
  envMap?: Record<string, string>,
): {
  dshHome: string
  profileDir: string
  stateDir: string
  chatDir: string
  v8CacheDir: string
  envFile: string
  patchFile: string
}
export declare function locateDshRunner(
  hereDir?: string,
  bundleDir?: string,
): { cmd: string; prefixArgs: string[]; bundled: boolean } | null

export declare function buildChildEnv(
  baseEnv: Record<string, string | undefined>,
  envFromFile: Record<string, string>,
  opts: {
    hereDir: string
    dataDir: string
    logFile: string
    paths: { dshHome: string; envFile: string; v8CacheDir: string }
  },
): Record<string, string | undefined>
