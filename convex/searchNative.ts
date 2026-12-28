import { action, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { embedQuery, expandSynonymTokens, normalizeSearchText, synonymCanonical, tokenizeWords } from "./embeddings";

// ==========================================
// NATIVE SEARCH SYSTEM - NO TYPESENSE
// ==========================================

/**
 * Mots primaires de la requête (normalisés, stopwords retirés) — avant expansion synonymes.
 */
function extractPrimaryKeywords(query: string): string[] {
  if (!query) return [];
  const STOP_WORDS = new Set([
    "a","an","the","and","or","of","for","to","in","on","at","by","with",
    "avec","pour","de","des","du","la","le","les","un","une","et","ou","au","aux"
  ]);
  // P1 : normalisation sans accents (FR/EN) — « téléphone » = « telephone »
  const normalized = normalizeSearchText(query);
  const tokens = normalized.split(/\s+/);
  return tokens.filter(
    (t) => t.length > 1 && !STOP_WORDS.has(t) && !/^\d+$/.test(t)
  );
}

/**
 * Extract keywords from search query for better matching (synonymes expansés)
 */
function extractSearchKeywords(query: string): string[] {
  return [...new Set(expandSynonymTokens(extractPrimaryKeywords(query)))].slice(0, 24);
}

/**
 * Calculate relevance score for text matching
 */
function calculateTextScore(
  query: string,
  keywords: string[],
  fields: { name?: string; description?: string; keywords?: string[]; category?: string },
  primaryKeywords?: string[]
): number {
  // P1 (durcissement) : scoring sur jetons entiers — l'ancien
  // `includes()` + préfixe 3 lettres promouvait « Money » pour « montre »
  // et « wardrobe » pour « robe ». Correspondance exacte = points pleins,
  // préfixe de jeton (mots ≥ 4) = points réduits, substring seul = 0.
  // Raffinement 2026-12-28 : position du jeton dans le nom (début ≫ fin —
  // « Laptop Stand » devant « ...For PC Laptop »), synonymes à 75 %,
  // couverture des mots primaires pour les requêtes multi-concepts
  // (« robe femme » ne doit pas être dominé par un seul concept matché),
  // bonus partiel réservé aux requêtes multi-mots (« robe » ≠ « Robert »).
  let score = 0;
  const fullQuery = normalizeSearchText(query);
  const name = normalizeSearchText(fields.name || "");
  const nameTokenList = name.split(" ").filter(Boolean);
  const descTokens = new Set(normalizeSearchText(fields.description || "").split(" ").filter(Boolean));
  const categoryTokens = new Set(normalizeSearchText(fields.category || "").split(" ").filter(Boolean));
  const fieldKeywordTokens = new Set(
    (fields.keywords || []).flatMap((k) => normalizeSearchText(k).split(" ").filter(Boolean))
  );
  const primaries =
    primaryKeywords && primaryKeywords.length > 0 ? primaryKeywords : keywords;
  const primarySet = new Set(primaries);

  // Phrase exacte dans le nom (bornes de mots) = plus fort signal
  if (fullQuery && ` ${name} `.includes(` ${fullQuery} `)) {
    score += 50;
  } else if (fullQuery && primaries.length > 1 && name.includes(fullQuery)) {
    score += 25;
  }

  const matchedPrimaries = new Set<string>();
  for (const kw of keywords) {
    if (kw.length < 2) continue;
    const factor = primarySet.has(kw) ? 1 : 0.75;
    let matched = false;
    const nameIdx = nameTokenList.indexOf(kw);
    if (nameIdx >= 0) {
      score += (nameIdx <= 2 ? 15 : nameIdx <= 5 ? 11 : 7) * factor;
      matched = true;
    } else if (kw.length >= 4 && nameTokenList.some((t) => t.startsWith(kw))) {
      score += 7 * factor;
      matched = true;
    }
    if (fieldKeywordTokens.has(kw)) {
      score += 12 * factor;
      matched = true;
    }
    if (categoryTokens.has(kw)) {
      score += 10 * factor;
      matched = true;
    } else if (kw.length >= 4 && [...categoryTokens].some((t) => t.startsWith(kw))) {
      score += 4 * factor;
      matched = true;
    }
    if (descTokens.has(kw)) {
      score += 5 * factor;
      matched = true;
    } else if (kw.length >= 5 && [...descTokens].some((t) => t.startsWith(kw))) {
      score += 2 * factor;
      matched = true;
    }
    if (matched) {
      const canonical = synonymCanonical(kw) ?? kw;
      for (const p of primaries) {
        if (p === kw || synonymCanonical(p) === canonical) matchedPrimaries.add(p);
      }
    }
  }

  if (primaries.length > 1) {
    score *= 0.35 + 0.65 * (matchedPrimaries.size / primaries.length);
  }

  return score;
}

// ==========================================
// PRODUCT SEARCH
// ==========================================

/**
 * Internal: Get products for search with pagination
 */
/** P1 (unification) : distance haversine (km) — support des tris/filtres géo hérités de suppliers.searchSuppliers. */
function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** P1 : embedding de requête pondéré par l'IDF du corpus (repli sans IDF). */
async function embedQueryWithIdf(ctx: any, text: string): Promise<number[]> {
  const tokens = tokenizeWords(text);
  if (tokens.length === 0) return embedQuery(text);
  const [idfEntries, meta] = await Promise.all([
    ctx.runQuery(internal.embeddingBackfill._getIdfForTokens, { tokens }),
    ctx.runQuery(internal.embeddingBackfill._getEmbeddingMeta, {}),
  ]);
  const idfMap = new Map<string, number>(idfEntries.map((e) => [e.token, e.idf]));
  return embedQuery(text, {
    idfForToken: (t: string) => idfMap.get(t),
    defaultIdf: meta?.avgIdf,
  });
}

export const _getProductsBatch = internalQuery({
  args: {
    category: v.optional(v.string()),
    cursor: v.optional(v.string()),
    batchSize: v.number(),
  },
  handler: async (ctx, args) => {
    const batchSize = Math.min(args.batchSize, 500);

    // P1 : vraie pagination par curseur (avant : take() ignorait le curseur,
    // la recherche ne voyait que le premier batch).
    const baseQuery =
      args.category && args.category.trim()
        ? ctx.db.query("products").withIndex("category", (q) => q.eq("category", args.category!))
        : ctx.db.query("products");

    const result = await baseQuery.paginate({
      cursor: args.cursor ?? null,
      numItems: batchSize,
    });

    return {
      products: result.page.map((p) => ({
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
      })),
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

/**
 * Search products with filters, scoring, and supplier matching
 */
/**
 * P1 : rappel par index de recherche plein-texte (nom) — fusionné au scan
 * par mots-clés dans les actions natives (union dédupliquée, avant scoring).
 */
/**
 * P1 : chargement des produits par IDs (résultats vectoriels) — mêmes champs
 * que _getProductsBatch, sans l'embedding (payload allégé).
 */
export const _getProductsByIds = internalQuery({
  args: { ids: v.array(v.id("products")) },
  handler: async (ctx, args) => {
    const docs = await Promise.all(args.ids.map((id) => ctx.db.get(id)));
    return docs
      .filter((d): d is NonNullable<typeof d> => d !== null)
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

export const _searchProductsByName = internalQuery({
  args: {
    q: v.string(),
    category: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 200, 500);
    const hits = await ctx.db
      .query("products")
      .withSearchIndex("searchByName", (q) => {
        let builder = q.search("name", args.q);
        if (args.category) builder = builder.eq("category", args.category);
        return builder.eq("isSearchable", true);
      })
      .take(limit);
    return hits.map((p) => ({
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

export const _searchSuppliersByName = internalQuery({
  args: {
    q: v.string(),
    category: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 200, 500);
    const hits = await ctx.db
      .query("suppliers")
      .withSearchIndex("searchByBusinessName", (q) => {
        let builder = q.search("business_name", args.q).eq("approved", true);
        if (args.category) builder = builder.eq("category", args.category);
        return builder;
      })
      .take(limit);
    return hits.map((s) => ({
      _id: s._id,
      business_name: s.business_name,
      description: s.description,
      category: s.category,
      email: s.email,
      phone: s.phone,
      address: s.address,
      city: s.city,
      state: s.state,
      location: s.location,
      website: s.website,
      rating: s.rating,
      reviews_count: s.reviews_count,
      verified: s.verified,
      approved: s.approved,
      featured: s.featured,
      logo_url: s.logo_url,
      image: s.image,
      latitude: s.latitude,
      longitude: s.longitude,
      created_at: s.created_at,
    }));
  },
});

export const searchProductsNative = action({
  args: {
    q: v.optional(v.string()),
    category: v.optional(v.string()),
    location: v.optional(v.string()), // city or state filter
    minPrice: v.optional(v.number()),
    maxPrice: v.optional(v.number()),
    inStock: v.optional(v.boolean()),
    verifiedSupplier: v.optional(v.boolean()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
    sortBy: v.optional(v.union(
      v.literal("relevance"),
      v.literal("price_asc"),
      v.literal("price_desc"),
      v.literal("newest"),
      v.literal("rating")
    )),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 20, 100);
    const offset = args.offset ?? 0;
    const sortBy = args.sortBy || "relevance";
    const searchQuery = args.q?.trim() || "";
    const keywords = extractSearchKeywords(searchQuery);
    const primaryKeywords = extractPrimaryKeywords(searchQuery);
    const hasQuery = searchQuery.length > 0;

    // Fetch products in batches (P1 : boucle par curseur, avant un seul
    // take(500) effectif tronquait le corpus)
    const BATCH_SIZE = 1000;
    const rawProducts: any[] = [];
    let productsCursor: string | undefined = undefined;
    for (let page = 0; page < 20; page++) {
      const batch = await ctx.runQuery(
        internal.searchNative._getProductsBatch,
        { category: args.category, batchSize: BATCH_SIZE, cursor: productsCursor }
      );
      rawProducts.push(...batch.products);
      if (batch.isDone) break;
      productsCursor = batch.continueCursor;
    }

    // P1 : fusion du rappel index plein-texte (nom) au corpus scanné
    if (hasQuery) {
      try {
        const indexHits = await ctx.runQuery(
          internal.searchNative._searchProductsByName,
          { q: searchQuery, category: args.category }
        );
        const seen = new Set(rawProducts.map((p: any) => String(p._id)));
        for (const hit of indexHits) {
          if (!seen.has(String(hit._id))) rawProducts.push(hit);
        }
      } catch (indexError) {
        console.error("searchByName index query failed:", indexError);
      }
    }

    // P1 : rappel vectoriel (embeddings locaux) fusionné au corpus ; les
    // scores de similarité sont conservés pour bonifier le score lexical.
    const productVectorScores = new Map<string, number>();
    if (hasQuery) {
      try {
        const vector = await embedQueryWithIdf(ctx, searchQuery);
        if (vector.some((v) => v !== 0)) {
          const hits = await ctx.vectorSearch("products", "searchByEmbedding", {
            vector,
            limit: 100,
            filter: (q: any) =>
              args.category
                ? q.and(q.eq("category", args.category), q.eq("isSearchable", true))
                : q.eq("isSearchable", true),
          });
          for (const hit of hits) productVectorScores.set(String(hit._id), hit._score);
          if (hits.length > 0) {
            const docs = await ctx.runQuery(internal.searchNative._getProductsByIds, {
              ids: hits.map((h) => h._id),
            });
            const seen = new Set(rawProducts.map((p: any) => String(p._id)));
            for (const d of docs) {
              if (!seen.has(String(d._id))) rawProducts.push(d);
            }
          }
        }
      } catch (vectorError) {
        console.error("product vector search failed:", vectorError);
      }
    }

    type ScoredProduct = {
      _id: string;
      name: string;
      description?: string;
      shortDescription?: string;
      price: number;
      stock: number;
      status: string;
      category?: string;
      keywords?: string[];
      images?: string[];
      supplierId: string;
      isSearchable?: boolean;
      created_at: string;
      _score: number;
      _supplier?: any;
    };

    let scored: ScoredProduct[] = rawProducts.map(p => ({ ...p, _score: 0, _supplier: null }));

    // Apply text search and calculate scores (P1 : + boost vectoriel)
    if (hasQuery) {
      scored = scored.filter(p => {
        const lexical = calculateTextScore(searchQuery, keywords, {
          name: p.name,
          description: p.description,
          keywords: p.keywords,
          category: p.category,
        }, primaryKeywords);
        const vs = productVectorScores.get(String(p._id)) ?? 0;
        p._score = lexical + Math.max(0, vs - 0.15) * 25;
        return lexical > 0 || vs >= 0.45;
      });
    } else {
      // No query = give base score for sorting
      scored.forEach(p => p._score = 1);
    }

    // Apply filters
    scored = scored.filter(p => {
      if (args.minPrice !== undefined && p.price < args.minPrice) return false;
      if (args.maxPrice !== undefined && p.price > args.maxPrice) return false;
      if (args.inStock && p.stock <= 0) return false;
      if (p.status !== "active" && p.isSearchable !== true) return false;
      return true;
    });

    // Fetch suppliers for products
    const supplierIds = [...new Set(scored.map(p => p.supplierId))];
    const suppliersMap = new Map<string, any>();
    
    for (const supplierId of supplierIds) {
      try {
        const supplier = await ctx.runQuery(
          internal.suppliers._getSupplierByIdInternal,
          { id: supplierId as any }
        );
        if (supplier) {
          suppliersMap.set(supplierId, supplier);
        }
      } catch {
        // Skip if supplier not found
      }
    }

    // Attach suppliers and apply location filter
    scored = scored
      .map(p => {
        p._supplier = suppliersMap.get(p.supplierId) || null;
        return p;
      })
      .filter(p => {
        if (!args.location) return true;
        const loc = args.location.toLowerCase();
        const s = p._supplier;
        if (!s) return false;
        return (
          s.city?.toLowerCase().includes(loc) ||
          s.state?.toLowerCase().includes(loc) ||
          s.location?.toLowerCase().includes(loc)
        );
      })
      .filter(p => {
        if (!args.verifiedSupplier) return true;
        return p._supplier?.verified && p._supplier?.approved;
      });

    // Apply sorting
    scored.sort((a, b) => {
      switch (sortBy) {
        case "price_asc":
          return a.price - b.price;
        case "price_desc":
          return b.price - a.price;
        case "newest":
          return (b.created_at || "").localeCompare(a.created_at || "");
        case "rating":
          return (b._supplier?.rating || 0) - (a._supplier?.rating || 0);
        case "relevance":
        default:
          const scoreDiff = b._score - a._score;
          if (scoreDiff !== 0) return scoreDiff;
          return (b._supplier?.rating || 0) - (a._supplier?.rating || 0);
      }
    });

    const total = scored.length;
    const page = scored.slice(offset, offset + limit).map(p => {
      const { _score, _supplier, ...productData } = p;
      return {
        ...productData,
        supplier: _supplier ? {
          id: _supplier._id,
          name: _supplier.business_name,
          rating: _supplier.rating,
          reviews_count: _supplier.reviews_count,
          verified: _supplier.verified,
          approved: _supplier.approved,
          city: _supplier.city,
          state: _supplier.state,
          location: _supplier.location,
          logo: _supplier.logo_url,
        } : null,
        relevanceScore: _score,
      };
    });

    return {
      products: page,
      total,
      hasMore: total > offset + limit,
      query: searchQuery,
    };
  },
});

// ==========================================
// SUPPLIER SEARCH
// ==========================================

/**
 * Internal: Get suppliers batch for search
 */
export const _getSuppliersBatch = internalQuery({
  args: {
    category: v.optional(v.string()),
    cursor: v.optional(v.string()),
    batchSize: v.number(),
  },
  handler: async (ctx, args) => {
    const batchSize = Math.min(args.batchSize, 500);

    // P1 : vraie pagination par curseur (avant : take() ignorait le curseur).
    const baseQuery =
      args.category && args.category.trim()
        ? ctx.db.query("suppliers").withIndex("approved_category", (q) =>
            q.eq("approved", true).eq("category", args.category!)
          )
        : ctx.db.query("suppliers").withIndex("approved", (q) => q.eq("approved", true));

    const result = await baseQuery.paginate({
      cursor: args.cursor ?? null,
      numItems: batchSize,
    });

    return {
      suppliers: result.page.map(s => ({
      _id: s._id,
      business_name: s.business_name,
      description: s.description,
      category: s.category,
      email: s.email,
      phone: s.phone,
      address: s.address,
      city: s.city,
      state: s.state,
      location: s.location,
      website: s.website,
      rating: s.rating,
      reviews_count: s.reviews_count,
      verified: s.verified,
      approved: s.approved,
      featured: s.featured,
      logo_url: s.logo_url,
      image: s.image,
      latitude: s.latitude,
      longitude: s.longitude,
      created_at: s.created_at,
      })),
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

/**
 * Search suppliers with filters and scoring
 */
export const searchSuppliersNative = action({
  args: {
    q: v.optional(v.string()),
    category: v.optional(v.string()),
    location: v.optional(v.string()),
    verified: v.optional(v.boolean()),
    featured: v.optional(v.boolean()),
    minRating: v.optional(v.number()),
    businessType: v.optional(v.string()), // 'products' | 'services'
    // P1 (unification) : coordonnées pour tri distance + filtre rayon (hérités de suppliers.searchSuppliers)
    lat: v.optional(v.float64()),
    lng: v.optional(v.float64()),
    radiusKm: v.optional(v.float64()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
    sortBy: v.optional(v.union(
      v.literal("relevance"),
      v.literal("rating"),
      v.literal("reviews"),
      v.literal("newest"),
      v.literal("name_asc"),
      v.literal("name_desc"),
      v.literal("distance")
    )),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 20, 100);
    const offset = args.offset ?? 0;
    const sortBy = args.sortBy || "relevance";
    const searchQuery = args.q?.trim() || "";
    const keywords = extractSearchKeywords(searchQuery);
    const primaryKeywords = extractPrimaryKeywords(searchQuery);
    const hasQuery = searchQuery.length > 0;

    // Fetch suppliers (P1 : boucle par curseur, cf. _getProductsBatch)
    const BATCH_SIZE = 1000;
    const rawSuppliers: any[] = [];
    let suppliersCursor: string | undefined = undefined;
    for (let page = 0; page < 20; page++) {
      const batch = await ctx.runQuery(
        internal.searchNative._getSuppliersBatch,
        { category: args.category, batchSize: BATCH_SIZE, cursor: suppliersCursor }
      );
      rawSuppliers.push(...batch.suppliers);
      if (batch.isDone) break;
      suppliersCursor = batch.continueCursor;
    }

    // P1 : fusion du rappel index plein-texte (nom d'entreprise)
    if (hasQuery) {
      try {
        const indexHits = await ctx.runQuery(
          internal.searchNative._searchSuppliersByName,
          { q: searchQuery, category: args.category }
        );
        const seen = new Set(rawSuppliers.map((s: any) => String(s._id)));
        for (const hit of indexHits) {
          if (!seen.has(String(hit._id))) rawSuppliers.push(hit);
        }
      } catch (indexError) {
        console.error("searchByBusinessName index query failed:", indexError);
      }
    }

    // P1 : rappel vectoriel fournisseurs fusionné (scores conservés pour boost)
    const supplierVectorScores = new Map<string, number>();
    if (hasQuery) {
      try {
        const vector = await embedQueryWithIdf(ctx, searchQuery);
        if (vector.some((v) => v !== 0)) {
          const hits = await ctx.vectorSearch("suppliers", "searchByEmbedding", {
            vector,
            limit: 100,
            filter: (q: any) =>
              args.category
                ? q.and(q.eq("category", args.category), q.eq("approved", true))
                : q.eq("approved", true),
          });
          for (const hit of hits) supplierVectorScores.set(String(hit._id), hit._score);
          if (hits.length > 0) {
            const docs = await ctx.runQuery(internal.suppliers._getSuppliersByIds, {
              ids: hits.map((h) => h._id),
            });
            const seen = new Set(rawSuppliers.map((s: any) => String(s._id)));
            for (const d of docs as any[]) {
              if (seen.has(String(d._id))) continue;
              const { embedding: _emb, ...rest } = d;
              rawSuppliers.push(rest);
            }
          }
        }
      } catch (vectorError) {
        console.error("supplier vector search failed:", vectorError);
      }
    }

    type ScoredSupplier = {
      _id: string;
      business_name: string;
      description?: string;
      category: string;
      email: string;
      phone?: string;
      address?: string;
      city: string;
      state: string;
      location?: string;
      website?: string;
      rating?: number;
      reviews_count?: number;
      verified: boolean;
      approved: boolean;
      featured: boolean;
      logo_url?: string;
      image?: string;
      latitude?: number;
      longitude?: number;
      created_at: string;
      _score: number;
      distance?: number;
    };

    let scored: ScoredSupplier[] = rawSuppliers.map(s => ({ ...s, _score: 0 }));

    // Calculate relevance scores
    if (hasQuery) {
      scored = scored.filter(s => {
        let score = 0;
        const fullQuery = normalizeSearchText(searchQuery);
        const name = normalizeSearchText(s.business_name || "");
        const nameTokenList = name.split(" ").filter(Boolean);
        const descTokens = new Set(normalizeSearchText(s.description || "").split(" ").filter(Boolean));
        const categoryTokens = new Set(normalizeSearchText(s.category || "").split(" ").filter(Boolean));
        const cityTokens = new Set(normalizeSearchText(s.city || "").split(" ").filter(Boolean));
        const stateTokens = new Set(normalizeSearchText(s.state || "").split(" ").filter(Boolean));

        // Phrase exacte dans le nom (bornes de mots) ; bonus partiel multi-mots
        // uniquement (2026-12-28 : mono-mot « robe » ne doit pas matcher « Robert »)
        if (fullQuery && ` ${name} `.includes(` ${fullQuery} `)) score += 50;
        else if (fullQuery && primaryKeywords.length > 1 && name.includes(fullQuery)) score += 25;

        const matchedPrimaries = new Set<string>();
        for (const kw of keywords) {
          if (kw.length < 2) continue;
          const factor = primaryKeywords.includes(kw) ? 1 : 0.75;
          let matched = false;
          const nameIdx = nameTokenList.indexOf(kw);
          if (nameIdx >= 0) {
            score += (nameIdx <= 2 ? 15 : nameIdx <= 5 ? 11 : 7) * factor;
            matched = true;
          } else if (kw.length >= 4 && nameTokenList.some((t) => t.startsWith(kw))) {
            score += 7 * factor;
            matched = true;
          }
          if (descTokens.has(kw)) { score += 8 * factor; matched = true; }
          if (categoryTokens.has(kw)) { score += 12 * factor; matched = true; }
          else if (kw.length >= 4 && [...categoryTokens].some((t) => t.startsWith(kw))) { score += 4 * factor; matched = true; }
          if (cityTokens.has(kw)) { score += 10 * factor; matched = true; }
          if (stateTokens.has(kw)) { score += 5 * factor; matched = true; }
          if (matched) {
            const canonical = synonymCanonical(kw) ?? kw;
            for (const p of primaryKeywords) {
              if (p === kw || synonymCanonical(p) === canonical) matchedPrimaries.add(p);
            }
          }
        }
        if (primaryKeywords.length > 1) {
          score *= 0.35 + 0.65 * (matchedPrimaries.size / primaryKeywords.length);
        }

        const vs = supplierVectorScores.get(String(s._id)) ?? 0;
        s._score = score + Math.max(0, vs - 0.15) * 25;
        return score > 0 || vs >= 0.45;
      });
    } else {
      scored.forEach(s => {
        s._score = 1;
        // Boost for verified/featured
        if (s.verified) s._score += 5;
        if (s.featured) s._score += 10;
      });
    }

    // Apply filters
    scored = scored.filter(s => {
      if (args.verified && !s.verified) return false;
      if (args.featured && !s.featured) return false;
      if (args.minRating && (s.rating || 0) < args.minRating) return false;
      if (args.location) {
        const loc = args.location.toLowerCase();
        const matches =
          s.city?.toLowerCase().includes(loc) ||
          s.state?.toLowerCase().includes(loc) ||
          s.location?.toLowerCase().includes(loc);
        if (!matches) return false;
      }
      return true;
    });

    // P1 (unification) : distance quand des coordonnées sont fournies
    if (args.lat !== undefined && args.lng !== undefined) {
      const radius = args.radiusKm ?? 50;
      scored = scored
        .map((s) => ({
          ...s,
          distance:
            s.latitude != null && s.longitude != null
              ? haversineKm(args.lat!, args.lng!, s.latitude, s.longitude)
              : Number.POSITIVE_INFINITY,
        }))
        .filter((s) => s.distance <= radius);
    }

    // Sorting
    scored.sort((a, b) => {
      switch (sortBy) {
        case "rating":
          return (b.rating || 0) - (a.rating || 0);
        case "reviews":
          return (b.reviews_count || 0) - (a.reviews_count || 0);
        case "newest":
          return (b.created_at || "").localeCompare(a.created_at || "");
        case "name_asc":
          return (a.business_name || "").localeCompare(b.business_name || "");
        case "name_desc":
          return (b.business_name || "").localeCompare(a.business_name || "");
        case "distance":
          return (a.distance ?? Number.POSITIVE_INFINITY) - (b.distance ?? Number.POSITIVE_INFINITY);
        case "relevance":
        default:
          const scoreDiff = b._score - a._score;
          if (scoreDiff !== 0) return scoreDiff;
          return (b.rating || 0) - (a.rating || 0);
      }
    });

    const total = scored.length;
    const page = scored.slice(offset, offset + limit).map(s => {
      const { _score, ...supplierData } = s;
      return {
        ...supplierData,
        relevanceScore: _score,
      };
    });

    return {
      suppliers: page,
      total,
      hasMore: total > offset + limit,
      query: searchQuery,
    };
  },
});

// ==========================================
// COMBINED SEARCH (Products + Suppliers)
// ==========================================

/**
 * Search both products and suppliers in one call
 */
export const combinedSearch = action({
  args: {
    q: v.string(),
    category: v.optional(v.string()),
    location: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 10, 20);
    const searchQuery = args.q.trim();
    
    if (!searchQuery) {
      return { products: [], suppliers: [], total: 0 };
    }

    // Run both searches in parallel
    const [productResults, supplierResults] = await Promise.all([
      ctx.runAction(internal.searchNative.searchProductsNative, {
        q: searchQuery,
        category: args.category,
        location: args.location,
        limit,
        offset: 0,
        sortBy: "relevance",
      }),
      ctx.runAction(internal.searchNative.searchSuppliersNative, {
        q: searchQuery,
        category: args.category,
        location: args.location,
        limit,
        offset: 0,
        sortBy: "relevance",
      }),
    ]);

    return {
      products: productResults.products,
      suppliers: supplierResults.suppliers,
      productTotal: productResults.total,
      supplierTotal: supplierResults.total,
      total: productResults.total + supplierResults.total,
    };
  },
});

// ==========================================
// SUGGESTIONS / AUTOCOMPLETE
// ==========================================

/**
 * Get search suggestions based on query prefix
 */
/**
 * P1 : catégories pour les suggestions (une action n'a pas ctx.db).
 */
export const _listCategories = internalQuery({
  args: {},
  handler: async (ctx) => await ctx.db.query("categories").take(500),
});

export const getSearchSuggestions = action({
  args: {
    q: v.string(),
    type: v.optional(v.union(v.literal("products"), v.literal("suppliers"), v.literal("all"))),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const query = args.q.trim().toLowerCase();
    const type = args.type || "all";
    const limit = Math.min(args.limit ?? 8, 20);
    
    if (!query || query.length < 2) {
      return { suggestions: [] };
    }

    const suggestions: { text: string; type: "product" | "supplier" | "category"; icon?: string }[] = [];

    // Search products for name matches
    if (type === "all" || type === "products") {
      const { products } = await ctx.runQuery(
        internal.searchNative._getProductsBatch,
        { batchSize: 200 }
      );
      
      const productMatches = products
        .filter(p => p.name?.toLowerCase().includes(query))
        .slice(0, limit)
        .map(p => ({
          text: p.name,
          type: "product" as const,
          icon: "ri-shopping-bag-line",
        }));
      
      suggestions.push(...productMatches);
    }

    // Search suppliers
    if (type === "all" || type === "suppliers") {
      const { suppliers } = await ctx.runQuery(
        internal.searchNative._getSuppliersBatch,
        { batchSize: 200 }
      );
      
      const supplierMatches = suppliers
        .filter(s => s.business_name?.toLowerCase().includes(query))
        .slice(0, limit)
        .map(s => ({
          text: s.business_name,
          type: "supplier" as const,
          icon: "ri-store-2-line",
        }));
      
      suggestions.push(...supplierMatches);
    }

    // Get matching categories (P1 : via internalQuery + filtre corrigé —
    // le `|| is_active` précédent retournait les 3 premières catégories
    // actives quelle que soit la requête)
    const categories = await ctx.runQuery(internal.searchNative._listCategories, {});
    const categoryMatches = categories
      .filter(c => c.name?.toLowerCase().includes(query) && c.is_active !== false)
      .slice(0, 3)
      .map(c => ({
        text: c.name,
        type: "category" as const,
        icon: c.icon || "ri-folder-line",
      }));
    
    suggestions.push(...categoryMatches);

    // Remove duplicates and limit
    const unique = suggestions.filter((item, index, arr) => 
      arr.findIndex(t => t.text.toLowerCase() === item.text.toLowerCase()) === index
    );

    return { suggestions: unique.slice(0, limit) };
  },
});
