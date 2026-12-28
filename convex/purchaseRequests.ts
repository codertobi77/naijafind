import { mutation, query, internalQuery, internalMutation } from "./_generated/server";
import { v } from "convex/values";
// Type-only : annotations de retour des fonctions internes ajoutées
// (module paiements) — casse la boucle d'inférence TS7022/TS2589.
import type { Doc, Id } from "./_generated/dataModel";
import { isNotifiableUserId } from "./notificationUtils";
import { XPRESS_PRICING, XPRESS_COMMISSION_RATE } from "./pricing";
import { expandSynonymTokens, normalizeSearchText, synonymCanonical } from "./embeddings";

// P1 : ensemble fermé des statuts de demande d'achat (validation handler —
// le schéma reste v.string() pour compatibilité avec les données existantes)
const VALID_PURCHASE_REQUEST_STATUSES = ["pending", "contacted", "quoted", "completed", "cancelled"] as const;
function assertValidPurchaseRequestStatus(status: string) {
  if (!(VALID_PURCHASE_REQUEST_STATUSES as readonly string[]).includes(status)) {
    throw new Error(`Statut invalide (attendu: ${VALID_PURCHASE_REQUEST_STATUSES.join(", ")})`);
  }
}

/**
 * Internal: Create notification (called from action)
 */
export const _createNotification = internalMutation({
  args: {
    userId: v.string(),
    type: v.string(),
    title: v.string(),
    message: v.string(),
    data: v.any(),
    actionUrl: v.string(),
  },
  handler: async (ctx, args) => {
    const now = new Date().toISOString();
    return await ctx.db.insert("notifications", {
      userId: args.userId,
      type: args.type,
      title: args.title,
      message: args.message,
      data: args.data,
      read: false,
      actionUrl: args.actionUrl,
      createdAt: now,
    });
  },
});

/**
 * Internal: Lire une demande d'achat par ID (module paiements)
 */
export const _getRequestById = internalQuery({
  args: { requestId: v.id("purchaseRequests") },
  handler: async (
    ctx,
    args
  ): Promise<Doc<"purchaseRequests"> | null> => {
    return await ctx.db.get(args.requestId);
  },
});

/**
 * Internal: Passer une demande en Xpress après paiement confirmé (Moneroo).
 * Idempotent : sans effet si la demande est déjà en Xpress.
 *
 * Enregistre aussi la commission (5% du prix payé) dans la table
 * xpressCommissions, avec le n° de demande et la date — dans la MÊME
 * transaction que le passage en Xpress (tout ou rien). L'idempotence de
 * cette mutation (garde alreadyXpress) couvre les double appels
 * webhook + page de retour : une seule ligne de commission par demande.
 */
