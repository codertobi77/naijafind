// ==========================================
// BACKFILL DU DOC DE RECHERCHE DÉNORMALISÉ (Muse Ember — Phase 1 A)
// ==========================================
// Remplit `searchText` sur les produits/fournisseurs existants (nom + mots-clés
// + catégorie + description) pour l'index searchAllProducts / searchAllSuppliers.
// Idempotent et relançable par lots après import en masse.
//   npx convex run searchTextBackfill:backfillAllSearchText '{"kind":"products"}'
//   npx convex run searchTextBackfill:backfillAllSearchText '{"kind":"suppliers"}'

import { internalAction, internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { productSearchText, supplierSearchText } from "./embeddings";

export const _backfillProductsSearchText = internalMutation({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("products")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    for (const p of res.page) {
      await ctx.db.patch(p._id, { searchText: productSearchText(p) });
    }
    return {
      updated: res.page.length,
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const _backfillSuppliersSearchText = internalMutation({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("suppliers")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    for (const s of res.page) {
      await ctx.db.patch(s._id, { searchText: supplierSearchText(s) });
    }
    return {
      updated: res.page.length,
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const backfillAllSearchText = internalAction({
  args: { kind: v.union(v.literal("products"), v.literal("suppliers")) },
  handler: async (ctx, args) => {
    let cursor: string | undefined = undefined;
    let updated = 0;
    let batches = 0;
    while (batches < 60) {
      const r =
        args.kind === "products"
          ? await ctx.runMutation(internal.searchTextBackfill._backfillProductsSearchText, { cursor })
          : await ctx.runMutation(internal.searchTextBackfill._backfillSuppliersSearchText, { cursor });
      updated += r.updated;
      batches++;
      if (r.isDone) break;
      cursor = r.nextCursor;
    }
    return { kind: args.kind, updated, batches };
  },
});
