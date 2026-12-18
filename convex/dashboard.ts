import { query } from "./_generated/server";

// Pagination constants to stay under 1GB bandwidth
const MAX_PAGE_SIZE = 500;

export const supplierDashboard = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    const supplier = await ctx.db
      .query("suppliers")
      .withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier))
      .first();
    if (!supplier) throw new Error("Profil fournisseur non trouvé");

    // La table "orders" n'existe pas dans le schéma (aucune fonctionnalité de commandes).
    // On conserve la forme de l'API avec des valeurs vides.
    const orders: any[] = [];

    // P1 : comptages EXHAUSTIFS par pagination (avant : tronqués à la 1re
    // page de 500 — faux dès qu'un fournisseur dépasse 500 produits/avis).
    // Seule la première page des avis est retournée dans la réponse.
    let totalProducts = 0;
    let productsCursor: string | null = null;
    for (let page = 0; page < 40; page++) {
      const res = await ctx.db
        .query("products")
        .withIndex("supplierId", (q) => q.eq("supplierId", supplier._id as unknown as string))
        .paginate({ cursor: productsCursor, numItems: MAX_PAGE_SIZE });
      totalProducts += res.page.length;
      if (res.isDone) break;
      productsCursor = res.continueCursor;
    }

    let totalReviews = 0;
    let ratingSum = 0;
    let reviewsCursor: string | null = null;
    let reviews: any[] = [];
    for (let page = 0; page < 40; page++) {
      const res = await ctx.db
        .query("reviews")
        .withIndex("supplierId", (q) => q.eq("supplierId", supplier._id as unknown as string))
        .paginate({ cursor: reviewsCursor, numItems: MAX_PAGE_SIZE });
      if (page === 0) reviews = res.page;
      totalReviews += res.page.length;
      ratingSum += res.page.reduce((s, r) => s + r.rating, 0);
      if (res.isDone) break;
      reviewsCursor = res.continueCursor;
    }

    const totalOrders = 0;
    const averageRating = totalReviews > 0 ? Math.round((ratingSum / totalReviews) * 10) / 10 : 0;

    const monthlyRevenue = 0;

    return {
      profile: supplier,
      stats: {
        totalOrders,
        totalProducts,
        totalReviews,
        averageRating,
        monthlyRevenue,
      },
      orders,
      reviews,
      recentOrders: orders.slice(0, 5),
      recentReviews: reviews.slice(0, 5),
    };
  }
});