export const _markRequestAsXpress = internalMutation({
  args: {
    requestId: v.id("purchaseRequests"),
    // Paiement confirmé correspondant : source du montant de la commission.
    paymentId: v.optional(v.id("payments")),
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    success: boolean;
    reason?: "not_found";
    alreadyXpress?: boolean;
  }> => {
    const now = new Date().toISOString();
    const request = await ctx.db.get(args.requestId);
    if (!request) {
      return { success: false, reason: "not_found" as const };
    }
    if (request.processingOption === "xpress") {
      return { success: true, alreadyXpress: true };
    }

    const expectedResponseAt = new Date(
      Date.now() + 72 * 60 * 60 * 1000
    ).toISOString();
    await ctx.db.patch(args.requestId, {
      processingOption: "xpress",
      expectedResponseAt,
      updatedAt: now,
    });

    // Commission : 5% du prix payé pour l'option Xpress. Montant lu depuis
    // le paiement confirmé (source de vérité), repli sur le tarif courant
    // si le paiement n'est pas fourni/lisible. Annotations explicites :
    // XPRESS_PRICING est `as const` (types littéraux 15000/"XOF").
    let paymentAmount: number = XPRESS_PRICING.amount;
    let currency: string = XPRESS_PRICING.currency;
    if (args.paymentId) {
      const payment = await ctx.db.get(args.paymentId);
      if (payment) {
        paymentAmount = payment.amount;
        currency = payment.currency;
      }
    }
    await ctx.db.insert("xpressCommissions", {
      requestId: args.requestId,
      requestNumber: request.requestNumber,
      paymentId: args.paymentId,
      paymentAmount,
      commissionAmount: paymentAmount * XPRESS_COMMISSION_RATE,
      currency,
      createdAt: now,
    });

    // Notifier le propriétaire (comptes authentifiés uniquement —
    // les demandes invités n'ont pas de compte à notifier)
    if (
      request.userId &&
      request.userId !== "anonymous" &&
      !request.userId.startsWith("guest:")
    ) {
      await ctx.db.insert("notifications", {
        userId: request.userId,
        type: "payment_success",
        title: "Demande passée en Xpress",
        message:
          "Votre paiement Xpress a été confirmé. Votre demande sera traitée en priorité sous 48-72h.",
        data: { requestId: args.requestId },
        read: false,
        actionUrl: `/dashboard/purchase-requests/${args.requestId}`,
        createdAt: now,
      });
    }

    return { success: true };
  },
});

/**
 * Internal: Créer la demande d'achat portée par un paiement « xpress_new »
 * (flux « Xpress direct » : checkout Moneroo AVANT toute création de demande).
 * Appelée uniquement après confirmation du paiement (fulfillSuccessfulPayment).
 * Depuis le 2026-12-18, l'option gratuite (« Normal ») est supprimée : toute
 * demande est créée payée, en Xpress — un paiement annulé/échoué ne crée
 * AUCUNE demande (l'utilisateur peut réessayer le paiement).
 *
 * Idempotent : sans effet si le paiement est déjà lié à une demande
 * (purchaseRequestId posé) — protège du double appel webhook + page de retour.
 * La mutation est transactionnelle : insert demande + lien paiement + commission
 * insécables.
 */
