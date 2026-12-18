import type { EngineAdapter } from "../types.js";
import { KEENABLE } from "./keenable.js";
import { EXA } from "./exa.js";
import { JINA } from "./jina.js";
import { TAVILY } from "./tavily.js";
import { SERPER } from "./serper.js";
import { APIFY } from "./apify.js";
import { PARALLEL } from "./parallel.js";
import { FIRECRAWL } from "./firecrawl.js";
import { SERPAPI } from "./serpapi.js";
import { YOU } from "./you.js";
import { GOOGLE_CSE } from "./googlecse.js";
import { DUCKDUCKGO } from "./duckduckgo.js";
import { EPOCHAL } from "./epochal.js";
import { OCTEN } from "./octen.js";
import { SEARLO } from "./searlo.js";
import { STEEL } from "./steel.js";

export const ADAPTERS: EngineAdapter[] = [
  KEENABLE,
  EXA,
  JINA,
  TAVILY,
  SERPER,
  APIFY,
  PARALLEL,
  FIRECRAWL,
  SERPAPI,
  YOU,
  GOOGLE_CSE,
  DUCKDUCKGO,
  EPOCHAL,
  OCTEN,
  SEARLO,
  STEEL,
];

export const KNOWN_IDS = ADAPTERS.map((a) => a.meta.id);

export const SEARCH_ORDER = [
  "keenable",
  "exa",
  "jina",
  "parallel",
  "tavily",
  "firecrawl",
  "serper",
  "apify",
  "serpapi",
  "you",
  "google-cse",
  "duckduckgo",
  "epochal",
  "octen",
  "searlo",
  "steel",
];

export const FETCH_ORDER = [
  "keenable",
  "tavily",
  "jina",
  "parallel",
  "firecrawl",
  "apify",
  "exa",
  "epochal",
];

export const SERP_ORDER = [
  "serper",
  "apify",
  "serpapi",
  "jina",
  "google-cse",
  "searlo",
];

/** Maps / AI answer / email verification route orders (Searlo first; Serper maps costs 3 credits). */
export const MAPS_ORDER = ["searlo", "serper"];
export const AI_ORDER = ["searlo", "steel"];
export const EMAIL_ORDER = ["searlo"];
/** Browse (rendered page via a cloud browser). */
export const BROWSE_ORDER = ["steel"];

export const DEFAULT_ENABLED: Record<string, boolean> = {
  epochal: false,
  octen: false,
  keenable: true,
  exa: true,
  jina: true,
  tavily: true,
  serper: true,
  apify: false,
  parallel: false,
  firecrawl: false,
  serpapi: false,
  you: false,
  "google-cse": false,
  duckduckgo: false,
  searlo: true,
  steel: true,
};

export const DEFAULT_SEARCH_ENABLED: Record<string, boolean> = {
  epochal: false,
  octen: false,
  keenable: true,
  exa: true,
  jina: true,
  tavily: false,
  serper: false,
  apify: false,
  parallel: false,
  firecrawl: false,
  serpapi: false,
  you: false,
  "google-cse": false,
  duckduckgo: false,
  searlo: false,
  steel: false,
};

export const DEFAULT_FETCH_ENABLED: Record<string, boolean> = {
  epochal: false,
  keenable: true,
  tavily: true,
  jina: true,
  exa: false,
  parallel: false,
  firecrawl: false,
  apify: false,
};

export const DEFAULT_SERP_ENABLED: Record<string, boolean> = {
  serper: true,
  apify: false,
  serpapi: false,
  jina: true,
  "google-cse": false,
  searlo: false,
};

export const DEFAULT_MAPS_ENABLED: Record<string, boolean> = { searlo: true, serper: true };
export const DEFAULT_AI_ENABLED: Record<string, boolean> = { searlo: true, steel: true };
export const DEFAULT_EMAIL_ENABLED: Record<string, boolean> = { searlo: true };
export const DEFAULT_BROWSE_ENABLED: Record<string, boolean> = { steel: true };
