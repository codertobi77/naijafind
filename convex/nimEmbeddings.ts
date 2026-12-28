// ==========================================
// EMBEDDINGS SÉMANTIQUES EXTERNES — NVIDIA NIM (hors chemin chaud)
// ==========================================
// Provider optionnel, ACTIVÉ uniquement si NIM_API_KEY (ou NVIDIA_API_KEY)
// est définie sur le déploiement Convex. Le système de recherche
// (searchNative) ne l'utilise JAMAIS : aucun appel réseau sur le chemin
// requête (latence + dépendance externe inacceptables en recherche).
// Usages autorisés (arrière-plan uniquement) :
//   - enrichissement des documents (backfill + planification à l'écriture) ;
//   - recommandations document↔document (similarité entre embeddings
//     déjà stockés — aucun appel réseau au moment de la requête non plus).
//
// Activation :
//   npx convex env set NIM_API_KEY "..."            (ou NVIDIA_API_KEY)
//   npx convex env set NIM_EMBED_MODEL "nvidia/nv-embedqa-e5-v5"   (optionnel)
//   npx convex env set NIM_BASE_URL "https://integrate.api.nvidia.com/v1" (optionnel, NIM auto-hébergé possible)
//   npx convex run nimEmbeddings:backfillSemanticEmbeddings '{"kind":"products"}'
//   npx convex run nimEmbeddings:backfillSemanticEmbeddings '{"kind":"suppliers"}'
// Sans clé : tout est no-op explicite ({ skipped: true, reason: "not_configured" }).

import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import {
  buildSemanticProductText,
  buildSemanticSupplierText,
  getNimConfig,
  parseNimEmbeddingsResponse,
  SEMANTIC_EMBEDDING_DIMENSIONS,
  type NimConfig,
} from "./embeddings";

