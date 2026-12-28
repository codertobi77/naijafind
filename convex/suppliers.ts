import { query, mutation, action, internalQuery, internalAction } from "./_generated/server";
import { v } from "convex/values";
import { embedSupplierWithCorpusIdf } from "./embeddingBackfill";
import { getNimConfig, supplierSearchText } from "./embeddings";
import type { PaginationResult } from "convex/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";

// ==========================================
// INTELLIGENT SEARCH UTILITIES
// Inspired by Google and Alibaba search systems
// ==========================================

// Common stop words to filter out (English & French)
// Product type keywords for category inference
// NOTE: Keywords should be specific to avoid overlap between categories
// Mapping from inferred category keys to actual database category names
// This ensures "fan" → "electronics" pattern maps to "Électronique" in DB
export const getAllSuppliers = query({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    // Check if user is admin
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
      
    if (!user || !user.is_admin) {
      throw new Error("Accès refusé. Seuls les administrateurs peuvent effectuer cette action.");
    }
    // Limit to prevent bandwidth issues (default 100, max 500)
    const limit = Math.min(args.limit ?? 100, 500);
    const suppliers = await ctx.db
      .query("suppliers")
      .take(limit);
    
    return suppliers;
  }
});

// Query admin : lister toutes les galeries (imageGallery de chaque fournisseur)
export const listAllGalleriesAdmin = query({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    // Check if user is admin
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    const user = await ctx.db
      .query("users")
      .filter(q => q.eq(q.field("email"), identity.email))
      .first();
    if (!user || !user.is_admin) {
      throw new Error("Accès refusé. Seuls les administrateurs peuvent effectuer cette action.");
    }
    // Limit to prevent bandwidth issues (default 100, max 500)
    const limit = Math.min(args.limit ?? 100, 500);
    const suppliers = await ctx.db
      .query("suppliers")
      .take(limit);
    // Map to only return needed fields
    return suppliers.map(s => ({
      _id: s._id,
      business_name: s.business_name,
      imageGallery: s.imageGallery || [],
    }));
  }
});

export const getSupplierDetails = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const supplier = await ctx.db.get(id as any).catch(async () => {
      // fallback: try find by field id stored elsewhere
      const byFilter = await ctx.db.query("suppliers").filter(q => q.eq(q.field("_id"), id as any)).first();
      return byFilter ?? null;
    });

    const s = supplier ?? await ctx.db.get(id as any);
    if (!s) {
      return { supplier: null, reviews: [] };
    }

    const reviews = await ctx.db.query("reviews").withIndex("supplierId", (q) => q.eq("supplierId", s._id as unknown as string)).collect();
    return { supplier: s, reviews };
  }
});

export const updateSupplierProfile = mutation({
  args: {
    business_name: v.string(),
    email: v.string(),
    phone: v.optional(v.string()),
    description: v.optional(v.string()),
    category: v.string(),
    address: v.optional(v.string()),
    city: v.string(),
    state: v.string(),
    country: v.optional(v.string()),
    latitude: v.optional(v.float64()),
    longitude: v.optional(v.float64()),
    website: v.optional(v.string()),
    image: v.optional(v.string()),
    imageGallery: v.optional(v.array(v.string())),
    business_hours: v.optional(v.record(v.string(), v.string())),
    social_links: v.optional(v.record(v.string(), v.string())),
    business_type: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    const userId = identity.tokenIdentifier;
    // Application-level enforcement: Check for existing supplier profile for this user
    const supplier = await ctx.db.query("suppliers").withIndex("userId", (q) => q.eq("userId", userId)).first();
    if (!supplier) throw new Error("Profil fournisseur non trouvé");

    // Ensure we're not trying to change the userId (which should be immutable)
    if (supplier.userId !== userId) {
      throw new Error("Tentative de modification non autorisée du profil fournisseur");
    }

    // P1 : bornes de validation
    if (!args.business_name.trim() || args.business_name.length > 200) {
      throw new Error("Le nom de l'entreprise doit contenir entre 1 et 200 caractères");
    }
    if (!args.email.includes("@") || args.email.length > 254) {
      throw new Error("Adresse email invalide");
    }
    if (args.description && args.description.length > 5000) {
      throw new Error("La description est trop longue (5000 caractères maximum)");
    }

    // Default business hours if none provided
    const defaultBusinessHours = {
      monday: "08:00-18:00",
      tuesday: "08:00-18:00",
      wednesday: "08:00-18:00",
      thursday: "08:00-18:00",
      friday: "08:00-18:00",
      saturday: "09:00-17:00",
      sunday: "closed"
    };

    const businessHoursToSave = args.business_hours || supplier.business_hours || defaultBusinessHours;

    await ctx.db.patch(supplier._id, {
      embedding: await embedSupplierWithCorpusIdf(ctx, args),
      searchText: supplierSearchText(args),
      business_name: args.business_name,
      email: args.email,
      phone: args.phone,
      description: args.description,
      category: args.category,
      address: args.address,
      city: args.city,
      state: args.state,
      country: args.country,
      latitude: args.latitude,
      longitude: args.longitude,
      location: `${args.city}, ${args.state}`,
      website: args.website,
      image: args.image,
      imageGallery: args.imageGallery,
      business_hours: businessHoursToSave,
      social_links: args.social_links,
      business_type: args.business_type,
      updated_at: new Date().toISOString(),
    });

    if (getNimConfig(process.env as any)) {
      await ctx.scheduler.runAfter(0, internal.nimEmbeddings.embedSupplierSemantic, { supplierId: supplier._id });
    }

    return { success: true };
  }
});

