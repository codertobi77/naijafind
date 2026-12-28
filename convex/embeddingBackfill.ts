// ==========================================
// BACKFILL DES EMBEDDINGS (recherche vectorielle)
// ==========================================
// Calcule et stocke l'embedding de chaque produit/fournisseur par lots
// paginés. Idempotent : relançable à tout moment (les embeddings sont
// déterministes — un patch n'écrit que le champ embedding).
// Lancement (après déploiement du schéma) :
//   npx convex run embeddingBackfill:backfillAllEmbeddings '{"kind":"products"}'
//   npx convex run embeddingBackfill:backfillAllEmbeddings '{"kind":"suppliers"}'

import { internalAction, internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { embedProduct, embedSupplier } from "./embeddings";

export const _backfillProductsBatch = internalMutation({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("products")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    let updated = 0;
    for (const p of res.page) {
      await ctx.db.patch(p._id, { embedding: embedProduct(p) });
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
    let updated = 0;
    for (const s of res.page) {
      await ctx.db.patch(s._id, { embedding: embedSupplier(s) });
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