async function fetchNimEmbeddings(
  config: NimConfig,
  texts: string[]
): Promise<number[][] | null> {
  try {
    const res = await fetch(`${config.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: config.model, input: texts, encoding_format: "float" }),
    });
    if (!res.ok) {
      console.error("NIM embeddings HTTP", res.status);
      return null;
    }
    const json = await res.json();
    return parseNimEmbeddingsResponse(json, SEMANTIC_EMBEDDING_DIMENSIONS);
  } catch (err) {
    console.error("NIM embeddings fetch failed:", err);
    return null;
  }
}

export const _setProductSemanticEmbedding = internalMutation({
  args: { productId: v.id("products"), embedding: v.array(v.float64()) },
  handler: async (ctx, args) => {
    if (args.embedding.length !== SEMANTIC_EMBEDDING_DIMENSIONS) return { stored: false };
    await ctx.db.patch(args.productId, { semanticEmbedding: args.embedding });
    return { stored: true };
  },
});

export const _setSupplierSemanticEmbedding = internalMutation({
  args: { supplierId: v.id("suppliers"), embedding: v.array(v.float64()) },
  handler: async (ctx, args) => {
    if (args.embedding.length !== SEMANTIC_EMBEDDING_DIMENSIONS) return { stored: false };
    await ctx.db.patch(args.supplierId, { semanticEmbedding: args.embedding });
    return { stored: true };
  },
});

export const embedProductSemantic = internalAction({
  args: { productId: v.id("products") },
  handler: async (ctx, args): Promise<{ skipped: boolean; reason?: string }> => {
    const config = getNimConfig(process.env as any);
    if (!config) return { skipped: true, reason: "not_configured" };
    const product = await ctx.runQuery(internal.productTranslation._getProductById, {
      productId: args.productId,
    });
    if (!product) return { skipped: true, reason: "not_found" };
    const text = buildSemanticProductText(product);
    if (!text) return { skipped: true, reason: "empty_text" };
    const [emb] = (await fetchNimEmbeddings(config, [text])) ?? [];
    if (!emb) return { skipped: true, reason: "provider_error" };
    await ctx.runMutation(internal.nimEmbeddings._setProductSemanticEmbedding, {
      productId: args.productId,
      embedding: emb,
    });
    return { skipped: false };
  },
});

export const embedSupplierSemantic = internalAction({
  args: { supplierId: v.id("suppliers") },
  handler: async (ctx, args): Promise<{ skipped: boolean; reason?: string }> => {
    const config = getNimConfig(process.env as any);
    if (!config) return { skipped: true, reason: "not_configured" };
    const supplier = await ctx.runQuery(internal.suppliers._getSupplierByIdInternal, {
      id: String(args.supplierId),
    });
    if (!supplier) return { skipped: true, reason: "not_found" };
    const text = buildSemanticSupplierText(supplier);
    if (!text) return { skipped: true, reason: "empty_text" };
    const [emb] = (await fetchNimEmbeddings(config, [text])) ?? [];
    if (!emb) return { skipped: true, reason: "provider_error" };
    await ctx.runMutation(internal.nimEmbeddings._setSupplierSemanticEmbedding, {
      supplierId: args.supplierId,
      embedding: emb,
    });
    return { skipped: false };
  },
});

export const _listProductsForSemantic = internalQuery({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()), force: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("products")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    return {
      items: res.page
        .filter((p) => args.force || !p.semanticEmbedding)
        .map((p) => ({ id: p._id, text: buildSemanticProductText(p) }))
        .filter((x) => x.text.length > 0),
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const _listSuppliersForSemantic = internalQuery({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()), force: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("suppliers")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    return {
      items: res.page
        .filter((s) => args.force || !s.semanticEmbedding)
        .map((s) => ({ id: s._id, text: buildSemanticSupplierText(s) }))
        .filter((x) => x.text.length > 0),
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const _setSemanticBatch = internalMutation({
  args: {
    kind: v.union(v.literal("products"), v.literal("suppliers")),
    entries: v.array(v.object({ id: v.string(), embedding: v.array(v.float64()) })),
  },
  handler: async (ctx, args) => {
    let stored = 0;
    for (const entry of args.entries) {
      if (entry.embedding.length !== SEMANTIC_EMBEDDING_DIMENSIONS) continue;
      if (args.kind === "products") {
        await ctx.db.patch(entry.id as any, { semanticEmbedding: entry.embedding });
      } else {
        await ctx.db.patch(entry.id as any, { semanticEmbedding: entry.embedding });
      }
      stored++;
    }
    return { stored };
  },
});

export const backfillSemanticEmbeddings = internalAction({
  args: {
    kind: v.union(v.literal("products"), v.literal("suppliers")),
    force: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ skipped: boolean; reason?: string; updated: number; scanned: number; batches: number }> => {
    const config = getNimConfig(process.env as any);
    if (!config) return { skipped: true, reason: "not_configured", updated: 0, scanned: 0, batches: 0 };
    const maxScan = Math.min(args.limit ?? 20000, 20000);
    let cursor: string | undefined = undefined;
    let updated = 0;
    let scanned = 0;
    let batches = 0;
    while (batches < 80 && scanned < maxScan) {
      const batch =
        args.kind === "products"
          ? await ctx.runQuery(internal.nimEmbeddings._listProductsForSemantic, {
              cursor,
              force: args.force,
            })
          : await ctx.runQuery(internal.nimEmbeddings._listSuppliersForSemantic, {
              cursor,
              force: args.force,
            });
      scanned += batch.items.length;
      for (let i = 0; i < batch.items.length; i += 32) {
        const chunk = batch.items.slice(i, i + 32);
        const embs = await fetchNimEmbeddings(
          config,
          chunk.map((x: any) => x.text)
        );
        if (!embs) continue;
        const entries = chunk.map((x: any, idx: number) => ({
          id: String(x.id),
          embedding: embs[idx],
        }));
        const r = await ctx.runMutation(internal.nimEmbeddings._setSemanticBatch, {
          kind: args.kind,
          entries,
        });
        updated += r.stored;
      }
      batches++;
      if (batch.isDone) break;
      cursor = batch.nextCursor;
    }
    return { skipped: false, updated, scanned, batches };
  },
});
