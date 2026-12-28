// ==========================================
// BACKFILL DES EMBEDDINGS + IDF CORPUS (recherche vectorielle)
// ==========================================
// 1) computeCorpusIdf : calcule la fréquence documentaire de chaque jeton
//    sur produits+fournisseurs, stocke les IDF (embeddingIdf) et les stats
//    (embeddingMeta). À relancer après un changement majeur de corpus.
// 2) backfillAllEmbeddings : (re)calcule les embeddings de tous les
//    documents par lots paginés, pondérés par les IDF quand disponibles.
// Idempotent : les embeddings sont déterministes.
// Lancement (après déploiement du schéma) :
//   npx convex run embeddingBackfill:computeCorpusIdf '{}'
//   npx convex run embeddingBackfill:backfillAllEmbeddings '{"kind":"products"}'
//   npx convex run embeddingBackfill:backfillAllEmbeddings '{"kind":"suppliers"}'

import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import {
  embedProduct,
  embedSupplier,
  productTokens,
  supplierTokens,
} from "./embeddings";

/**
 * Helpers d'écriture : embedding pondéré par l'IDF du corpus (résolu depuis
 * la table embeddingIdf ; repli = sans pondération si le corpus n'a pas
 * encore été calculé). Utilisés par les mutations de création/édition —
 * une mutation peut lire des internalQueries (ctx.runQuery).
 */
async function resolveIdfOpts(ctx: any, tokens: string[]) {
  const unique = [...new Set(tokens)];
  const [idfEntries, meta] = await Promise.all([
    ctx.runQuery(internal.embeddingBackfill._getIdfForTokens, { tokens: unique }),
    ctx.runQuery(internal.embeddingBackfill._getEmbeddingMeta, {}),
  ]);
  const idfMap = new Map(idfEntries.map((e) => [e.token, e.idf]));
  return {
    idfForToken: (t: string) => idfMap.get(t),
    defaultIdf: meta?.avgIdf,
  };
}

export async function embedProductWithCorpusIdf(
  ctx: any,
  doc: Parameters<typeof embedProduct>[0]
): Promise<number[]> {
  const opts = await resolveIdfOpts(ctx, productTokens(doc));
  return embedProduct(doc, opts);
}

export async function embedSupplierWithCorpusIdf(
  ctx: any,
  doc: Parameters<typeof embedSupplier>[0]
): Promise<number[]> {
  const opts = await resolveIdfOpts(ctx, supplierTokens(doc));
  return embedSupplier(doc, opts);
}

// ---------------------------------------------------------------------------
// Lecture des IDF / métadonnées (utilisée par les mutations d'écriture et
// les requêtes de recherche pour pondérer à la volée)
// ---------------------------------------------------------------------------

export const _getIdfForTokens = internalQuery({
  args: { tokens: v.array(v.string()) },
  // Tableau d'entrées (pas d'objet) : les objets Convex sont plafonnés à
  // 1024 champs — un batch de produits dépasse ce seuil rien qu'en jetons.
  handler: async (ctx, args): Promise<{ token: string; idf: number }[]> => {
    const entries: { token: string; idf: number }[] = [];
    const unique = [...new Set(args.tokens)];
    for (const token of unique) {
      const row = await ctx.db
        .query("embeddingIdf")
        .withIndex("token", (q) => q.eq("token", token))
        .first();
      if (row) entries.push({ token, idf: row.idf });
    }
    return entries;
  },
});

export const _getEmbeddingMeta = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("embeddingMeta")
      .withIndex("key", (q) => q.eq("key", "corpus"))
      .first();
  },
});

// ---------------------------------------------------------------------------
// Calcul des IDF sur le corpus complet
// ---------------------------------------------------------------------------

export const _listProductTokensBatch = internalQuery({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("products")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 500, 1000) });
    return {
      items: res.page.map((p) => ({ id: p._id, tokens: productTokens(p) })),
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const _listSupplierTokensBatch = internalQuery({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("suppliers")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 500, 1000) });
    return {
      items: res.page.map((s) => ({ id: s._id, tokens: supplierTokens(s) })),
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const _storeIdfBatch = internalMutation({
  args: { entries: v.array(v.object({ token: v.string(), idf: v.float64() })) },
  handler: async (ctx, args) => {
    let stored = 0;
    for (const entry of args.entries) {
      const existing = await ctx.db
        .query("embeddingIdf")
        .withIndex("token", (q) => q.eq("token", entry.token))
        .first();
      if (existing) {
        await ctx.db.patch(existing._id, { idf: entry.idf });
      } else {
        await ctx.db.insert("embeddingIdf", { token: entry.token, idf: entry.idf });
      }
      stored++;
    }
    return { stored };
  },
});

export const _storeEmbeddingMeta = internalMutation({
  args: { totalDocs: v.float64(), avgIdf: v.float64() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("embeddingMeta")
      .withIndex("key", (q) => q.eq("key", "corpus"))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, {
        totalDocs: args.totalDocs,
        avgIdf: args.avgIdf,
      });
    } else {
      await ctx.db.insert("embeddingMeta", {
        key: "corpus",
        totalDocs: args.totalDocs,
        avgIdf: args.avgIdf,
      });
    }
    return { success: true };
  },
});

