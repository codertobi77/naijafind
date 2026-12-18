import { query, mutation, internalQuery, internalMutation, internalAction } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { isNotifiableUserId } from "./notificationUtils";

export const listReviews = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    const supplier = await ctx.db
      .query("suppliers")
      .withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier))
      .first();
    if (!supplier) throw new Error("Profil fournisseur non trouvé");

    const reviews = await ctx.db
      .query("reviews")
      .withIndex("supplierId", (q) => q.eq("supplierId", supplier._id as unknown as string))
      .take(1000);

    return reviews;
  }
});

export const createReview = mutation({
  args: {
    supplierId: v.string(),
    rating: v.float64(),
    comment: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    
    // Validate rating
    if (args.rating < 1 || args.rating > 5) {
      throw new Error("La note doit être comprise entre 1 et 5");
    }
    
    // Check if user already reviewed this supplier
    const existingReview = await ctx.db
      .query("reviews")
      .withIndex("userId_supplierId", (q) =>
        q.eq("userId", identity.tokenIdentifier).eq("supplierId", args.supplierId)
      )
      .first();
    
    if (existingReview) {
      throw new Error("Vous avez déjà laissé un avis pour ce fournisseur");
    }
    
    // Verify supplier exists. Cast Doc<"suppliers"> : suppliers.supplierId
    // est historiquement un string (pas un Id), et sans le cast ctx.db.get
    // retournerait l'union de toutes les tables du schéma.
    const supplier = (await ctx.db.get(
      args.supplierId as any
    )) as Doc<"suppliers"> | null;
    if (!supplier) {
      throw new Error("Fournisseur non trouvé");
    }

    // P1 : pas d'auto-avis — le fournisseur ne note pas sa propre fiche.
    if (supplier.userId === identity.tokenIdentifier) {
      throw new Error("Vous ne pouvez pas laisser un avis sur votre propre entreprise");
    }
    if (args.comment && args.comment.length > 2000) {
      throw new Error("L'avis est trop long (2000 caractères maximum)");
    }

    // Create review. La détection de langue est une action : une mutation ne
    // peut pas ctx.runAction — elle est planifiée après l'insert (P1, avant
    // elle échouait toujours en silence ; de plus le champ lu était
    // `language` alors que detectLanguage renvoie `detectedLanguage`).
    const reviewId = await ctx.db.insert("reviews", {
      supplierId: args.supplierId,
      userId: identity.tokenIdentifier,
      rating: args.rating,
      comment: args.comment,
      status: "published",
      created_at: new Date().toISOString(),
    });

    if (args.comment && args.comment.trim().length > 0) {
      await ctx.scheduler.runAfter(0, internal.reviews._detectAndSetReviewLanguage, {
        reviewId,
        text: args.comment,
      });
    }
    
    // Update supplier rating and review count
    const supplierReviews = await ctx.db
      .query("reviews")
      .withIndex("supplierId", (q) => q.eq("supplierId", args.supplierId))
      .take(5000);
    
    const totalReviews = supplierReviews.length;
    const averageRating = totalReviews > 0 
      ? supplierReviews.reduce((sum, r) => sum + r.rating, 0) / totalReviews
      : 0;
    
    await ctx.db.patch(args.supplierId as any, {
      rating: averageRating,
      reviews_count: BigInt(totalReviews),
    });

    // Notifier le fournisseur du nouvel avis (best-effort, garde anti-invité)
    if (isNotifiableUserId(supplier.userId)) {
      try {
        await ctx.db.insert("notifications", {
          userId: supplier.userId,
          type: "review",
          title: "Nouvel avis reçu",
          message: `Un client a laissé un avis de ${args.rating}/5 sur votre page.`,
          data: {
            reviewId: reviewId as unknown as string,
            supplierId: args.supplierId,
            rating: args.rating,
          },
          read: false,
          actionUrl: `/supplier/${args.supplierId}`,
          createdAt: new Date().toISOString(),
        });
      } catch (notifError) {
        console.error("Failed to create review notification:", notifError);
      }
    }
    
    return { success: true, reviewId };
  }
});

