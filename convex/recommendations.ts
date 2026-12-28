// ==========================================
// RECOMMANDATIONS — produits similaires, fournisseurs similaires,
// fournisseurs pour un produit (relation canonique produits↔fournisseurs)
// ==========================================
// Canonique de recommandation (2026-12-20), fondé sur :
//   - la recherche vectorielle (embeddings locaux, convex/embeddings.ts) ;
//   - la table de matching produitSourcing (productSupplierCandidates) ;
//   - le scoring de matching existant (calculateMatchScore, pur).
// Remplissage par repli catégorie quand le vectoriel est absent/insuffisant.

import { action, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { calculateMatchScore } from "./productSourcing";

function stripEmbedding(doc: any): any {
  const { embedding: _embedding, ...rest } = doc ?? {};
  return rest;
}

/**
 * Internal: produits d'une catégorie (repli des recommandations), triés par
 * doc, excluant un produit donné, uniquement actifs/cherchables.
 */
export const _fetchProductsByCategory = internalQuery({
  args: {
    category: v.string(),
    excludeId: v.optional(v.id("products")),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 20, 50);
    const docs = await ctx.db
      .query("products")
      .withIndex("category", (q) => q.eq("category", args.category))
      .take(limit + 10);
    return docs
      .filter(
        (p) =>
          String(p._id) !== String(args.excludeId) &&
          (p.status === "active" || p.isSearchable === true)
      )
      .slice(0, limit)
      .map((p) => ({
        _id: p._id,
        name: p.name,
        description: p.description,
        shortDescription: p.shortDescription,
        price: p.price,
        stock: p.stock,
        status: p.status,
        category: p.category,
        keywords: p.keywords,
        images: p.images,
        supplierId: p.supplierId,
        isSearchable: p.isSearchable,
        created_at: p.created_at,
      }));
  },
});

/**
 * Produits similaires à un produit donné : vectoriel d'abord (même grain),
 * repli même catégorie. Le produit source lui-même est toujours exclu.
 */
export const getSimilarProducts = action({
  args: {
    productId: v.id("products"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 8, 20);
    const product = await ctx.runQuery(internal.productTranslation._getProductById, {
      productId: args.productId,
    });
    if (!product) return { products: [] as any[] };

    const seen = new Set<string>([String(args.productId)]);
    const out: any[] = [];

    if (product.embedding && product.embedding.length > 0) {
      try {
        const hits = await ctx.vectorSearch("products", "searchByEmbedding", {
          vector: product.embedding,
          limit: 50,
          filter: (q: any) => q.eq("isSearchable", true),
        });
        if (hits.length > 0) {
          const docs = await ctx.runQuery(internal.searchNative._getProductsByIds, {
            ids: hits.map((h) => h._id),
          });
          const byId = new Map(docs.map((d: any) => [String(d._id), d]));
          for (const hit of hits) {
            const doc = byId.get(String(hit._id));
            if (!doc || seen.has(String(hit._id))) continue;
            seen.add(String(hit._id));
            out.push({ ...doc, similarityScore: hit._score });
            if (out.length >= limit) break;
          }
        }
      } catch (vectorError) {
        console.error("getSimilarProducts vector search failed:", vectorError);
      }
    }

    if (out.length < limit && product.category) {
      const more = await ctx.runQuery(internal.recommendations._fetchProductsByCategory, {
        category: product.category,
        excludeId: args.productId,
        limit: limit * 2,
      });
      for (const doc of more) {
        if (seen.has(String(doc._id))) continue;
        seen.add(String(doc._id));
        out.push(doc);
        if (out.length >= limit) break;
      }
    }

    return { products: out.slice(0, limit) };
  },
});

/**
 * Fournisseurs similaires à un fournisseur donné : vectoriel d'abord,
 * repli même catégorie (approuvés). Le fournisseur source est exclu.
 */
export const getSimilarSuppliers = action({
  args: {
    supplierId: v.id("suppliers"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 8, 20);
    const supplier = await ctx.runQuery(internal.suppliers._getSupplierByIdInternal, {
      id: String(args.supplierId),
    });
    if (!supplier) return { suppliers: [] as any[] };

    const seen = new Set<string>([String(args.supplierId)]);
    const out: any[] = [];

    if (supplier.embedding && supplier.embedding.length > 0) {
      try {
        const hits = await ctx.vectorSearch("suppliers", "searchByEmbedding", {
          vector: supplier.embedding,
          limit: 50,
          filter: (q: any) => q.eq("approved", true),
        });
        if (hits.length > 0) {
          const docs = await ctx.runQuery(internal.suppliers._getSuppliersByIds, {
            ids: hits.map((h) => h._id),
          });
          const byId = new Map(docs.map((d: any) => [String(d._id), d]));
          for (const hit of hits) {
            const doc = byId.get(String(hit._id));
            if (!doc || seen.has(String(hit._id))) continue;
            seen.add(String(hit._id));
            out.push({ ...stripEmbedding(doc), similarityScore: hit._score });
            if (out.length >= limit) break;
          }
        }
      } catch (vectorError) {
        console.error("getSimilarSuppliers vector search failed:", vectorError);
      }
    }

    if (out.length < limit && supplier.category) {
      const light = await ctx.runQuery(
        internal.productSourcing._getApprovedSuppliersByCategory,
        { category: supplier.category, limit: limit * 3 }
      );
      const freshIds = light
        .map((s: any) => s._id as Id<"suppliers">)
        .filter((id) => !seen.has(String(id)));
      if (freshIds.length > 0) {
        const docs = await ctx.runQuery(internal.suppliers._getSuppliersByIds, {
          ids: freshIds,
        });
        for (const doc of docs as any[]) {
          if (seen.has(String(doc._id))) continue;
          seen.add(String(doc._id));
          out.push(stripEmbedding(doc));
          if (out.length >= limit) break;
        }
      }
    }

    return { suppliers: out.slice(0, limit) };
  },
});