/**
 * Internal query: Search suppliers with minimal fields for action processing
 * Returns only necessary fields to minimize bandwidth
 */
export const _searchSuppliersInternal = internalQuery({
  args: {
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 5000;
    const offset = args.offset ?? 0;
    
    // Get approved suppliers with minimal fields
    const suppliers = await ctx.db
      .query("suppliers")
      .withIndex("approved", (q) => q.eq("approved", true))
      .take(limit);
    
    // Return only necessary fields
    return suppliers.map(s => ({
      _id: s._id,
      business_name: s.business_name,
      description: s.description,
      category: s.category,
      city: s.city,
      state: s.state,
      location: s.location,
      rating: s.rating,
      reviews_count: s.reviews_count,
      verified: s.verified,
      featured: s.featured,
      approved: s.approved,
      image: s.image,
      logo_url: s.logo_url,
      latitude: s.latitude,
      longitude: s.longitude,
      phone: s.phone,
      email: s.email,
    }));
  },
});

/**
 * Internal query: Get suppliers by category using index
 * MEMORY OPTIMIZED: Uses category index for efficient filtering
 */
export const _getSuppliersByCategory = internalQuery({
  args: {
    category: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const category = args.category?.trim();
    if (!category) return [];

    const limit = Math.min(args.limit ?? 2000, 5000); // Increased max limit to 5000

    let suppliers = await ctx.db
      .query("suppliers")
      .withIndex("approved_category", (q) =>
        q.eq("approved", true).eq("category", category)
      )
      .take(limit);

    if (suppliers.length === 0) {
      const categoryLower = category.toLowerCase();
      const allSuppliers = await ctx.db
        .query("suppliers")
        .withIndex("approved", (q) => q.eq("approved", true))
        .take(limit * 2);

      suppliers = allSuppliers
        .filter((s) => {
          const supplierCategory = s.category?.toLowerCase().trim();
          if (!supplierCategory) return false;

          return (
            supplierCategory === categoryLower ||
            supplierCategory.includes(categoryLower) ||
            categoryLower.includes(supplierCategory)
          );
        })
        .slice(0, limit);
    }

    return suppliers.map((s) => ({
      _id: s._id,
      business_name: s.business_name,
      description: s.description,
      category: s.category,
      city: s.city,
      state: s.state,
      location: s.location,
      rating: s.rating,
      reviews_count: s.reviews_count,
      verified: s.verified,
      featured: s.featured,
      approved: s.approved,
      image: s.image,
      logo_url: s.logo_url,
      latitude: s.latitude,
      longitude: s.longitude,
      phone: s.phone,
      email: s.email,
    }));
  }
});

/**
 * Internal query: Get all unique supplier categories from approved suppliers
 * MEMORY OPTIMIZED: Aggregates categories efficiently
 */
export const _getAllSupplierCategories = internalQuery({
  args: {},
  handler: async (ctx) => {
    // Get all approved suppliers and extract unique categories
    const suppliers = await ctx.db
      .query("suppliers")
      .withIndex("approved", (q) => q.eq("approved", true))
      .take(5000);
    
    // Extract unique non-empty categories
    const categories = new Set<string>();
    for (const s of suppliers) {
      if (s.category && s.category.trim().length > 0) {
        categories.add(s.category.trim());
      }
    }
    
    return Array.from(categories);
  },
});

/**
 * Internal query: Get approved suppliers paginated
 * MEMORY OPTIMIZED: Uses pagination to limit memory usage
 */
