export type Capability = "search" | "fetch" | "serp";

export interface KeyBalance {
  remaining?: number;
  used?: number;
  limit?: number;
  unit: string;
  label: string;
  checkedAt: string;
  ok: boolean;
  error?: string;
}

export interface KeyEntry {
  id: string;
  label?: string;
  key: string;
  enabled: boolean;
  proxyUrl?: string;
  baseUrl?: string;
  balance?: KeyBalance;
}

export interface SearchItem {
  title: string;
  url: string;
  snippet?: string;
  published?: string;
}

export interface SearchOutcome {
  items: SearchItem[];
  answer?: string;
}

export interface SearchInput {
  query: string;
  numResults?: number;
  timeRange?: "day" | "week" | "month" | "year";
  startDate?: string;
  endDate?: string;
}

export interface FetchInput {
  url: string;
}

export interface SerpOrganicItem {
  position: number;
  title: string;
  url: string;
  snippet?: string;
  displayedUrl?: string;
  date?: string;
}

export interface SerpInput {
  query: string;
  gl?: string;
  hl?: string;
  num?: number;
  page?: number;
}

export interface SerpOutcome {
  organic: SerpOrganicItem[];
  totalResults?: number | null;
  pagesFetched?: number;
}

export interface EngineContext {
  apiKey?: string;
  keys?: KeyEntry[];
  extra?: Record<string, string>;
  signal?: AbortSignal;
}

export interface RemoteQuota {
  estimated?: boolean;
  used?: number;
  limit?: number;
  remaining?: number;
}

export interface QuotaPolicy {
  period: "day" | "month" | "ip";
  unit: "requests" | "credits";
  limit?: number;
  timeZone?: string;
  estimated?: boolean;
  costs?: Partial<Record<Capability, number>>;
}

export interface EngineMeta {
  id: string;
  label: string;
  homepage: string;
  signupUrl: string;
  /** "no" = API key required, "ip" = works keyless with IP rate limit */
  keyless: "no" | "ip";
  capabilities: Capability[];
  keylessCapabilities?: Capability[];
  monthlyFree: number;
  quota?: QuotaPolicy;
  quotaEndpoint: boolean;
  extraFields?: { key: string; label: string; required?: boolean }[];
  notes?: string;
  defaultEnabled?: boolean;
}

export interface EngineAdapter {
  meta: EngineMeta;
  supportsSearchTime?(input: SearchInput, ctx: EngineContext): boolean;
  estimateCost?(kind: Capability, input: SearchInput | FetchInput | SerpInput): number;
  search?(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome>;
  fetchUrl?(input: FetchInput, ctx: EngineContext): Promise<string>;
  serp?(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome>;
  remoteQuota?(ctx: EngineContext): Promise<RemoteQuota>;
  checkKeyBalance?(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance>;
}

export interface Attempt {
  engine: string;
  ok: boolean;
  ms: number;
  error?: string;
}

export interface SearchResponse extends SearchOutcome {
  engine: string;
  /** True when this caller joined an identical request already in flight (no extra upstream call). */
  coalesced?: boolean;
  /** True when served from the opt-in search TTL cache (S2A_SEARCH_CACHE_TTL). */
  cached?: boolean;
  attempts: Attempt[];
}

export interface FetchResponse {
  engine: string;
  /** True when this caller joined an identical request already in flight (no extra upstream call). */
  coalesced?: boolean;
  markdown: string;
  attempts: Attempt[];
}

export interface SerpResponse extends SerpOutcome {
  engine: string;
  /** True when this caller joined an identical request already in flight (no extra upstream call). */
  coalesced?: boolean;
  attempts: Attempt[];
}

export interface TestResult {
  ok: boolean;
  ms: number;
  error?: string;
  count?: number;
  chars?: number;
  preview?: string;
}

export interface HistoryRecord {
  kind: Capability;
  input: string;
  engine: string | null;
  ok: boolean;
  ms: number;
  attempts: Attempt[];
  error?: string;
  result?: {
    count?: number;
    chars?: number;
    items?: SearchItem[];
    organic?: SerpOrganicItem[];
    markdown?: string;
  };
}
