/**
 * Embeddings locaux déterministes pour la recherche vectorielle Convex.
 *
 * Choix d'architecture (2026-12-20) : aucun service d'embedding externe
 * (pas de clé API disponible dans les environnements Convex) — on calcule
 * des vecteurs 128-dim par hachage de jetons (mots + trigrammes de
 * caractères, pondération TF, normalisation L2). La similarité obtenue est
 * lexicale (recouvrement pondéré), pas sémantique profonde : elle sert de
 * rappel/boost fusionné au scoring lexical existant, pas de remplacement.
 * Pour passer à de vrais embeddings (OpenAI/Voyage…), il suffira de
 * remplacer `embedParts` — les index vectoriels et les consommateurs sont
 * inchangés (même dimension).
 */

export const EMBEDDING_DIMENSIONS = 128;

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

function hashToken(token: string): number {
  // FNV-1a 32 bits
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function weightedTokens(text: string, weight: number, acc: Map<string, number>) {
  const normalized = normalizeSearchText(text);
  if (!normalized) return;
  for (const token of normalized.split(" ")) {
    if (token.length < 2 || EMBEDDING_STOP_WORDS.has(token) || /^\d+$/.test(token)) {
      continue;
    }
    acc.set(`w:${token}`, (acc.get(`w:${token}`) ?? 0) + weight);
    // Trigrammes de caractères : tolérance aux fautes et formes approchantes
    if (token.length >= 3) {
      for (let i = 0; i + 3 <= token.length; i++) {
        const gram = `g:${token.slice(i, i + 3)}`;
        acc.set(gram, (acc.get(gram) ?? 0) + weight * 0.5);
      }
    }
  }
}

/**
 * Embedding pondéré multi-champs, L2-normalisé.
 * `parts` : textes pondérés (nom ×3, catégorie/mots-clés ×2, description ×1…).
 */
export function embedParts(parts: { text?: string | null; weight?: number }[]): number[] {
  const acc = new Map<string, number>();
  for (const part of parts) {
    if (part.text) weightedTokens(part.text, part.weight ?? 1, acc);
  }
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const [token, count] of acc) {
    const h = hashToken(token);
    const idx = h % EMBEDDING_DIMENSIONS;
    const sign = (h >>> 8) % 2 === 0 ? 1 : -1;
    vec[idx] += sign * (1 + Math.log(1 + count));
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

export function embedProduct(doc: {
  name?: string | null;
  description?: string | null;
  shortDescription?: string | null;
  keywords?: string[] | null;
  category?: string | null;
}): number[] {
  return embedParts([
    { text: doc.name, weight: 3 },
    { text: doc.category, weight: 2 },
    { text: (doc.keywords || []).join(" "), weight: 2 },
    { text: doc.shortDescription, weight: 1 },
    { text: doc.description, weight: 1 },
  ]);
}

export function embedSupplier(doc: {
  business_name?: string | null;
  description?: string | null;
  category?: string | null;
  city?: string | null;
  state?: string | null;
}): number[] {
  return embedParts([
    { text: doc.business_name, weight: 3 },
    { text: doc.category, weight: 2 },
    { text: doc.description, weight: 1 },
    { text: doc.city, weight: 1 },
    { text: doc.state, weight: 1 },
  ]);
}

export function embedQuery(text: string): number[] {
  return embedParts([{ text, weight: 1 }]);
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