export const _getSuppliersPaginated = internalQuery({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 500, 500);
    const cursor = args.cursor;
    
    const result = await ctx.db
      .query("suppliers")
      .withIndex("approved", (q) => q.eq("approved", true))
      .paginate({ cursor, numItems: limit });
    
    // Map to minimal fields
    const page = result.page.map(s => ({
      _id: s._id,
      business_name: s.business_name,
      description: s.description,
      category: s.category,
      city: s.city,
      state: s.state,
      location: s.location,
      rating: s.rating,
      reviews_count: s.reviews_count,
      verified: s.verified,
      featured: s.featured,
      approved: s.approved,
      image: s.image,
      logo_url: s.logo_url,
      latitude: s.latitude,
      longitude: s.longitude,
      phone: s.phone,
      email: s.email,
    }));
    
    return {
      page,
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

/**
 * P1 (unification 2026-12-20) : ce point d'entrée historique délègue au
 * canonique searchNative.searchSuppliersNative (étendu distance/nom desc),
 * puis réhydrate les documents fournisseur complets — signature (limit/
 * offset int64, sortBy libre) et forme de retour ({ suppliers, total },
 * docs complets + distance/relevanceScore) inchangées pour les appelants
 * frontend (page Recherche, fournisseurs similaires).
 * Écart documenté : l'ancien scoring par détection de catégories cibles et
 * matching par produits-clés est remplacé par le scoring canonique
 * (mots-clés nom/description/catégorie/ville + rappel index sur le nom).
 */
export const _getSupplierByIdInternal = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    try {
      return await ctx.db.get(args.id as Id<"suppliers">);
    } catch {
      return null;
    }
  },
});

export const _getSuppliersByIds = internalQuery({
  args: { ids: v.array(v.id("suppliers")) },
  handler: async (ctx, args) => {
    const docs = await Promise.all(args.ids.map((id) => ctx.db.get(id)));
    return docs.filter((d) => d !== null);
  },
});

export const searchSuppliers = action({
  args: {
    q: v.optional(v.string()),
    category: v.optional(v.string()),
    location: v.optional(v.string()),
    lat: v.optional(v.float64()),
    lng: v.optional(v.float64()),
    radiusKm: v.optional(v.float64()),
    minRating: v.optional(v.float64()),
    verified: v.optional(v.boolean()),
    limit: v.optional(v.int64()),
    offset: v.optional(v.int64()),
    sortBy: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const sortBy = args.sortBy || "relevance";
    const nativeSortBy: "relevance" | "rating" | "reviews" | "newest" | "name_asc" | "name_desc" | "distance" =
      sortBy === "alpha_asc" ? "name_asc" :
      sortBy === "alpha_desc" ? "name_desc" :
      sortBy === "distance" ? "distance" :
      sortBy === "rating" ? "rating" :
      sortBy === "reviews" ? "reviews" :
      sortBy === "newest" ? "newest" :
      "relevance";

    const native = await ctx.runAction(internal.searchNative.searchSuppliersNative, {
      q: args.q,
      category: args.category,
      location: args.location,
      verified: args.verified,
      minRating: args.minRating,
      lat: args.lat,
      lng: args.lng,
      radiusKm: args.radiusKm,
      limit: Number(args.limit ?? 20),
      offset: Number(args.offset ?? 0),
      sortBy: nativeSortBy,
    });

    const ids = (native.suppliers as any[]).map((s) => s._id);
    const docs = ids.length > 0
      ? await ctx.runQuery(internal.suppliers._getSuppliersByIds, { ids })
      : [];
    const byId = new Map(docs.map((d: any) => [String(d._id), d]));

    const suppliers = (native.suppliers as any[]).map((s) => {
      const full = byId.get(String(s._id));
      if (!full) return s;
      const { embedding: _emb, semanticEmbedding: _sem, ...fullDoc } = full;
      return {
        ...fullDoc,
        ...(s.distance !== undefined ? { distance: s.distance } : {}),
        relevanceScore: s.relevanceScore,
      };
    });

    return { suppliers, total: native.total };
  },
});