export const _createRequestFromXpressPayment = internalMutation({
  args: {
    paymentId: v.id("payments"),
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    success: boolean;
    reason?: "payment_not_found" | "invalid_payload" | "already_linked";
    requestId?: Id<"purchaseRequests">;
    requestNumber?: number;
    description?: string;
    quantity?: number;
    unit?: string;
  }> => {
    const payment = await ctx.db.get(args.paymentId);
    if (!payment) {
      return { success: false, reason: "payment_not_found" as const };
    }

    // Garde d'idempotence : la demande a déjà été créée pour ce paiement
    if (payment.purchaseRequestId) {
      const existing = await ctx.db.get(payment.purchaseRequestId);
      return {
        success: true,
        reason: "already_linked" as const,
        requestId: payment.purchaseRequestId,
        requestNumber: existing?.requestNumber,
        description: existing?.description,
        quantity: existing?.quantity,
        unit: existing?.unit,
      };
    }

    // Payload du formulaire, stocké en JSON dans metadata.payload à
    // l'initialisation du checkout (convex/payments.ts → initializeXpressCheckout)
    let payload: {
      description: string;
      quantity: number;
      unit: string;
      whatsapp: string;
      attachment?: string;
    } | null = null;
    try {
      payload = payment.metadata?.payload
        ? JSON.parse(payment.metadata.payload)
        : null;
    } catch {
      payload = null;
    }
    if (
      !payload ||
      typeof payload.description !== "string" ||
      !payload.description.trim() ||
      typeof payload.quantity !== "number" ||
      !(payload.quantity > 0) ||
      typeof payload.unit !== "string" ||
      !payload.unit.trim() ||
      typeof payload.whatsapp !== "string" ||
      !payload.whatsapp.trim()
    ) {
      console.error(
        "xpress_new : payload invalide pour le paiement",
        payment._id
      );
      return { success: false, reason: "invalid_payload" as const };
    }

    // Option gratuite supprimée (2026-12-18) : toute demande est Xpress (payée).
    const processingOption = "xpress" as const;
    const now = new Date().toISOString();
    // Échéance de traitement côté serveur : +72h (Xpress).
    const expectedResponseAt = new Date(
      Date.now() + 72 * 60 * 60 * 1000
    ).toISOString();

    // N° de suivi séquentiel : max des numéros existants + 1 via l'index
    const lastNumbered = await ctx.db
      .query("purchaseRequests")
      .withIndex("requestNumber", (q) => q.gte("requestNumber", 1))
      .order("desc")
      .first();
    const requestNumber = (lastNumbered?.requestNumber ?? 0) + 1;

    const requestId = await ctx.db.insert("purchaseRequests", {
      description: payload.description,
      quantity: payload.quantity,
      unit: payload.unit,
      whatsapp: payload.whatsapp,
      attachment:
        typeof payload.attachment === "string" && payload.attachment
          ? payload.attachment
          : undefined,
      requestNumber,
      processingOption,
      expectedResponseAt,
      status: "pending",
      // userId du paiement : tokenIdentifier (authentifié) ou guest:<email>
      userId: payment.userId,
      createdAt: now,
      updatedAt: now,
    });

    // Lier le paiement à la demande : garde d'idempotence pour tout appel
    // ultérieur (webhook + page de retour concurrents).
    await ctx.db.patch(payment._id, {
      purchaseRequestId: requestId,
      updatedAt: now,
    });

    // Commission : 5% du prix payé, toujours enregistrée (toute demande est
    // payée). Même transaction que la création de la demande : insert demande
    // + lien paiement + commission insécables, et la garde already_linked
    // ci-dessus empêche tout doublon.
    await ctx.db.insert("xpressCommissions", {
      requestId,
      requestNumber,
      paymentId: payment._id,
      paymentAmount: payment.amount,
      commissionAmount: payment.amount * XPRESS_COMMISSION_RATE,
      currency: payment.currency,
      createdAt: now,
    });

    return {
      success: true,
      requestId,
      requestNumber,
      description: payload.description,
      quantity: payload.quantity,
      unit: payload.unit,
    };
  },
});

/**
 * Delete a purchase request (owner only)
 */
export const deletePurchaseRequest = mutation({
  args: {
    id: v.id("purchaseRequests"),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }
    
    const request = await ctx.db.get(args.id);
    if (!request) {
      throw new Error("Demande non trouvée");
    }
    
    // Only allow owner or admin to delete
    if (request.userId !== identity.tokenIdentifier) {
      const user = await ctx.db
        .query("users")
        .withIndex("email", (q) => q.eq("email", identity.email))
        .first();
      
      if (!user?.is_admin) {
        throw new Error("Accès refusé");
      }
    }
    
    // Supprimer d'abord les devis rattachés (sinon ils restent orphelins).
    // La pièce jointe vit sur le document demande (URL) : sa suppression
    // emporte la référence au fichier joint.
    const relatedQuotes = await ctx.db
      .query("quotes")
      .withIndex("requestId", (q) => q.eq("requestId", args.id))
      .take(100);
    for (const quote of relatedQuotes) {
      await ctx.db.delete(quote._id);
    }
    
    await ctx.db.delete(args.id);
    return { success: true };
  },
});

/**
 * Get purchase requests for current user
 */
export const getMyPurchaseRequests = query({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }
    
    const limit = Math.min(args.limit ?? 50, 100);
    
    const requests = await ctx.db
      .query("purchaseRequests")
      .withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier))
      .order("desc")
      .take(limit);
    
    return requests;
  }
});

/**
 * Get purchase request details by ID
 */
