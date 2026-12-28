/**
 * Embeddings locaux déterministes pour la recherche vectorielle Convex.
 *
 * Choix d'architecture (2026-12-20, durci le même jour) : aucun service
 * d'embedding externe configuré dans les environnements Convex — vecteurs
 * 128-dim par hachage de jetons (mots, synonymes canoniques FR/EN,
 * variantes stem, bigrammes, trigrammes de caractères), pondération TF par
 * champ **puis par IDF corpus** (rare = discriminant), normalisation L2.
 * La similarité reste lexicale (pas sémantique profonde) : elle sert de
 * rappel/boost fusionné au scoring lexical, pas de remplacement.
 * Pour passer à de vrais embeddings externes : remplacer `embedParts` par
 * un appel API (action) de même dimension — index et consommateurs inchangés.
 */

export const EMBEDDING_DIMENSIONS = 256;

const EMBEDDING_STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "of", "for", "to", "in", "on", "at", "by", "with",
  "avec", "pour", "des", "du", "la", "le", "les", "un", "une", "et", "ou", "au", "aux",
]);

/**
 * Normalisation canonique de recherche : minuscules, sans accents, ponctuation
 * → espaces. Partagée par le scoring lexical (searchNative) et les embeddings
 * — c'est elle qui rend « telephone » capable de trouver « Téléphone ».
 */
