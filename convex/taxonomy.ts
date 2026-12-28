// ==========================================
// TAXONOMIE CANONIQUE LÉGÈRE (Muse Ember — option D, phase 1)
// ==========================================
// Clé canonique d'un produit : jetons de contenu du nom (+ mots-clés),
// normalisés sans accents, synonymes FR/EN canonisés, stems, uniques triés
// (max 5). Deux produits « iPhone 15 Pro Max » et « Apple iPhone 15 Pro
// Max Case » partagent le préfixe de cluster « 15 apple iphone » — la clé
// sert au regroupement et aux requêtes par cluster, pas à l'affichage.
// Le clustering complet (produits canoniques supervisés) reste différé :
// les noms de catalogue importé sont trop bruités pour une fusion fiable
// automatique sans curation.

import { internalAction, internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { stemToken, synonymCanonical, tokenizeWords } from "./embeddings";

const CANONICAL_STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "for", "with", "de", "des", "du", "la", "le", "les",
]);

export function canonicalKeyForProduct(doc: {
  name?: string | null;
  keywords?: string[] | null;
}): string {
  const tokens = [
    ...tokenizeWords(doc.name || ""),
    ...(doc.keywords || []).flatMap((k) => tokenizeWords(k)),
  ];
  const canon = new Set<string>();
  for (const token of tokens) {
    if (CANONICAL_STOP_WORDS.has(token)) continue;
    const canonical = synonymCanonical(token) ?? stemToken(token);
    if (canonical.length >= 3) canon.add(canonical);
  }
  return [...canon].sort().slice(0, 5).join(" ");
}

/** Préfixe de cluster (2 premiers jetons canoniques) pour les regroupements larges. */
export function canonicalClusterPrefix(canonicalKey: string): string {
  return canonicalKey.split(" ").filter(Boolean).slice(0, 2).join(" ");
}

export const _backfillCanonicalBatch = internalMutation({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("products")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    let updated = 0;
    for (const p of res.page) {
      const key = canonicalKeyForProduct(p);
      if (key && key !== p.canonicalKey) {
        await ctx.db.patch(p._id, { canonicalKey: key });
        updated++;
      }
    }
    return { updated, scanned: res.page.length, nextCursor: res.continueCursor, isDone: res.isDone };
  },
});

export const backfillCanonicalKeys = internalAction({
  args: {},
  handler: async (ctx) => {
    let cursor: string | undefined = undefined;
    let updated = 0;
    let scanned = 0;
    let batches = 0;
    while (batches < 60) {
      const r = await ctx.runMutation(internal.taxonomy._backfillCanonicalBatch, { cursor });
      updated += r.updated;
      scanned += r.scanned;
      batches++;
      if (r.isDone) break;
      cursor = r.nextCursor;
    }
    return { updated, scanned, batches };
  },
});
