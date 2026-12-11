export type FreshReleaseMetadata = {
  version: string;
  tarball: string;
  integrity: string;
  attestations: string | null;
};

export type FreshVersionProbeResult =
  | { ok: true; source: "fresh"; url: string; release: FreshReleaseMetadata }
  | {
      ok: false;
      kind: "untrusted-host" | "unavailable" | "disagreement" | "missing-integrity";
      fallback: boolean;
      status?: number;
      url: string;
      reason: string;
      incompleteRelease?: FreshReleaseMetadata;
    };

export declare const DEFAULT_NPM_REGISTRY: string;
export declare const ALLOWED_NPM_METADATA_HOSTS: ReadonlySet<string>;
export declare function isStrictSha512Integrity(value: unknown): value is string;
export declare function sha512MatchesIntegrity(bytes: Uint8Array, expectedIntegrity: string): boolean;
export declare function isAllowedNpmMetadataUrl(url: string): boolean;
export declare function isAllowedNpmTarballUrl(url: string, registry?: string): boolean;
export declare function isAllowedGithubDownloadUrl(url: string): boolean;
export declare function directNodeHttpsFetch(url: string | URL, init?: RequestInit): Promise<Response>;
export declare function directFetch(url: string | URL, init?: RequestInit, fetchImpl?: typeof fetch): Promise<Response>;
export declare function probeFreshVersionMetadata(options: {
  pkg: string;
  version: string;
  registry?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  cacheBust?: () => string;
}): Promise<FreshVersionProbeResult>;