export function normalizeSearchText(input: string): string {
  return (input || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Groupes de synonymes FR/EN du marketplace (forme normalisée, sans accents).
 * Le jeton canonique d'un groupe reçoit le poids des variantes : « téléphone »,
 * « phone » et « mobile » contribuent au même bucket. Curaté pour le corpus
 * réel (produits nigérians vendus en FR/EN) — étendre ici, pas ailleurs.
 */
const SYNONYM_GROUPS: string[][] = [
  ["telephone", "phone", "mobile", "portable", "smartphone", "cellphone"],
  ["ordinateur", "computer", "laptop", "pc", "notebook"],
  ["chaussure", "chaussures", "shoes", "shoe", "sneaker", "sneakers", "basket", "baskets"],
  ["vetement", "vetements", "clothes", "clothing", "habillement"],
  ["voiture", "car", "auto", "vehicle", "vehicule"],
  ["pneu", "pneus", "tire", "tyre", "tyres"],
  ["batterie", "battery"],
  ["casque", "headphone", "headphones", "headset", "earbud", "earbuds", "ecouteur", "ecouteurs", "earphone", "earphones"],
  ["montre", "watch"],
  ["horloge", "clock"],
  ["robe", "dress", "gown"],
  ["pantalon", "trouser", "trousers", "pants", "jean", "jeans"],
  ["jupe", "skirt"],
  ["chemise", "shirt"],
  ["sac", "bag", "handbag"],
  ["meuble", "meubles", "furniture"],
  ["jouet", "jouets", "toy", "toys"],
  ["perruque", "perruques", "wig", "wigs"],
  ["beaute", "beauty", "cosmetic", "cosmetique", "cosmetiques"],
  ["ciment", "cement", "beton", "concrete"],
  ["imprimante", "printer"],
  ["ecran", "screen", "display"],
  ["chargeur", "charger"],
  ["cable", "cord"],
  ["fenetre", "window"],
  ["porte", "door"],
  ["lit", "bed", "matelas", "mattress"],
  ["bureau", "desk"],
  ["chaise", "chair"],
  ["cuisine", "kitchen"],
  ["bijou", "bijoux", "jewel", "jewelry"],
  ["parfum", "parfums", "perfume", "fragrance"],
  ["savon", "soap"],
  ["huile", "oil"],
  ["riz", "rice"],
  ["poulet", "chicken"],
  ["poisson", "fish"],
  ["lait", "milk"],
  ["lunettes", "glasses", "sunglasses"],
  ["sacoche", "pouch"],
  ["housse", "case", "coque"],
  ["femme", "women", "woman", "ladies", "lady"],
  ["homme", "men", "man", "mens"],
];

const SYNONYM_CANONICAL = new Map<string, string>();
for (const group of SYNONYM_GROUPS) {
  for (const token of group) SYNONYM_CANONICAL.set(token, group[0]);
}

export function synonymCanonical(token: string): string | undefined {
  return SYNONYM_CANONICAL.get(token);
}

/** Étend une liste de jetons avec leurs synonymes (canonique d'abord). */
export function expandSynonymTokens(tokens: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (t: string) => {
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  for (const token of tokens) {
    push(token);
    const canonical = SYNONYM_CANONICAL.get(token);
    if (canonical) {
      push(canonical);
      const group = SYNONYM_GROUPS.find((g) => g[0] === canonical);
      if (group) for (const variant of group) push(variant);
    }
  }
  return out;
}

/** Variante stem simple (pluriel) : retire s/es/x finaux pour les mots longs. */
export function stemToken(token: string): string {
  if (token.length > 5 && token.endsWith("aux")) return token.slice(0, -3) + "al";
  if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 4 && (token.endsWith("s") || token.endsWith("x"))) return token.slice(0, -1);
  return token;
}

/** Jetons normalisés d'un texte (stopwords retirés, numériques ≥ 2 car. conservés). */
export function tokenizeWords(text: string): string[] {
  const normalized = normalizeSearchText(text);
  if (!normalized) return [];
  return normalized
    .split(" ")
    .filter((t) => t.length >= 2 && !EMBEDDING_STOP_WORDS.has(t));
}

function hashToken(token: string): number {
  // FNV-1a 32 bits
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface IdfOptions {
  /** IDF par jeton (mot uniquement) ; undefined = mot inconnu du corpus. */
  idfForToken?: (token: string) => number | undefined;
  /** Poids par défaut des jetons inconnus / trigrammes (IDF moyen du corpus). */
  defaultIdf?: number;
}

function weightedTokens(
  text: string,
  weight: number,
  acc: Map<string, number>,
  wordAcc: Map<string, number>
) {
  const tokens = tokenizeWords(text);
  tokens.forEach((token, idx) => {
    wordAcc.set(token, (wordAcc.get(token) ?? 0) + weight);
    acc.set(`w:${token}`, (acc.get(`w:${token}`) ?? 0) + weight);
    const canonical = SYNONYM_CANONICAL.get(token);
    if (canonical && canonical !== token) {
      acc.set(`s:${canonical}`, (acc.get(`s:${canonical}`) ?? 0) + weight);
      wordAcc.set(canonical, (wordAcc.get(canonical) ?? 0) + weight);
    }
    const stem = stemToken(token);
    if (stem !== token) {
      acc.set(`t:${stem}`, (acc.get(`t:${stem}`) ?? 0) + weight * 0.5);
    }
    if (idx > 0) {
      const bigram = `b:${tokens[idx - 1]} ${token}`;
      acc.set(bigram, (acc.get(bigram) ?? 0) + weight * 0.75);
    }
    if (token.length >= 3) {
      for (let i = 0; i + 3 <= token.length; i++) {
        const gram = `g:${token.slice(i, i + 3)}`;
        acc.set(gram, (acc.get(gram) ?? 0) + weight * 0.25);
      }
    }
  });
}

/**
 * Embedding pondéré multi-champs + IDF corpus, L2-normalisé.
 * `parts` : textes pondérés (nom ×3, catégorie/mots-clés ×2, description ×1…).
 */
export function embedParts(
  parts: { text?: string | null; weight?: number }[],
  opts?: IdfOptions
): number[] {
  const acc = new Map<string, number>();
  const wordAcc = new Map<string, number>();
  for (const part of parts) {
    if (part.text) weightedTokens(part.text, part.weight ?? 1, acc, wordAcc);
  }
  // Le canonique de synonyme hérite de l'IDF du mot d'origine le plus rare vu :
  // approximation simple — IDF du canonique lui-même si connu, sinon médiane
  // des variantes présentes (calculée par l'appelant via idfForToken).
  const idfOf = (kind: string, key: string): number => {
    const fallback = opts?.defaultIdf ?? 1;
    if (!opts?.idfForToken) return 1;
    if (kind === "w") return opts.idfForToken(key) ?? fallback;
    if (kind === "s") return opts.idfForToken(key) ?? fallback;
    if (kind === "t") return (opts.idfForToken(key) ?? fallback) * 0.75;
    return fallback; // bigrammes/trigrammes : IDF moyen du corpus
  };
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const [bucket, count] of acc) {
    const sep = bucket.indexOf(":");
    const kind = bucket.slice(0, sep);
    const key = bucket.slice(sep + 1);
    const h = hashToken(bucket);
    const idx = h % EMBEDDING_DIMENSIONS;
    const sign = (h >>> 8) % 2 === 0 ? 1 : -1;
    vec[idx] += sign * (1 + Math.log(1 + count)) * idfOf(kind, key);
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

export function embedProduct(
  doc: {
    name?: string | null;
    description?: string | null;
    shortDescription?: string | null;
    keywords?: string[] | null;
    category?: string | null;
  },
  opts?: IdfOptions
): number[] {
  return embedParts(
    [
      { text: doc.name, weight: 3 },
      { text: doc.category, weight: 2 },
      { text: (doc.keywords || []).join(" "), weight: 2 },
      { text: doc.shortDescription, weight: 1 },
      { text: doc.description, weight: 1 },
    ],
    opts
  );
}

export function embedSupplier(
  doc: {
    business_name?: string | null;
    description?: string | null;
    category?: string | null;
    city?: string | null;
    state?: string | null;
  },
  opts?: IdfOptions
): number[] {
  return embedParts(
    [
      { text: doc.business_name, weight: 3 },
      { text: doc.category, weight: 2 },
      { text: doc.description, weight: 1 },
      { text: doc.city, weight: 1 },
      { text: doc.state, weight: 1 },
    ],
    opts
  );
}

export function embedQuery(text: string, opts?: IdfOptions): number[] {
  return embedParts([{ text, weight: 1 }], opts);
}

/** Tous les jetons (mots) d'un document, pour la collecte des IDF. */
export function productTokens(doc: {
  name?: string | null;
  description?: string | null;
  shortDescription?: string | null;
  keywords?: string[] | null;
  category?: string | null;
}): string[] {
  return tokenizeWords(
    [doc.name, doc.category, (doc.keywords || []).join(" "), doc.shortDescription, doc.description]
      .filter(Boolean)
      .join(" ")
  );
}

export function supplierTokens(doc: {
  business_name?: string | null;
  description?: string | null;
  category?: string | null;
  city?: string | null;
  state?: string | null;
}): string[] {
  return tokenizeWords(
    [doc.business_name, doc.category, doc.description, doc.city, doc.state]
      .filter(Boolean)
      .join(" ")
  );
}

/**
 * Doc de recherche dénormalisé (architecture Muse Ember — Phase 1 A) :
 * nom + mots-clés + catégorie + description concaténés pour un unique
 * `searchIndex` multi-champs. Normalisé (accents pliés) à l'écriture.
 */
export function productSearchText(doc: {
  name?: string | null;
  keywords?: string[] | null;
  category?: string | null;
  shortDescription?: string | null;
  description?: string | null;
}): string {
  return normalizeSearchText(
    [doc.name, doc.name, doc.category, (doc.keywords || []).join(" "), doc.shortDescription, doc.description]
      .filter(Boolean)
      .join(" ")
  ).slice(0, 8000);
}

export function supplierSearchText(doc: {
  business_name?: string | null;
  category?: string | null;
  city?: string | null;
  state?: string | null;
  description?: string | null;
}): string {
  return normalizeSearchText(
    [doc.business_name, doc.business_name, doc.category, doc.city, doc.state, doc.description]
      .filter(Boolean)
      .join(" ")
  ).slice(0, 8000);
}

// ---------------------------------------------------------------------------
// Embeddings sémantiques externes (NVIDIA NIM) — HORS chemin chaud recherche.
// Le système de recherche (searchNative) ne doit JAMAIS appeler ce provider :
// latence réseau + dépendance externe incompatibles avec le chemin requête.
// Usage réservé à : backfill/enrichissement asynchrone des documents et aux
// recommandations (similarité document↔document, hors requête utilisateur).
// Active uniquement si NIM_API_KEY (ou NVIDIA_API_KEY) est définie sur le
// déploiement Convex — sinon tout est no-op silencieux.
// ---------------------------------------------------------------------------

/** Dimensions natives du modèle par défaut (nvidia/nv-embedqa-e5-v5 : 1024). */
export const SEMANTIC_EMBEDDING_DIMENSIONS = 1024;

export interface NimConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

/**
 * Configuration NIM depuis l'environnement du déploiement.
 * - NIM_API_KEY ou NVIDIA_API_KEY (requis)
 * - NIM_BASE_URL (optionnel, défaut endpoint cloud NVIDIA)
 * - NIM_EMBED_MODEL (optionnel, défaut nvidia/nv-embedqa-e5-v5 — 1024 dim)
 * Retourne null si aucune clé : le sémantique est alors désactivé partout.
 */
export function getNimConfig(env: Record<string, string | undefined>): NimConfig | null {
  const apiKey = env.NIM_API_KEY || env.NVIDIA_API_KEY;
  if (!apiKey) return null;
  return {
    apiKey,
    baseUrl: (env.NIM_BASE_URL || "https://integrate.api.nvidia.com/v1").replace(/\/$/, ""),
    model: env.NIM_EMBED_MODEL || "nvidia/nv-embedqa-e5-v5",
  };
}

export function buildSemanticProductText(doc: {
  name?: string | null;
  category?: string | null;
  keywords?: string[] | null;
  shortDescription?: string | null;
  description?: string | null;
}): string {
  return [doc.name, doc.category, (doc.keywords || []).join(", "), doc.shortDescription, doc.description]
    .filter(Boolean)
    .join(". ")
    .slice(0, 4000);
}

export function buildSemanticSupplierText(doc: {
  business_name?: string | null;
  category?: string | null;
  description?: string | null;
  city?: string | null;
  state?: string | null;
}): string {
  return [doc.business_name, doc.category, doc.city, doc.state, doc.description]
    .filter(Boolean)
    .join(". ")
    .slice(0, 4000);
}

/**
 * Parse une réponse OpenAI-compatible /embeddings en validant les dimensions :
 * tout vecteur malformé ou de mauvaise dimension invalide la réponse entière
 * (jamais d'écriture d'un vecteur incompatible avec l'index).
 */
export function parseNimEmbeddingsResponse(
  json: any,
  expectedDims: number = SEMANTIC_EMBEDDING_DIMENSIONS
): number[][] | null {
  const data = json?.data;
  if (!Array.isArray(data) || data.length === 0) return null;
  const sorted = [...data].sort((a: any, b: any) => (a?.index ?? 0) - (b?.index ?? 0));
  const out: number[][] = [];
  for (const item of sorted) {
    const emb = item?.embedding;
    if (
      !Array.isArray(emb) ||
      emb.length !== expectedDims ||
      emb.some((v: any) => typeof v !== "number" || !Number.isFinite(v))
    ) {
      return null;
    }
    out.push(emb);
  }
  return out;
}

/** Similarité cosinus entre deux vecteurs de même dimension (défensif). */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