export const getPurchaseRequestById = query({
  args: {
    id: v.id("purchaseRequests"),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }
    
    const request = await ctx.db.get(args.id);
    if (!request) {
      return null;
    }
    
    // SÉCURITÉ (P0) : accès réservé à l'acheteur propriétaire, à un
    // fournisseur ayant soumis un devis sur cette demande, ou à un admin.
    // (Auparavant : tout utilisateur authentifié recevait la demande complète.)
    if (request.userId === identity.tokenIdentifier) {
      return request;
    }
    const callerUser = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email ?? ""))
      .first();
    if (callerUser?.is_admin || callerUser?.user_type === "admin") {
      return request;
    }
    const callerSupplier = await ctx.db
      .query("suppliers")
      .withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier))
      .first();
    if (callerSupplier) {
      const quotes = await ctx.db
        .query("quotes")
        .withIndex("requestId", (q) => q.eq("requestId", args.id))
        .take(500);
      if (quotes.some((quote) => String(quote.supplierId) === String(callerSupplier._id))) {
        return request;
      }
    }
    throw new Error("Non autorisé");
  }
});

/**
 * Update purchase request status (for suppliers/admins)
 */
export const updatePurchaseRequestStatus = mutation({
  args: {
    id: v.id("purchaseRequests"),
    status: v.string(), // 'pending', 'contacted', 'quoted', 'completed', 'cancelled'
    message: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }
    
    const request = await ctx.db.get(args.id);
    if (!request) {
      throw new Error("Demande non trouvée");
    }
    
    assertValidPurchaseRequestStatus(args.status);

    // Seul le propriétaire de la demande ou un admin peut modifier le statut
    if (request.userId !== identity.tokenIdentifier) {
      const user = await ctx.db
        .query("users")
        .withIndex("email", (q) => q.eq("email", identity.email))
        .first();
      
      if (!user?.is_admin) {
        throw new Error("Accès refusé");
      }
    }
    
    const now = new Date().toISOString();
    
    await ctx.db.patch(args.id, {
      status: args.status,
      updatedAt: now,
    });
    
    // Notify the requester about status update
    // (garde anti-invité : pas de notification « poubelle » pour 'anonymous'/'guest:*')
    if (isNotifiableUserId(request.userId)) {
      await ctx.db.insert("notifications", {
        userId: request.userId,
        type: 'purchase_request_update',
        title: 'Mise à jour de votre demande',
        message: `Votre demande a été marquée comme: ${args.status}${args.message ? ` - ${args.message}` : ''}`,
        data: { requestId: args.id, status: args.status, message: args.message },
        read: false,
        actionUrl: `/dashboard/purchase-requests/${args.id}`,
        createdAt: now,
      });
    }
    
    return { success: true };
  }
});

/**
 * Submit a quote for a purchase request
 */
export const submitQuote = mutation({
  args: {
    requestId: v.id("purchaseRequests"),
    supplierId: v.id("suppliers"),
    price: v.number(),
    currency: v.string(),
    deliveryTime: v.string(),
    message: v.string(),
    validUntil: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }
    
    const request = await ctx.db.get(args.requestId);
    if (!request) {
      throw new Error("Demande non trouvée");
    }
    
    const supplier = await ctx.db.get(args.supplierId);
    if (!supplier) {
      throw new Error("Fournisseur non trouvé");
    }
    
    // Verify supplier belongs to this user
    if (supplier.userId !== identity.tokenIdentifier) {
      throw new Error("Accès refusé");
    }

    // P1 : bornes de validation
    if (!(args.price > 0)) {
      throw new Error("Le prix doit être supérieur à 0");
    }
    if (args.message.length > 5000 || args.deliveryTime.length > 200 || args.currency.length === 0 || args.currency.length > 10) {
      throw new Error("Message, délai ou devise invalide");
    }
    
    const now = new Date().toISOString();
    
    // Create quote
    const quoteId = await ctx.db.insert("quotes", {
      requestId: args.requestId,
      supplierId: args.supplierId,
      supplierName: supplier.business_name,
      supplierEmail: supplier.email,
      price: args.price,
      currency: args.currency,
      deliveryTime: args.deliveryTime,
      message: args.message,
      validUntil: args.validUntil,
      status: 'pending',
      createdAt: now,
    });
    
    // Notify requester (garde anti-invité)
    if (isNotifiableUserId(request.userId)) {
      await ctx.db.insert("notifications", {
        userId: request.userId,
        type: 'new_quote',
        title: 'Nouvelle offre reçue',
        message: `${supplier.business_name} vous propose une offre pour votre demande`,
        data: { 
          quoteId,
          requestId: args.requestId,
          supplierId: args.supplierId,
          price: args.price,
          currency: args.currency,
        },
        read: false,
        actionUrl: `/dashboard/purchase-requests/${args.requestId}`,
        createdAt: now,
      });
    }
    
    return { success: true, quoteId };
  }
});