/**
 * Fournisseurs pour un produit (relation canonique) : fusion des candidats
 * pré-calculés (productSupplierCandidates, validés) et d'un scoring à la
 * volée (calculateMatchScore sur les approuvés de la catégorie), dédupliquée
 * par meilleur score. Retourne les documents complets annotés
 * (matchScore 0-1, matchConfidence), triés par pertinence décroissante.
 */
export const getSuppliersForProduct = action({
  args: {
    productId: v.id("products"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ suppliers: any[]; total: number }> => {
    const limit = Math.min(args.limit ?? 10, 50);
    const product = await ctx.runQuery(internal.productTranslation._getProductById, {
      productId: args.productId,
    });
    if (!product) return { suppliers: [] as any[], total: 0 };

    const scores = new Map<string, { score: number; confidence: string }>();
    const merge = (supplierId: string, score: number, confidence: string) => {
      const prev = scores.get(supplierId);
      if (!prev || score > prev.score) scores.set(supplierId, { score, confidence });
    };

    // 1) Candidats pré-calculés (matching existant, validés)
    try {
      const candidates = await ctx.runQuery(
        internal.productSourcing._getProductCandidates,
        { productId: args.productId, limit: 50 }
      );
      for (const c of candidates as any[]) {
        merge(String(c.supplierId), c.matchScore, c.matchConfidence);
      }
    } catch (candidateError) {
      console.error("getSuppliersForProduct: lecture candidats échouée:", candidateError);
    }

    // 2) Scoring à la volée sur les approuvés de la catégorie du produit
    if (product.category) {
      const light = await ctx.runQuery(
        internal.productSourcing._getApprovedSuppliersByCategory,
        { category: product.category, limit: 200 }
      );
      for (const s of light as any[]) {
        const result = calculateMatchScore({
          productCategory: product.category,
          productKeywords: product.keywords,
          supplierCategory: s.category,
          supplierDescription: s.description,
          supplierCountry: s.country,
          supplier: {
            description: s.description,
            phone: s.phone,
            website: s.website,
            logo_url: s.logo_url,
            image: s.image,
            verified: s.verified,
            approved: s.approved,
            rating: s.rating,
          },
        });
        merge(String(s._id), result.totalScore, result.confidence);
      }
    }

    // 3) Repli vectoriel croisé : l'embedding du produit (même espace de
    // hachage que celui des fournisseurs) cherché dans l'index fournisseurs
    // — couvre les produits sans catégorie exploitable ou hors catégorie couverte.
    if (product.embedding && product.embedding.length > 0) {
      try {
        const hits = await ctx.vectorSearch("suppliers", "searchByEmbedding", {
          vector: product.embedding,
          limit: 50,
          filter: (q: any) => q.eq("approved", true),
        });
        for (const hit of hits) {
          // Remplissage uniquement : jamais au-dessus des scores
          // catégorie/candidats — le cross-vectoriel lexical est bruité
          // entre domaines (produit ≠ vocabulaire fournisseur).
          if (scores.has(String(hit._id))) continue;
          const raw = Math.min(1, Math.max(0, hit._score));
          const score = raw * 0.5;
          const confidence = score >= 0.35 ? "medium" : "low";
          merge(String(hit._id), score, confidence);
        }
      } catch (vectorError) {
        console.error("getSuppliersForProduct vector search failed:", vectorError);
      }
    }

    const ranked = [...scores.entries()]
      .map(([supplierId, v]) => ({ supplierId, ...v }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    if (ranked.length === 0) return { suppliers: [], total: 0 };

    const docs = await ctx.runQuery(internal.suppliers._getSuppliersByIds, {
      ids: ranked.map((r) => r.supplierId as Id<"suppliers">),
    });
    const byId = new Map((docs as any[]).map((d) => [String(d._id), d]));
    const suppliers = ranked
      .map((r) => {
        const doc = byId.get(r.supplierId);
        if (!doc) return null;
        return {
          ...stripEmbedding(doc),
          matchScore: r.score,
          matchConfidence: r.confidence,
        };
      })
      .filter((d) => d !== null);

    return { suppliers, total: scores.size };
  },
});