export const claimSupplier = mutation({
  args: {
    supplierId: v.id("suppliers"),
    userEmail: v.string(),
    claimedAt: v.string(),
    claimType: v.optional(v.union(v.literal("email_verified"), v.literal("manual_review"))),
    justification: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Get current user
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    
    // Find the user in our database
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
    
    if (!user) {
      throw new Error("Utilisateur non trouvé");
    }
    
    // Get the supplier
    const supplier = await ctx.db.get(args.supplierId);
    
    if (!supplier) {
      throw new Error("Fournisseur non trouvé");
    }
    
    // Check if supplier is already claimed (P1 : cohérence d'identité —
    // userId peut valoir l'_id du doc users OU le tokenIdentifier selon
    // l'origine du fournisseur ; on accepte les deux formes pour soi-même)
    const isMine =
      supplier.userId === user._id ||
      supplier.userId === identity.tokenIdentifier;
    if (supplier.userId && !isMine) {
      throw new Error("Cette entreprise a déjà été réclamée");
    }

    // P1 : preuve d'email RÉELLE (avant : calculée puis jetée via `void`).
    // Par défaut (email_verified), l'email du compte Clerk doit correspondre
    // à celui de l'entreprise. manual_review reste le chemin de vérification
    // admin sans correspondance — la demande reste pending jusqu'à décision.
    const claimType = args.claimType || "email_verified";
    const supplierEmail = (supplier.email || "").toLowerCase();
    const identityEmail = (identity.email || "").toLowerCase();
    if (
      claimType === "email_verified" &&
      (!identityEmail || supplierEmail !== identityEmail)
    ) {
      throw new Error("L'email de votre compte ne correspond pas à l'email de l'entreprise");
    }

    // Pas de double demande en attente pour la même entreprise
    const pendingClaim = await ctx.db
      .query("supplierClaims")
      .withIndex("supplierId", (q) => q.eq("supplierId", args.supplierId))
      .filter((q) => q.eq(q.field("status"), "pending"))
      .first();
    if (pendingClaim) {
      throw new Error("Une demande de réclamation est déjà en cours pour cette entreprise");
    }
    
    // Create a claim record
    const claimId = await ctx.db.insert("supplierClaims", {
      supplierId: args.supplierId,
      userId: user._id,
      userEmail: identity.email || args.userEmail,
      supplierEmail: supplier.email || "",
      status: "pending", // pending, approved, rejected
      // P1 : horodatage serveur (args.claimedAt client ignoré, conservé pour compat)
      claimedAt: new Date().toISOString(),
      verifiedAt: undefined,
      verifiedBy: undefined,
      notes: args.justification || "",
      claimType,
    });
    
    // Update supplier with pending claim status
    await ctx.db.patch(args.supplierId, {
      claimStatus: "pending",
      claimId: claimId,
    });
    
    return { 
      success: true, 
      claimId,
      message: "Demande de réclamation soumise avec succès" 
    };
  }
});

// Admin: Get filtered suppliers using indexes
export const getFilteredSuppliers = query({
  args: {
    approved: v.optional(v.boolean()),
    featured: v.optional(v.boolean()),
    category: v.optional(v.string()),
    searchQuery: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    // Check if user is admin
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
      
    if (!user || !user.is_admin) {
      throw new Error("Accès refusé. Seuls les administrateurs peuvent effectuer cette action.");
    }

    const limit = Math.min(args.limit ?? 500, 500);
    let suppliers: any[] = [];

    // Use index-based filtering when possible
    if (args.approved !== undefined && args.featured !== undefined) {
      // When both approved and featured are specified, use approved index first
      // then filter by featured
      const byApproved = await ctx.db
        .query("suppliers")
        .withIndex("approved", (q) => q.eq("approved", args.approved as boolean))
        .take(limit);
      suppliers = byApproved.filter(s => s.featured === args.featured);
    } else if (args.approved !== undefined) {
      // Use approved index
      suppliers = await ctx.db
        .query("suppliers")
        .withIndex("approved", (q) => q.eq("approved", args.approved as boolean))
        .take(limit);
    } else if (args.featured !== undefined) {
      // Use featured index
      suppliers = await ctx.db
        .query("suppliers")
        .withIndex("featured", (q) => q.eq("featured", args.featured as boolean))
        .take(limit);
    } else {
      // No index filter, fetch all
      suppliers = await ctx.db
        .query("suppliers")
        .take(limit);
    }

    // Apply category filter in memory if specified
    if (args.category) {
      suppliers = suppliers.filter(s => s.category === args.category);
    }

    // Apply search filter in memory if specified
    if (args.searchQuery && args.searchQuery.trim()) {
      const q = args.searchQuery.toLowerCase().trim();
      suppliers = suppliers.filter(s => 
        s.business_name?.toLowerCase().includes(q) ||
        s.email?.toLowerCase().includes(q) ||
        s.city?.toLowerCase().includes(q) ||
        s.state?.toLowerCase().includes(q)
      );
    }

    return suppliers;
  },
});