/**
 * Get all purchase requests (admin only)
 */
export const getAllPurchaseRequests = query({
  args: {
    status: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }
    
    // Check if user is admin
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
    
    if (!user?.is_admin) {
      throw new Error("Accès refusé. Admin uniquement.");
    }
    
    const limit = Math.min(args.limit ?? 100, 500);
    
    // `const` local : conserve le narrowing (string, pas string | undefined)
    // à l'intérieur de la callback withIndex, contrairement à `args.status`.
    const status = args.status;
    let requests;
    if (status) {
      requests = await ctx.db
        .query("purchaseRequests")
        .withIndex("status", (q) => q.eq("status", status))
        .order("desc")
        .take(limit);
    } else {
      requests = await ctx.db
        .query("purchaseRequests")
        .order("desc")
        .take(limit);
    }
    
    return requests;
  },
});

/** Miroir plat d'une ligne de commission Xpress (cf. supplierFlow.ts). */
export type XpressCommissionRow = {
  _id: Id<"xpressCommissions">;
  requestId: Id<"purchaseRequests">;
  requestNumber: number | undefined; // N° de suivi de la demande (dénormalisé)
  paymentId: Id<"payments"> | undefined;
  paymentAmount: number; // Prix payé pour l'option Xpress
  commissionAmount: number; // 5% du prix payé
  currency: string;
  createdAt: string; // Date de confirmation du paiement
};

/**
 * Commissions Xpress (admin only) : 5% du prix payé pour chaque demande
 * d'achat passée en option Xpress avec paiement confirmé — les plus
 * récentes d'abord (les dates ISO se trient lexicographiquement).
 */
export const getXpressCommissions = query({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<XpressCommissionRow[]> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }

    // Check if user is admin
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();

    if (!user?.is_admin) {
      throw new Error("Accès refusé. Admin uniquement.");
    }

    const limit = Math.min(Math.max(args.limit ?? 100, 1), 500);

    const commissions = await ctx.db
      .query("xpressCommissions")
      .withIndex("createdAt")
      .order("desc")
      .take(limit);

    return commissions.map(
      (commission): XpressCommissionRow => ({
        _id: commission._id,
        requestId: commission.requestId,
        requestNumber: commission.requestNumber,
        paymentId: commission.paymentId,
        paymentAmount: commission.paymentAmount,
        commissionAmount: commission.commissionAmount,
        currency: commission.currency,
        createdAt: commission.createdAt,
      })
    );
  },
});

/**
 * Get purchase request statistics (admin only)
 */