export const updateReview = mutation({
  args: {
    id: v.id("reviews"),
    status: v.optional(v.string()),
    response: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    const review = await ctx.db.get(args.id);
    if (!review) throw new Error("Avis introuvable");

    // P1 — garde séparée par rôle : l'AUTEUR ne change que le statut de SON
    // avis ; le FOURNISSEUR destinataire ne fait que répondre (response) ;
    // un admin peut tout faire. (Avant : le fournisseur pouvait changer le
    // statut — donc masquer les avis négatifs — et l'auteur était bloqué.)
    const isAuthor = review.userId === identity.tokenIdentifier;
    const supplier = await ctx.db.query("suppliers").withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier)).first();
    const isSupplierOwner = !!supplier && review.supplierId === (supplier._id as unknown as string);
    const callerUser = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", identity.email ?? "")).first();
    const isAdmin = !!callerUser && (callerUser.is_admin === true || callerUser.user_type === "admin");
    if (!isAuthor && !isSupplierOwner && !isAdmin) throw new Error("Accès refusé");
    if (!isAdmin && !isAuthor && args.status !== undefined && args.status !== review.status) {
      throw new Error("Accès refusé");
    }
    if (!isAdmin && !isSupplierOwner && args.response !== undefined && args.response !== review.response) {
      throw new Error("Accès refusé");
    }

    await ctx.db.patch(args.id, {
      status: args.status ?? review.status,
      response: args.response ?? review.response,
    });

    // Update supplier rating if this is a status change that affects visibility
    if (args.status) {
      const supplierReviews = await ctx.db
        .query("reviews")
        .withIndex("supplierId", (q) => q.eq("supplierId", review.supplierId))
        .take(1000);
      
      const publishedReviews = supplierReviews.filter(r => r.status !== "deleted");
      const totalReviews = publishedReviews.length;
      const averageRating = totalReviews > 0 
        ? publishedReviews.reduce((sum, r) => sum + r.rating, 0) / totalReviews
        : 0;
      
      await ctx.db.patch(review.supplierId as any, {
        rating: averageRating,
        reviews_count: BigInt(totalReviews),
      });
    }

    return { success: true };
  }
});

export const deleteReview = mutation({
  args: { id: v.id("reviews") },
  handler: async (ctx, { id }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    const review = await ctx.db.get(id);
    if (!review) throw new Error("Avis introuvable");

    // P1 : seul l'auteur (ou un admin) supprime SON avis. Le fournisseur
    // destinataire ne peut plus supprimer les avis clients le concernant.
    const isAuthor = review.userId === identity.tokenIdentifier;
    if (!isAuthor) {
      const callerUser = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", identity.email ?? "")).first();
      if (!callerUser?.is_admin && callerUser?.user_type !== "admin") {
        throw new Error("Accès refusé");
      }
    }

    await ctx.db.delete(id);

    // Update supplier rating and review count
    const supplierReviews = await ctx.db
      .query("reviews")
      .withIndex("supplierId", (q) => q.eq("supplierId", review.supplierId))
      .take(1000);
    
    const publishedReviews = supplierReviews.filter(r => r.status !== "deleted");
    const totalReviews = publishedReviews.length;
    const averageRating = totalReviews > 0 
      ? publishedReviews.reduce((sum, r) => sum + r.rating, 0) / totalReviews
      : 0;
    
    await ctx.db.patch(review.supplierId as any, {
      rating: averageRating,
      reviews_count: BigInt(totalReviews),
    });

    return { success: true };
  }
});

/**
 * P1 : détection de langue planifiée depuis createReview (une mutation ne
 * peut pas appeler d'action). detectLanguage renvoie `detectedLanguage`.
 * Best-effort : échec silencieux loggé, l'avis reste publié sans langue.
 */
export const _detectAndSetReviewLanguage = internalAction({
  args: { reviewId: v.id("reviews"), text: v.string() },
  handler: async (ctx, args) => {
    try {
      const detection = await ctx.runAction(internal.translation.detectLanguage, {
        text: args.text,
      });
      const language = (detection as any)?.detectedLanguage as string | undefined;
      if (language) {
        await ctx.runMutation(internal.reviews._setReviewLanguage, {
          reviewId: args.reviewId,
          language,
        });
      }
    } catch (error) {
      console.error("Language detection failed:", error);
    }
  },
});

export const _setReviewLanguage = internalMutation({
  args: { reviewId: v.id("reviews"), language: v.string() },
  handler: async (ctx, args) => {
    const review = await ctx.db.get(args.reviewId);
    if (review) {
      await ctx.db.patch(args.reviewId, { sourceLanguage: args.language });
    }
  },
});

// ==========================================
// INTERNAL FUNCTIONS FOR SUPPLIER DEDUPLICATION
// ==========================================

/**
 * Internal query: Get reviews by supplier ID
 */
export const getReviewsBySupplierIdInternal = internalQuery({
  args: {
    supplierId: v.string(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("reviews")
      .withIndex("supplierId", (q) => q.eq("supplierId", args.supplierId))
      .collect();
  },
});

/**
 * Internal query: Get review by user and supplier
 */
export const getReviewByUserAndSupplierInternal = internalQuery({
  args: {
    userId: v.string(),
    supplierId: v.string(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("reviews")
      .withIndex("userId_supplierId", (q) => q.eq("userId", args.userId).eq("supplierId", args.supplierId))
      .first();
  },
});

/**
 * Internal mutation: Delete review by ID
 */
export const deleteReviewInternal = internalMutation({
  args: {
    reviewId: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.reviewId as any);
  },
});

/**
 * Internal mutation: Update review supplier ID
 */
export const updateReviewSupplierInternal = internalMutation({
  args: {
    reviewId: v.string(),
    newSupplierId: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.reviewId as any, {
      supplierId: args.newSupplierId,
    });
  },
});