// Admin: Get all suppliers with pagination (no limit)
export const getAllSuppliersPaginated = query({
  args: {
    paginationOpts: v.object({
      cursor: v.union(v.null(), v.optional(v.string())),
      id: v.optional(v.number()),
      numItems: v.number(),
    }),
    approved: v.optional(v.boolean()),
    featured: v.optional(v.boolean()),
    category: v.optional(v.string()),
    searchQuery: v.optional(v.string()),
    sortBy: v.optional(v.string()), // 'name', 'created_at', 'category'
    sortOrder: v.optional(v.string()), // 'asc', 'desc'
  },
  handler: async (ctx, args): Promise<PaginationResult<Doc<"suppliers">>> => {
    // Identité pas encore prête (course au chargement du dashboard) : page
    // vide — la souscription repart dès que l'authentification Clerk arrive.
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { page: [], continueCursor: "", isDone: true };
    }

    // Check if user is admin
    
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
      
    if (!user || !user.is_admin) {
      throw new Error("Accès refusé. Seuls les administrateurs peuvent effectuer cette action.");
    }

    const numItems = Math.min(args.paginationOpts.numItems, 500);
    const cursor = args.paginationOpts.cursor || undefined;
    const sortBy = args.sortBy || 'created_at';
    const sortOrder = args.sortOrder || 'desc';

    // If filters are applied, use index queries (no pagination cursor support for filtered results)
    if (args.approved !== undefined || args.featured !== undefined || args.category || args.searchQuery) {
      let suppliers: any[] = [];
      const limit = 2000; // Higher limit for filtered results

      // Use index-based filtering when possible
      if (args.approved !== undefined && args.featured !== undefined) {
        const byApproved = await ctx.db
          .query("suppliers")
          .withIndex("approved", (q) => q.eq("approved", args.approved as boolean))
          .take(limit);
        suppliers = byApproved.filter(s => s.featured === args.featured);
      } else if (args.approved !== undefined) {
        suppliers = await ctx.db
          .query("suppliers")
          .withIndex("approved", (q) => q.eq("approved", args.approved as boolean))
          .take(limit);
      } else if (args.featured !== undefined) {
        suppliers = await ctx.db
          .query("suppliers")
          .withIndex("featured", (q) => q.eq("featured", args.featured as boolean))
          .take(limit);
      } else if (args.category) {
        // Use category index
        suppliers = await ctx.db
          .query("suppliers")
          .withIndex("category", (q) => q.eq("category", args.category as string))
          .take(limit);
      } else {
        suppliers = await ctx.db
          .query("suppliers")
          .take(limit);
      }

      // Apply category filter in memory if specified (and not already filtered by index)
      if (args.category && !args.approved && !args.featured) {
        const categoryLower = args.category.toLowerCase().trim();
        suppliers = suppliers.filter(s => 
          s.category?.toLowerCase().trim() === categoryLower
        );
      }

      // Apply search filter in memory if specified
      if (args.searchQuery && args.searchQuery.trim()) {
        const q = args.searchQuery.toLowerCase().trim();
        suppliers = suppliers.filter(s => 
          s.business_name?.toLowerCase().includes(q) ||
          s.email?.toLowerCase().includes(q) ||
          s.city?.toLowerCase().includes(q) ||
          s.state?.toLowerCase().includes(q)
        );
      }

      // Apply sorting
      suppliers.sort((a, b) => {
        let comparison = 0;
        switch (sortBy) {
          case 'name':
            comparison = (a.business_name || '').localeCompare(b.business_name || '');
            break;
          case 'category':
            comparison = (a.category || '').localeCompare(b.category || '');
            break;
          case 'city':
            comparison = (a.city || '').localeCompare(b.city || '');
            break;
          case 'created_at':
          default:
            comparison = (a.created_at || '').localeCompare(b.created_at || '');
            break;
        }
        return sortOrder === 'asc' ? comparison : -comparison;
      });

      // Return in paginated format
      return {
        page: suppliers,
        continueCursor: "", // No pagination for filtered results
        isDone: true,
      };
    }

    // No filters - use paginate for efficient fetching of all suppliers
    const result = await ctx.db
      .query("suppliers")
      .paginate({ cursor, numItems });

    // Apply sorting to paginated results
    if (sortBy !== 'created_at' || sortOrder !== 'desc') {
      result.page.sort((a: any, b: any) => {
        let comparison = 0;
        switch (sortBy) {
          case 'name':
            comparison = (a.business_name || '').localeCompare(b.business_name || '');
            break;
          case 'category':
            comparison = (a.category || '').localeCompare(b.category || '');
            break;
          case 'city':
            comparison = (a.city || '').localeCompare(b.city || '');
            break;
          case 'created_at':
          default:
            comparison = (a.created_at || '').localeCompare(b.created_at || '');
            break;
        }
        return sortOrder === 'asc' ? comparison : -comparison;
      });
    }

    return result;
  },
});