export const getPurchaseRequestStats = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }
    
    // Check if user is admin
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
    
    if (!user?.is_admin) {
      throw new Error("Accès refusé. Admin uniquement.");
    }
    
    // Comptage borné via les index status/createdAt (évite de charger toutes les lignes)
    const countByStatus = async (status: string) =>
      (await ctx.db
        .query("purchaseRequests")
        .withIndex("status", (q) => q.eq("status", status))
        .take(10000)).length;
    
    const pending = await countByStatus('pending');
    const contacted = await countByStatus('contacted');
    const quoted = await countByStatus('quoted');
    const completed = await countByStatus('completed');
    const cancelled = await countByStatus('cancelled');
    
    // Demandes du jour (les dates ISO se trient lexicographiquement)
    const today = new Date().toISOString().split('T')[0];
    const todayRequests = (await ctx.db
      .query("purchaseRequests")
      .withIndex("createdAt", (q) => q.gte("createdAt", today))
      .take(10000)).length;

    // Demandes Xpress payées + commissions cumulées (5% du prix payé) :
    // la table xpressCommissions est la source de vérité (une ligne par
    // demande Xpress avec paiement confirmé). Comptage borné comme les
    // autres compteurs.
    const commissions = await ctx.db
      .query("xpressCommissions")
      .withIndex("createdAt")
      .take(10000);
    const xpressCount = commissions.length;
    const xpressCommissionTotal = commissions.reduce(
      (sum, commission) => sum + commission.commissionAmount,
      0
    );
    
    return {
      total: pending + contacted + quoted + completed + cancelled,
      pending,
      contacted,
      quoted,
      completed,
      cancelled,
      todayRequests,
      xpressCount,
      xpressCommissionTotal,
    };
  },
});

/**
 * Update purchase request status with notes (admin only)
 */
export const updatePurchaseRequestStatusAdmin = mutation({
  args: {
    id: v.id("purchaseRequests"),
    status: v.string(),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }
    
    // Check if user is admin
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();
    
    if (!user?.is_admin) {
      throw new Error("Accès refusé. Admin uniquement.");
    }

    assertValidPurchaseRequestStatus(args.status);
    
    const request = await ctx.db.get(args.id);
    if (!request) {
      throw new Error("Demande non trouvée");
    }
    
    const now = new Date().toISOString();
    
    await ctx.db.patch(args.id, {
      status: args.status,
      updatedAt: now,
    });
    
    // Notify the requester (garde anti-invité)
    if (isNotifiableUserId(request.userId)) {
      await ctx.db.insert("notifications", {
        userId: request.userId,
        type: 'purchase_request_update',
        title: 'Mise à jour de votre demande',
        message: `Votre demande a été mise à jour: ${args.status}${args.notes ? ` - ${args.notes}` : ''}`,
        data: { requestId: args.id, status: args.status, notes: args.notes },
        read: false,
        actionUrl: `/dashboard/purchase-requests/${args.id}`,
        createdAt: now,
      });
    }
    
    return { success: true };
  }
});

/**
 * Bulk delete purchase requests (admin only).
 * Supprime aussi les devis rattachés à chaque demande (cf. deletePurchaseRequest).
 * Les ids déjà absents sont ignorés silencieusement (double soumission possible
 * côté UI) — le retour indique le nombre réellement supprimé.
 */
export const deletePurchaseRequestsAdmin = mutation({
  args: {
    ids: v.array(v.id("purchaseRequests")),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Non autorisé");
    }

    // Check if user is admin (même garde que updatePurchaseRequestStatusAdmin)
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();

    if (!user?.is_admin) {
      throw new Error("Accès refusé. Admin uniquement.");
    }

    if (args.ids.length === 0) {
      return { success: true, deleted: 0 };
    }
    // P1 : plafond de lot (évite les suppressions massives accidentelles)
    if (args.ids.length > 200) {
      throw new Error("Lot trop volumineux (200 demandes maximum par appel)");
    }

    let deleted = 0;
    for (const id of args.ids) {
      const request = await ctx.db.get(id);
      if (!request) continue;

      // Supprimer d'abord les devis rattachés (sinon ils restent orphelins)
      const relatedQuotes = await ctx.db
        .query("quotes")
        .withIndex("requestId", (q) => q.eq("requestId", id))
        .take(100);
      for (const quote of relatedQuotes) {
        await ctx.db.delete(quote._id);
      }

      await ctx.db.delete(id);
      deleted++;
    }

    return { success: true, deleted };
  },
});

