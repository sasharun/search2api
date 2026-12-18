export type Capability = "search" | "fetch" | "serp" | "maps" | "ai" | "email" | "browse";

/** Route types added after search/fetch/serp; each has its own order, toggle and timeout. */
export const EXTRA_CAPABILITIES = ["maps", "ai", "email", "browse"] as const;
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
  /** Searlo: AI answers allowed per UTC day on this key (default 20 for accounts that never bought credits; 0/null = unlimited). */
  aiDailyLimit?: number | null;
  /** Steel: default proxy the cloud browser itself uses for browse/ai sessions (own proxy, free on every plan). Not the egress proxy for API calls (proxyUrl). */
  browserProxyUrl?: string;
}

/** Local per-key AI answer quota (Searlo free accounts: 20 per UTC day). */
export interface AiKeyQuota {
  engine: string;
  keyId?: string;
  keyLabel?: string;
  usedToday: number;
  /** null = unlimited */
  dailyLimit: number | null;
  /** ISO time of the next reset (00:00 UTC). */
  resetAt: string;
  /** Set while the key is cooled after an upstream daily-cap 429, until resetAt. */
  cooledUntil?: string;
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
  /** Serper-style Google time/sort filter, e.g. "qdr:w" or "qdr:d3". */
  tbs?: string;
  /** Serper-style location: a country ("Germany") or a city/state ("Austin, Texas, United States"). */
  location?: string;
  /** Ask for the full results page (local pack, People Also Ask, knowledge graph, related searches, AI Overview). Costs more. */
  rich?: boolean;
  /** With rich: include the AI Overview (default true). */
  aiOverview?: boolean;
}

export interface SerpAiOverview {
  text: string;
  markdown?: string;
  references: { position?: number; title?: string; url: string; domain?: string; label?: string; redirectUrl?: string | null }[];
  complete?: boolean;
  rendered?: boolean;
}

export interface SerpOutcome {
  organic: SerpOrganicItem[];
  totalResults?: number | null;
  pagesFetched?: number;
  /** Input parts the provider could not honour (e.g. dropped tbs parts). */
  warnings?: string[];
  /** Local pack (rich SERP only). */
  places?: MapsPlace[];
  peopleAlsoAsk?: { question: string; snippet?: string; link?: string }[];
  knowledgeGraph?: Record<string, unknown> | null;
  relatedSearches?: { query: string }[];
  aiOverview?: SerpAiOverview | null;
  answerBox?: Record<string, unknown> | null;
  /** Credits the provider says it charged (X-Credits-Deducted). */
  creditsDeducted?: number;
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
  /** Skip the provider's answer cache (Searlo cache=false). Billed as usual. */
  fresh?: boolean;
  /** When the answer looks cut short, retry once with a fresh run (counts quota and is billed again). */
  retryIncomplete?: boolean;
}

export interface AiCitation {
  url: string;
  title?: string;
  domain?: string;
  index?: number;
  snippet?: string;
  date?: string;
}

export interface AiOutcome {
  answer: string;
  answerMarkdown: string;
  citations: AiCitation[];
  platform: string;
  model?: string;
  complete?: boolean;
  /** True when the answer looks cut short (provider complete=false or local heuristics); see truncatedReason. */
  truncated?: boolean;
  truncatedReason?: string;
  /** True when retryIncomplete triggered a second (fresh) run. */
  retried?: boolean;
  related?: string[];
  /** Unique cited domains. */
  sources?: string[];
  /** Served from the provider's own answer cache (still billed). */
  cached?: boolean;
  /** The provider merged this call with an identical one in flight (each still billed). */
  upstreamCoalesced?: boolean;
  creditsDeducted?: number;
  threadUrl?: string | null;
  fetchedAt?: string;
  /** Local AI quota of the key used, after this call. */
  quota?: AiKeyQuota;
  /** Section headings of the answer (browser-driven engines). */
  headings?: string[];
  /** Provider-reported cost in USD (Steel: exact session cost). */
  costUsd?: number;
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

/** What a browse call returns as `content`; screenshot / pdf return only the hosted file URL. */
export const BROWSE_FORMATS = ["markdown", "html", "cleaned_html", "readability", "links", "screenshot", "pdf"] as const;
export type BrowseFormat = (typeof BROWSE_FORMATS)[number];

export interface BrowseInput {
  url: string;
  /** Default markdown. */
  format?: BrowseFormat;
  /** Also return a hosted screenshot / PDF URL with the page content. */
  screenshot?: boolean;
  pdf?: boolean;
  /** format=screenshot: capture the whole page, not only the viewport. */
  fullPage?: boolean;
  /** Provider's residential proxy (Steel: needs a verified account, else deposit_required). Off unless asked. */
  useProxy?: boolean;
  /** Your own proxy for the cloud browser (runs a full session instead of a quick action). */
  proxyUrl?: string;
  /** Milliseconds to wait after load before reading the page (alias waitFor). */
  delay?: number;
  /** Provider region code, e.g. us-east. */
  region?: string;
  /** Per-call timeout in seconds (capped by the route timeout). */
  timeout?: number;
  /** Cut content to this many characters (default 100000; 0 = no cut). */
  maxChars?: number;
  /** Include the page's links with non-links formats. */
  includeLinks?: boolean;
  /** Session mode only (proxyUrl): return the screenshot as base64 PNG, since there is no hosted URL. */
  base64?: boolean;
}

export interface BrowseLink {
  url: string;
  text?: string;
}

export interface BrowseOutcome {
  url: string;
  finalUrl?: string;
  statusCode?: number | null;
  title?: string;
  description?: string;
  language?: string;
  format: BrowseFormat;
  content: string;
  contentChars: number;
  /** Full length before maxChars. */
  totalChars: number;
  truncated: boolean;
  links?: BrowseLink[];
  linksCount?: number;
  screenshotUrl?: string;
  pdfUrl?: string;
  /** Session mode with base64=true only. */
  screenshotBase64?: string;
  /** Bot wall / captcha interstitial detected in the returned page (the call is still billed). */
  blocked?: boolean;
  blockedReason?: string;
  warnings?: string[];
  /** quick = Steel quick action (/scrape, /screenshot, /pdf); session = full browser session (own proxyUrl). */
  mode?: "quick" | "session";
  /** Provider-reported cost in USD (session mode: GET /v1/sessions/{id}/cost). */
  costUsd?: number;
  /** Local estimate when the provider reports none (Launch rates). */
  estimatedCostUsd?: number;
}

export type AnyInput = SearchInput | FetchInput | SerpInput | MapsInput | AiInput | EmailInput | BrowseInput;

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
  browse?(input: BrowseInput, ctx: EngineContext): Promise<BrowseOutcome>;
  remoteQuota?(ctx: EngineContext): Promise<RemoteQuota>;
  checkKeyBalance?(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance>;
  /** SERP: reason this request cannot be served by this engine (skipped without a call), or null. */
  serpIneligible?(input: SerpInput): string | null;
  /** Live per-key info for the dashboard (fresher balance from response headers, AI quota). */
  keyInfo?(entry: KeyEntry): { balance?: KeyBalance; aiQuota?: AiKeyQuota };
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

export interface BrowseResponse extends BrowseOutcome {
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
    browse?: Omit<BrowseOutcome, "content" | "links">;
  };
}