// Admin: Get all pending supplier claims
export const getPendingClaims = query({
  args: {},
  handler: async (ctx) => {
    // Check if user is admin
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
      
    if (!user || !user.is_admin) {
      throw new Error("Accès refusé. Seuls les administrateurs peuvent effectuer cette action.");
    }
    
    // Get all pending claims
    const claims = await ctx.db
      .query("supplierClaims")
      .withIndex("status", (q) => q.eq("status", "pending"))
      .collect();
    
    // Get supplier details for each claim
    const claimsWithDetails = await Promise.all(
      claims.map(async (claim) => {
        const supplier = await ctx.db.get(claim.supplierId);
          
        const claimant = await ctx.db.get(claim.userId as Id<"users">);
          
        return {
          ...claim,
          supplier: supplier ? {
            _id: supplier._id,
            business_name: supplier.business_name,
            email: supplier.email,
            phone: supplier.phone,
            city: supplier.city,
            state: supplier.state,
          } : null,
          claimant: claimant ? {
            _id: claimant._id,
            email: claimant.email,
            firstName: claimant.firstName,
            lastName: claimant.lastName,
          } : null,
        };
      })
    );
    
    return claimsWithDetails;
  }
});

// Admin: Approve a supplier claim
export const approveClaim = mutation({
  args: {
    claimId: v.id("supplierClaims"),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Check if user is admin
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    
    const admin = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
      
    if (!admin || !admin.is_admin) {
      throw new Error("Accès refusé. Seuls les administrateurs peuvent effectuer cette action.");
    }
    
    // Get the claim
    const claim = await ctx.db.get(args.claimId);
      
    if (!claim) {
      throw new Error("Demande de réclamation non trouvée");
    }
    
    if (claim.status !== "pending") {
      throw new Error("Cette demande a déjà été traitée");
    }
    
    // Update claim status
    await ctx.db.patch(args.claimId, {
      status: "approved",
      verifiedAt: new Date().toISOString(),
      verifiedBy: admin._id,
      notes: args.notes || "",
    });
    
    // Update supplier: assign to the claiming user.
    // P1 : on assigne le tokenIdentifier du propriétaire (les lookups
    // "mes fournisseurs" utilisent tokenIdentifier) — claim.userId stocke
    // l'_id du doc users, d'où la résolution ici. Sans cela, le propriétaire
    // légitime perdait l'accès à sa fiche après approbation.
    const claimUser = (await ctx.db.get(claim.userId as any)) as any;
    const ownerUserId = claimUser?.tokenIdentifier || claim.userId;
    await ctx.db.patch(claim.supplierId, {
      userId: ownerUserId,
      claimStatus: "approved",
      claimId: args.claimId,
      verified: true,
      approved: true,
      updated_at: new Date().toISOString(),
    });
    
    return { 
      success: true, 
      message: "Demande de réclamation approuvée avec succès" 
    };
  }
});

// Admin: Reject a supplier claim
export const rejectClaim = mutation({
  args: {
    claimId: v.id("supplierClaims"),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Check if user is admin
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    
    const admin = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
      
    if (!admin || !admin.is_admin) {
      throw new Error("Accès refusé. Seuls les administrateurs peuvent effectuer cette action.");
    }
    
    // Get the claim
    const claim = await ctx.db.get(args.claimId);
      
    if (!claim) {
      throw new Error("Demande de réclamation non trouvée");
    }
    
    if (claim.status !== "pending") {
      throw new Error("Cette demande a déjà été traitée");
    }
    
    // Update claim status
    await ctx.db.patch(args.claimId, {
      status: "rejected",
      verifiedAt: new Date().toISOString(),
      verifiedBy: admin._id,
      notes: args.notes || "",
    });
    
    // Update supplier: reset claim status
    await ctx.db.patch(claim.supplierId, {
      claimStatus: undefined,
      claimId: undefined,
      updated_at: new Date().toISOString(),
    });
    
    return { 
      success: true, 
      message: "Demande de réclamation refusée" 
    };
  }
});

// ==========================================
// REMOVE DUPLICATE SUPPLIERS
// ==========================================

/**
 * Action pour supprimer automatiquement tous les doublons de suppliers
 * (même nom d'entreprise, différents emails ou contacts)
 * Garde le supplier le plus complet (verified, avec plus de données)
 */