export const computeCorpusIdf = internalAction({
  args: {},
  handler: async (ctx) => {
    const df = new Map<string, number>();
    let totalDocs = 0;

    const collect = async (kind: "products" | "suppliers") => {
      let cursor: string | undefined = undefined;
      for (let round = 0; round < 100; round++) {
        const batch =
          kind === "products"
            ? await ctx.runQuery(internal.embeddingBackfill._listProductTokensBatch, { cursor })
            : await ctx.runQuery(internal.embeddingBackfill._listSupplierTokensBatch, { cursor });
        for (const item of batch.items) {
          totalDocs++;
          for (const token of new Set(item.tokens)) {
            df.set(token, (df.get(token) ?? 0) + 1);
          }
        }
        if (batch.isDone) break;
        cursor = batch.nextCursor;
      }
    };

    await collect("products");
    await collect("suppliers");

    const N = Math.max(totalDocs, 1);
    const entries: { token: string; idf: number }[] = [];
    let idfSum = 0;
    for (const [token, docFreq] of df) {
      const idf = Math.log(1 + N / (1 + docFreq));
      entries.push({ token, idf });
      idfSum += idf;
    }
    const avgIdf = entries.length > 0 ? idfSum / entries.length : Math.log(1 + N);

    for (let i = 0; i < entries.length; i += 500) {
      await ctx.runMutation(internal.embeddingBackfill._storeIdfBatch, {
        entries: entries.slice(i, i + 500),
      });
    }
    await ctx.runMutation(internal.embeddingBackfill._storeEmbeddingMeta, {
      totalDocs: N,
      avgIdf,
    });

    return { totalDocs: N, tokens: entries.length, avgIdf };
  },
});

// ---------------------------------------------------------------------------
// Backfill des embeddings (pondérés IDF quand disponibles)
// ---------------------------------------------------------------------------

export const _backfillProductsBatch = internalMutation({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("products")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    const tokens = [...new Set(res.page.flatMap((p) => productTokens(p)))];
    const idfEntries =
      tokens.length > 0
        ? await ctx.runQuery(internal.embeddingBackfill._getIdfForTokens, { tokens })
        : [];
    const idfMap = new Map(idfEntries.map((e) => [e.token, e.idf]));
    const meta = await ctx.runQuery(internal.embeddingBackfill._getEmbeddingMeta, {});
    let updated = 0;
    for (const p of res.page) {
      await ctx.db.patch(p._id, {
        embedding: embedProduct(p, {
          idfForToken: (t: string) => idfMap.get(t),
          defaultIdf: meta?.avgIdf,
        }),
      });
      updated++;
    }
    return {
      updated,
      scanned: res.page.length,
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const _backfillSuppliersBatch = internalMutation({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("suppliers")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    const tokens = [...new Set(res.page.flatMap((s) => supplierTokens(s)))];
    const idfEntries =
      tokens.length > 0
        ? await ctx.runQuery(internal.embeddingBackfill._getIdfForTokens, { tokens })
        : [];
    const idfMap = new Map(idfEntries.map((e) => [e.token, e.idf]));
    const meta = await ctx.runQuery(internal.embeddingBackfill._getEmbeddingMeta, {});
    let updated = 0;
    for (const s of res.page) {
      await ctx.db.patch(s._id, {
        embedding: embedSupplier(s, {
          idfForToken: (t: string) => idfMap.get(t),
          defaultIdf: meta?.avgIdf,
        }),
      });
      updated++;
    }
    return {
      updated,
      scanned: res.page.length,
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const backfillAllEmbeddings = internalAction({
  args: {
    kind: v.union(v.literal("products"), v.literal("suppliers")),
  },
  handler: async (ctx, args) => {
    let cursor: string | undefined = undefined;
    let updated = 0;
    let scanned = 0;
    let batches = 0;
    // Garde-fou : 60 batches × 500 = 30 000 documents maximum par exécution
    while (batches < 60) {
      const r =
        args.kind === "products"
          ? await ctx.runMutation(internal.embeddingBackfill._backfillProductsBatch, { cursor })
          : await ctx.runMutation(internal.embeddingBackfill._backfillSuppliersBatch, { cursor });
      updated += r.updated;
      scanned += r.scanned;
      batches++;
      if (r.isDone) break;
      cursor = r.nextCursor;
    }
    return { kind: args.kind, updated, scanned, batches };
  },
});
