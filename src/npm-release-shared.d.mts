export declare const DEFAULT_NPM_REGISTRY: string;
export declare const ALLOWED_NPM_METADATA_HOSTS: ReadonlySet<string>;
export declare function isStrictSha512Integrity(value: unknown): value is string;
export declare function sha512MatchesIntegrity(bytes: Uint8Array, expectedIntegrity: string): boolean;
export declare function isAllowedNpmMetadataUrl(url: string): boolean;
export declare function isAllowedNpmTarballUrl(url: string, registry?: string): boolean;
export declare function isAllowedGithubDownloadUrl(url: string): boolean;
export declare function directNodeHttpsFetch(url: string | URL, init?: RequestInit): Promise<Response>;
export declare function directFetch(url: string | URL, init?: RequestInit, fetchImpl?: typeof fetch): Promise<Response>;