export const removeDuplicateSuppliers = internalAction({
  args: {
    dryRun: v.optional(v.boolean()), // Si true, ne supprime pas réellement, retourne juste les stats
  },
  handler: async (ctx, args) => {
    const { dryRun = false } = args;
    
    // Vérifier que l'utilisateur est admin
    
    // Récupérer tous les suppliers
    const allSuppliers = await ctx.runQuery(internal.suppliersInternal.getAllSuppliersInternal);
    
    // Normaliser le nom d'entreprise (minuscules, trim, sans espaces multiples)
    const normalizeName = (name: string): string => {
      return name.toLowerCase().trim().replace(/\s+/g, ' ').replace(/[^\w\s]/g, '');
    };
    
    // Grouper les suppliers par nom normalisé
    const groups = new Map<string, typeof allSuppliers>();
    
    for (const supplier of allSuppliers) {
      const normalizedName = normalizeName(supplier.business_name);
      if (!groups.has(normalizedName)) {
        groups.set(normalizedName, []);
      }
      groups.get(normalizedName)!.push(supplier);
    }
    
    // Identifier les doublons (groupes avec plus d'un supplier)
    const duplicates: Array<{
      businessName: string;
      suppliers: typeof allSuppliers;
      keepId: string;
      deleteIds: string[];
    }> = [];
    
    for (const [normalizedName, suppliers] of groups) {
      if (suppliers.length > 1) {
        // Score chaque supplier pour déterminer lequel garder
        const scored = suppliers.map(s => ({
          ...s,
          score: calculateSupplierScore(s),
        }));
        
        // Trier par score décroissant
        scored.sort((a, b) => b.score - a.score);
        
        const keep = scored[0];
        const toDelete = scored.slice(1);
        
        duplicates.push({
          businessName: suppliers[0].business_name,
          suppliers: scored,
          keepId: keep._id,
          deleteIds: toDelete.map(s => s._id),
        });
      }
    }
    
    if (dryRun) {
      return {
        success: true,
        dryRun: true,
        totalSuppliers: allSuppliers.length,
        duplicateGroups: duplicates.length,
        duplicatesToRemove: duplicates.reduce((sum, d) => sum + d.deleteIds.length, 0),
        details: duplicates.map(d => ({
          businessName: d.businessName,
          keepId: d.keepId,
          keepScore: d.suppliers.find(s => s._id === d.keepId)?.score,
          deleteCount: d.deleteIds.length,
          deleteIds: d.deleteIds,
        })),
      };
    }
    
    // Supprimer les doublons et migrer les données
    const results = {
      deleted: 0,
      productsReassigned: 0,
      reviewsReassigned: 0,
      messagesReassigned: 0,
      quoteRequestsReassigned: 0,
      candidatesReassigned: 0,
      errors: [] as string[],
    };
    
    for (const duplicate of duplicates) {
      try {
        // Migrer les produits du supplier supprimé vers celui gardé
        const products = await ctx.runQuery(internal.products.getProductsBySupplierIdInternal, {
          supplierId: duplicate.deleteIds[0], // On gère un par un
        });
        
        for (const product of products) {
          try {
            await ctx.runMutation(internal.products.updateProductSupplierInternal, {
              productId: product._id,
              newSupplierId: duplicate.keepId,
            });
            results.productsReassigned++;
          } catch (e) {
            results.errors.push(`Erreur migration produit ${product._id}: ${e}`);
          }
        }
        
        // Migrer les reviews
        const reviews = await ctx.runQuery(internal.reviews.getReviewsBySupplierIdInternal, {
          supplierId: duplicate.deleteIds[0],
        });
        
        for (const review of reviews) {
          try {
            // Vérifier si l'utilisateur a déjà laissé une review sur le supplier gardé
            const existingReview = await ctx.runQuery(internal.reviews.getReviewByUserAndSupplierInternal, {
              userId: review.userId,
              supplierId: duplicate.keepId,
            });
            
            if (existingReview) {
              // Supprimer la review en doublon
              await ctx.runMutation(internal.reviews.deleteReviewInternal, {
                reviewId: review._id,
              });
            } else {
              // Migrer la review
              await ctx.runMutation(internal.reviews.updateReviewSupplierInternal, {
                reviewId: review._id,
                newSupplierId: duplicate.keepId,
              });
              results.reviewsReassigned++;
            }
          } catch (e) {
            results.errors.push(`Erreur migration review ${review._id}: ${e}`);
          }
        }
        
        // Migrer les messages
        const messages = await ctx.runQuery(internal.messages.getMessagesBySupplierIdInternal, {
          supplierId: duplicate.deleteIds[0],
        });
        
        for (const message of messages) {
          try {
            await ctx.runMutation(internal.messages.updateMessageSupplierInternal, {
              messageId: message._id,
              newSupplierId: duplicate.keepId,
            });
            results.messagesReassigned++;
          } catch (e) {
            results.errors.push(`Erreur migration message ${message._id}: ${e}`);
          }
        }
        
        // Migrer les quoteRequests liées
        const quoteSuppliers = await ctx.runQuery(internal.quoteRequests.getQuoteRequestSuppliersBySupplierIdInternal, {
          supplierId: duplicate.deleteIds[0],
        });
        
        for (const qs of quoteSuppliers) {
          try {
            await ctx.runMutation(internal.quoteRequests.updateQuoteRequestSupplierInternal, {
              quoteRequestSupplierId: qs._id,
              newSupplierId: duplicate.keepId,
            });
            results.quoteRequestsReassigned++;
          } catch (e) {
            results.errors.push(`Erreur migration quoteRequestSupplier ${qs._id}: ${e}`);
          }
        }
        
        // Migrer les productSupplierCandidates
        const candidates = await ctx.runQuery(internal.suppliersInternal.getCandidatesBySupplierIdInternal, {
          supplierId: duplicate.deleteIds[0],
        });
        
        for (const candidate of candidates) {
          try {
            // Vérifier si le candidat existe déjà pour ce produit/supplier
            const existingCandidate = await ctx.runQuery(internal.suppliersInternal.getCandidateByProductAndSupplierInternal, {
              productId: candidate.productId,
              supplierId: duplicate.keepId,
            });
            
            if (existingCandidate) {
              // Supprimer le doublon
              await ctx.runMutation(internal.suppliersInternal.deleteCandidateInternal, {
                candidateId: candidate._id,
              });
            } else {
              // Migrer
              await ctx.runMutation(internal.suppliersInternal.updateCandidateSupplierInternal, {
                candidateId: candidate._id,
                newSupplierId: duplicate.keepId,
              });
              results.candidatesReassigned++;
            }
          } catch (e) {
            results.errors.push(`Erreur migration candidate ${candidate._id}: ${e}`);
          }
        }
        
        // Supprimer le supplier en doublon
        for (const deleteId of duplicate.deleteIds) {
          try {
            await ctx.runMutation(internal.suppliersInternal.deleteSupplierInternal, {
              supplierId: deleteId,
            });
            results.deleted++;
          } catch (e) {
            results.errors.push(`Erreur suppression supplier ${deleteId}: ${e}`);
          }
        }
        
      } catch (e) {
        results.errors.push(`Erreur traitement doublon ${duplicate.businessName}: ${e}`);
      }
    }
    
    return {
      success: true,
      dryRun: false,
      totalSuppliers: allSuppliers.length,
      duplicateGroups: duplicates.length,
      ...results,
      summary: `Supprimé ${results.deleted} suppliers, migré ${results.productsReassigned} produits, ${results.reviewsReassigned} reviews, ${results.messagesReassigned} messages, ${results.quoteRequestsReassigned} quoteRequests, ${results.candidatesReassigned} candidates`,
    };
  },
});

