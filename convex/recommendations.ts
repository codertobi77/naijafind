// ==========================================
// RECOMMANDATIONS — produits similaires, fournisseurs similaires,
// fournisseurs pour un produit (relation canonique produits↔fournisseurs)
// ==========================================
// Canonique de recommandation (2026-12-20), fondé sur :
//   - la recherche vectorielle (embeddings locaux, convex/embeddings.ts) ;
//   - la table de matching produitSourcing (productSupplierCandidates) ;
//   - le scoring de matching existant (calculateMatchScore, pur).
// Remplissage par repli catégorie quand le vectoriel est absent/insuffisant.

import { action, internalQuery, internalMutation, internalAction } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { calculateMatchScore } from "./productSourcing";

function stripEmbedding(doc: any): any {
  const { embedding: _embedding, semanticEmbedding: _semantic, ...rest } = doc ?? {};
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

    // Sémantique externe d'abord quand disponible (recommandations uniquement —
    // jamais sur le chemin chaud de recherche ; aucun appel réseau ici, on
    // réutilise le vecteur déjà stocké du produit source)
    if ((product as any).semanticEmbedding && (product as any).semanticEmbedding.length > 0) {
      try {
        const hits = await ctx.vectorSearch("products", "semanticByEmbedding", {
          vector: (product as any).semanticEmbedding,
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
      } catch (semanticError) {
        console.error("getSimilarProducts semantic search failed:", semanticError);
      }
    }

    if (out.length === 0 && product.embedding && product.embedding.length > 0) {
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

    // Sémantique externe d'abord quand disponible (cf. getSimilarProducts)
    if ((supplier as any).semanticEmbedding && (supplier as any).semanticEmbedding.length > 0) {
      try {
        const hits = await ctx.vectorSearch("suppliers", "semanticByEmbedding", {
          vector: (supplier as any).semanticEmbedding,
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
      } catch (semanticError) {
        console.error("getSimilarSuppliers semantic search failed:", semanticError);
      }
    }

    if (out.length === 0 && supplier.embedding && supplier.embedding.length > 0) {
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
          // Feedback devis→poids : le multiplicateur appris du fournisseur
          // s'applique au score fusionné (borné [0,1]).
          matchScore: Math.min(1, Math.max(0, r.score * (1 + ((doc as any).matchBoost ?? 0)))),
          matchConfidence: r.confidence,
        };
      })
      .filter((d) => d !== null);

    return { suppliers, total: scores.size };
  },
});

// ==========================================
// ASSIGNATION AUTOMATIQUE DES PRODUITS ORPHELINS
// (supplierId = "unassigned", imports sans fournisseur source)
// ==========================================

export const _listUnassignedBatch = internalQuery({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("products")
      .withIndex("supplierId", (q) => q.eq("supplierId", "unassigned"))
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    return {
      products: res.page.map((p) => ({ _id: p._id, name: p.name, category: p.category })),
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const _assignSupplierToProduct = internalMutation({
  args: {
    productId: v.id("products"),
    supplierId: v.id("suppliers"),
    score: v.float64(),
  },
  handler: async (ctx, args) => {
    const p = await ctx.db.get(args.productId);
    // Garde : ne jamais écraser une attribution humaine déportée entre-temps
    if (!p || p.supplierId !== "unassigned") return { assigned: false };
    await ctx.db.patch(args.productId, {
      supplierId: args.supplierId,
      supplierMatchScore: args.score,
      supplierAssignedBy: "auto-matching",
    });
    return { assigned: true };
  },
});

/**
 * Assigne un fournisseur aux produits orphelins via le matching canonique
 * (candidats + scoring catégorie + repli vectoriel plafonné).
 * Dry-run par défaut : rien n'est écrit sans `dryRun:false` explicite.
 * Seuil par défaut 0,55 : le repli vectoriel plafonné (≤0,5) ne peut pas
 * assigner seul — il faut un vrai signal catégorie/candidat.
 * Relançable par fenêtres (`limit`) : les produits assignés sortent de la requête.
 */
export const assignUnassignedProducts = internalAction({
  args: {
    dryRun: v.optional(v.boolean()),
    minScore: v.optional(v.float64()),
    limit: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    dryRun: boolean;
    scanned: number;
    assigned: number;
    skipped: number;
    minScore: number;
    samples: { product: string; supplier: string; score: number; confidence: string }[];
  }> => {
    const dryRun = args.dryRun ?? true;
    const minScore = args.minScore ?? 0.55;
    const maxScan = Math.min(args.limit ?? 500, 2000);
    let cursor: string | undefined = undefined;
    let scanned = 0;
    let assigned = 0;
    let skipped = 0;
    const samples: { product: string; supplier: string; score: number; confidence: string }[] = [];

    outer: while (scanned < maxScan) {
      const batch = await ctx.runQuery(internal.recommendations._listUnassignedBatch, {
        cursor,
        limit: 250,
      });
      for (let i = 0; i < batch.products.length; i += 10) {
        const chunk = batch.products.slice(i, i + 10);
        const results = await Promise.all(
          chunk.map(async (p: any) => {
            try {
              const rel = await ctx.runAction(internal.recommendations.getSuppliersForProduct, {
                productId: p._id,
                limit: 1,
              });
              return { p, best: (rel.suppliers as any[])[0] ?? null };
            } catch (scoreError) {
              console.error("assign scoring failed for product", p._id, scoreError);
              return { p, best: null };
            }
          })
        );
        for (const { p, best } of results) {
          scanned++;
          // Garde qualité : catégorie exacte exigée, sauf score très fort
          // (candidat pré-validé) — évite les attributions hors-trade à 0,68.
          const categoryOk =
            !p.category || !best?.category || best.category === p.category || best.matchScore >= 0.75;
          if (best && best.matchScore >= minScore && categoryOk) {
            assigned++;
            if (samples.length < 8) {
              samples.push({
                product: String(p.name || "").slice(0, 45),
                supplier: String(best.business_name || "").slice(0, 35),
                score: best.matchScore,
                confidence: best.matchConfidence,
              });
            }
            if (!dryRun) {
              await ctx.runMutation(internal.recommendations._assignSupplierToProduct, {
                productId: p._id,
                supplierId: best._id,
                score: best.matchScore,
              });
            }
          } else {
            skipped++;
          }
          if (scanned >= maxScan) break outer;
        }
      }
      if (batch.isDone) break;
      cursor = batch.nextCursor;
    }

    return { dryRun, scanned, assigned, skipped, minScore, samples };
  },
});

export const _listAutoAssignedBatch = internalQuery({
  args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const res = await ctx.db
      .query("products")
      .filter((q) => q.eq(q.field("supplierAssignedBy"), "auto-matching"))
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(args.limit ?? 250, 500) });
    return {
      ids: res.page.map((p) => p._id),
      nextCursor: res.continueCursor,
      isDone: res.isDone,
    };
  },
});

export const _revertProductSupplier = internalMutation({
  args: { productId: v.id("products") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.productId, {
      supplierId: "unassigned",
      supplierMatchScore: undefined,
      supplierAssignedBy: undefined,
    });
    return { reverted: true };
  },
});

/** Rollback des attributions automatiques (filet de sécurité post-déploiement). */
export const revertAutoAssignments = internalAction({
  args: { dryRun: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ dryRun: boolean; scanned: number; reverted: number }> => {
    const dryRun = args.dryRun ?? true;
    let cursor: string | undefined = undefined;
    let scanned = 0;
    let reverted = 0;
    for (let round = 0; round < 60; round++) {
      const batch = await ctx.runQuery(internal.recommendations._listAutoAssignedBatch, { cursor });
      scanned += batch.ids.length;
      if (!dryRun) {
        for (const id of batch.ids) {
          await ctx.runMutation(internal.recommendations._revertProductSupplier, { productId: id });
          reverted++;
        }
      } else {
        reverted += batch.ids.length;
      }
      if (batch.isDone) break;
      cursor = batch.nextCursor;
      // En mode réel, la liste se vide au fur et à mesure : repager depuis le début
      if (!dryRun) cursor = undefined;
    }
    return { dryRun, scanned, reverted };
  },
});
