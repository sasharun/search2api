export type Capability = "search" | "fetch" | "serp" | "maps" | "ai" | "email";

/** Route types added after search/fetch/serp; each has its own order, toggle and timeout. */
export const EXTRA_CAPABILITIES = ["maps", "ai", "email"] as const;
export type ExtraCapability = (typeof EXTRA_CAPABILITIES)[number];

/** AI answer platforms known to search2api; an engine lists the ones it serves in meta.aiPlatforms. */
export const AI_PLATFORMS = ["chatgpt", "copilot", "gemini", "perplexity", "google_ai_mode"] as const;
export type AiPlatform = (typeof AI_PLATFORMS)[number];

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

export interface MapsInput {
  query: string;
  /** Google viewport token "@lat,lng,zoomz", e.g. "@37.3382,-121.8863,13z". */
  ll?: string;
  /** Free-text area ("San Jose, CA"); providers without a location field get it appended to the query. */
  location?: string;
  gl?: string;
  hl?: string;
  num?: number;
  page?: number;
}

export interface MapsPlace {
  position: number;
  title: string;
  address?: string;
  lat?: number;
  lng?: number;
  rating?: number;
  reviews?: number;
  category?: string;
  phone?: string;
  website?: string;
  placeId?: string;
  cid?: string;
  price?: string;
  hours?: unknown;
  openNow?: boolean | null;
  openState?: string;
  businessStatus?: string;
  thumbnailUrl?: string;
}

export interface MapsOutcome {
  places: MapsPlace[];
  /** Viewport the provider actually searched, when it reports one. */
  ll?: string;
}

export interface AiInput {
  query: string;
  platform: string;
  gl?: string;
  hl?: string;
}

export interface AiCitation {
  url: string;
  title?: string;
  domain?: string;
}

export interface AiOutcome {
  answer: string;
  answerMarkdown: string;
  citations: AiCitation[];
  platform: string;
  model?: string;
  complete?: boolean;
  related?: string[];
}

export interface EmailInput {
  email: string;
}

export type EmailStatus = "valid" | "invalid" | "catch_all" | "unknown" | "error";

export interface EmailOutcome {
  email: string;
  status: EmailStatus;
  /** Status word exactly as the provider sent it. */
  rawStatus?: string;
  score?: number | null;
  reason?: string;
  disposable?: boolean | null;
  roleAccount?: boolean | null;
  catchAll?: boolean | null;
  freeProvider?: boolean | null;
  mxFound?: boolean | null;
  smtpCheck?: boolean | null;
  provider?: string | null;
  didYouMean?: string | null;
  retryable?: boolean;
}

export type AnyInput = SearchInput | FetchInput | SerpInput | MapsInput | AiInput | EmailInput;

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
  /** AI answer platforms this engine serves (ai capability only). */
  aiPlatforms?: string[];
}

export interface EngineAdapter {
  meta: EngineMeta;
  supportsSearchTime?(input: SearchInput, ctx: EngineContext): boolean;
  estimateCost?(kind: Capability, input: AnyInput): number;
  search?(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome>;
  fetchUrl?(input: FetchInput, ctx: EngineContext): Promise<string>;
  serp?(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome>;
  maps?(input: MapsInput, ctx: EngineContext): Promise<MapsOutcome>;
  aiAnswer?(input: AiInput, ctx: EngineContext): Promise<AiOutcome>;
  verifyEmail?(input: EmailInput, ctx: EngineContext): Promise<EmailOutcome>;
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

export interface MapsResponse extends MapsOutcome {
  engine: string;
  coalesced?: boolean;
  attempts: Attempt[];
}

export interface AiResponse extends AiOutcome {
  engine: string;
  coalesced?: boolean;
  attempts: Attempt[];
}

export interface EmailResponse extends EmailOutcome {
  engine: string;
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
    places?: MapsPlace[];
    answer?: string;
    citations?: AiCitation[];
    email?: EmailOutcome;
  };
}