/**
 * Calcule un score pour déterminer quel supplier garder (plus haut = meilleur)
 */
function calculateSupplierScore(supplier: any): number {
  let score = 0;
  
  // Priorité aux suppliers vérifiés et approuvés
  if (supplier.verified) score += 100;
  if (supplier.approved) score += 50;
  if (supplier.featured) score += 25;
  
  // Plus de données = meilleur
  if (supplier.description && supplier.description.length > 50) score += 20;
  if (supplier.website) score += 15;
  if (supplier.logo_url || supplier.image) score += 10;
  if (supplier.phone) score += 5;
  if (supplier.address) score += 5;
  if (supplier.latitude && supplier.longitude) score += 10;
  if (supplier.imageGallery && supplier.imageGallery.length > 0) score += 5;
  if (supplier.social_links && Object.keys(supplier.social_links).length > 0) score += 5;
  if (supplier.business_hours && Object.keys(supplier.business_hours).length > 0) score += 5;
  
  // Plus de reviews = plus établi
  score += Number(supplier.reviews_count || 0n) * 2;
  score += (supplier.rating || 0) * 10;
  
  // Plus ancien = plus établi (légèrement)
  const age = Date.now() - new Date(supplier.created_at).getTime();
  score += Math.min(age / (1000 * 60 * 60 * 24 * 30), 10); // Max 10 points pour l'ancienneté
  
  return score;
}