/**
 * Internal: Find matching suppliers for a purchase request
 * Uses keyword matching and location proximity
 */
export const _findMatchingSuppliers = internalQuery({
  args: {
    description: v.string(),
    location: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 20, 50);
    const locationLower = normalizeSearchText(args.location || "");
    const baseTerms = normalizeSearchText(args.description)
      .split(" ")
      .filter((t) => t.length >= 2)
      .slice(0, 4);
    const primaries = baseTerms;
    const keywords = [...new Set(expandSynonymTokens(baseTerms))].slice(0, 12);

    // Muse Ember Phase 2 : rappel par index searchAllSuppliers (au lieu de
    // take(500) en début de table), union des termes en parallèle.
    const batches = await Promise.all(
      (keywords.slice(0, 4).length > 0 ? keywords.slice(0, 4) : ["a"]).map((term) =>
        ctx.db
          .query("suppliers")
          .withSearchIndex("searchAllSuppliers", (q) => q.search("searchText", term).eq("approved", true))
          .take(100)
      )
    );
    const unique = new Map<string, any>();
    for (const hits of batches) {
      for (const s of hits) unique.set(String(s._id), s);
    }
    let allSuppliers = [...unique.values()];
    if (allSuppliers.length === 0) {
      // Repli si le doc dénormalisé n'est pas encore backfillé
      allSuppliers = await ctx.db
        .query("suppliers")
        .withIndex("approved", (q) => q.eq("approved", true))
        .take(500);
    }

    const scoredSuppliers = allSuppliers
      .map((supplier) => {
        const details: string[] = [];
        let score = 0;
        const catTokens = new Set(normalizeSearchText(supplier.category || "").split(" "));
        const nameTokens = new Set(normalizeSearchText(supplier.business_name || "").split(" "));
        const descTokens = new Set(normalizeSearchText(supplier.description || "").split(" "));
        const cityTokens = new Set(normalizeSearchText(supplier.city || "").split(" "));
        const stateTokens = new Set(normalizeSearchText(supplier.state || "").split(" "));
        const matchedPrimaries = new Set<string>();

        for (const kw of keywords) {
          const factor = primaries.includes(kw) ? 1 : 0.75;
          let matched = false;
          if (catTokens.has(kw)) { score += 50 * factor; matched = true; }
          if (nameTokens.has(kw)) { score += 30 * factor; matched = true; }
          if (descTokens.has(kw)) { score += 10 * factor; matched = true; }
          if (matched) {
            const canonical = synonymCanonical(kw) ?? kw;
            for (const p of primaries) {
              if (p === kw || synonymCanonical(p) === canonical) matchedPrimaries.add(p);
            }
          }
        }
        if (matchedPrimaries.size > 0) details.push(`concepts:${matchedPrimaries.size}/${primaries.length}`);
        if (primaries.length > 1) {
          score *= 0.35 + 0.65 * (matchedPrimaries.size / primaries.length);
        }

        const city = normalizeSearchText(supplier.city || "");
        const state = normalizeSearchText(supplier.state || "");
        if (locationLower && city && locationLower.includes(city)) { score += 40; details.push("ville"); }
        if (locationLower && state && locationLower.includes(state)) { score += 30; details.push("etat"); }
        if (supplier.verified) { score += 20; details.push("verifie"); }
        if (supplier.featured) { score += 10; details.push("vitrine"); }
        if (supplier.rating) score += Math.round(supplier.rating * 4);
        const reviews = Number(supplier.reviews_count ?? 0);
        if (reviews > 0) score += Math.min(10, Math.round(reviews / 10));

        const { embedding: _emb, searchText: _st, ...doc } = supplier;
        return { ...doc, matchScore: Math.round(score * 10) / 10, matchDetails: details };
      })
      .filter((s: any) => s.matchScore > 0)
      .sort((a: any, b: any) => b.matchScore - a.matchScore)
      .slice(0, limit);

    return scoredSuppliers;
  },
});
