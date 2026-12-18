import { mutation, query, internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getSiteUrl } from "./moneroo";
import { isNotifiableUserId } from "./notificationUtils";
import {
  contactConfirmationTemplate,
  contactEmailTemplate,
  newsletterCampaignTemplate,
  newsletterUnsubscribeTemplate,
  newsletterWelcomeBackTemplate,
  newsletterUnsubscribeUrl,
  newsletterWelcomeTemplate,
  supplierMessageTemplate,
} from "./emailTemplates";

// Destinataire interne configurable via la variable d'environnement Convex :
//   npx convex env set CONTACT_EMAIL suji@olufona.com --prod
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || "suji@olufona.com";

/**
 * P1 : rate-limit inline pour mutations (une mutation ne peut pas appeler
 * d'action) — check + record via les helpers internes du module rateLimit.
 * L'identifiant est l'email saisi par le client : contournable par rotation,
 * mais il borne l'abus simple (spam de formulaires, inscription en masse).
 */
async function enforceRateLimitInline(
  ctx: any,
  identifier: string,
  action: string,
  limit = 5
) {
  const result = await ctx.runQuery(internal.rateLimit.checkRateLimitInternal, {
    identifier,
    action,
    limit,
    windowMinutes: 60,
  });
  if (!result.allowed) {
    throw new Error("Trop de demandes. Veuillez réessayer dans quelques minutes.");
  }
  await ctx.runMutation(internal.rateLimit.recordAttemptInternal, {
    identifier,
    action,
  });
}

/**
 * Email service using Resend
 * La clé RESEND_API_KEY doit être stockée dans les variables d'environnement Convex.
 * Chaque envoi est journalisé dans la table email_log par sendEmailAction.
 */

export const sendContactEmail = mutation({
  args: {
    name: v.string(),
    email: v.string(),
    subject: v.string(),
    message: v.string(),
    type: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await enforceRateLimitInline(ctx, args.email.toLowerCase().trim(), "contact_email", 5);
    if (args.message.length > 5000 || args.subject.length > 200 || args.name.length > 200) {
      throw new Error("Message trop long");
    }
    // Store contact form submission in database
    const contactId = await ctx.db.insert("contacts", {
      name: args.name,
      email: args.email,
      subject: args.subject,
      message: args.message,
      type: args.type || "general",
      status: "pending",
      created_at: new Date().toISOString(),
    });

    // Send email using Resend via HTTP action
    try {
      await ctx.scheduler.runAfter(0, internal.sendEmail.sendEmailAction as any, {
        to: CONTACT_EMAIL,
        subject: `[Formulaire de contact] ${args.subject}`,
        html: contactEmailTemplate({
          siteUrl: getSiteUrl(),
          name: args.name,
          email: args.email,
          subject: args.subject,
          type: args.type || "general",
          message: args.message,
        }),
      });
    } catch (emailError) {
      console.error("Failed to send contact email:", emailError);
    }

    // Accusé de réception pour l'expéditeur (best-effort : jamais bloquant)
    try {
      await ctx.scheduler.runAfter(0, internal.sendEmail.sendEmailAction as any, {
        to: args.email,
        subject: "Nous avons bien reçu votre message — Suji",
        html: contactConfirmationTemplate({
          siteUrl: getSiteUrl(),
          name: args.name,
          subject: args.subject,
        }),
        reply_to: CONTACT_EMAIL,
      });
    } catch (emailError) {
      console.error("Failed to send contact confirmation email:", emailError);
    }

    return { success: true, id: contactId };
  },
});

export const sendSupplierContactEmail = mutation({
  args: {
    supplierId: v.string(),
    senderName: v.string(),
    senderEmail: v.string(),
    senderPhone: v.optional(v.string()),
    subject: v.string(),
    message: v.string(),
  },
  handler: async (ctx, args) => {
    await enforceRateLimitInline(ctx, args.senderEmail.toLowerCase().trim(), "supplier_contact_email", 5);
    if (args.message.length > 5000 || args.subject.length > 200) {
      throw new Error("Message trop long");
    }
    // Get supplier details from suppliers table
    const supplier = await ctx.db.get(args.supplierId as Id<"suppliers">);

    if (!supplier) {
      throw new Error("Supplier not found");
    }

    // Store message in database
    const messageId = await ctx.db.insert("messages", {
      supplierId: args.supplierId,
      senderName: args.senderName,
      senderEmail: args.senderEmail,
      senderPhone: args.senderPhone,
      subject: args.subject,
      message: args.message,
      status: "unread",
      created_at: new Date().toISOString(),
    });

    // Send email notification to supplier (répondre au client via reply_to)
    try {
      await ctx.scheduler.runAfter(0, internal.sendEmail.sendEmailAction as any, {
        to: supplier.email,
        subject: `[Suji] Nouveau message de ${args.senderName}`,
        html: supplierMessageTemplate({
          siteUrl: getSiteUrl(),
          supplierName: supplier.business_name,
          senderName: args.senderName,
          senderEmail: args.senderEmail,
          senderPhone: args.senderPhone,
          subject: args.subject,
          message: args.message,
        }),
        reply_to: args.senderEmail,
      });
    } catch (emailError) {
      console.error("Failed to send supplier notification:", emailError);
    }

    // Notification in-app pour le fournisseur (même pattern que admin.ts approveSupplier)
    if (isNotifiableUserId(supplier.userId)) {
      try {
        await ctx.db.insert("notifications", {
          userId: supplier.userId,
          type: "message",
          title: "Nouveau message",
          message: `${args.senderName} vous a envoyé un message : « ${args.subject} »`,
          data: {
            messageId: messageId as unknown as string,
            senderName: args.senderName,
            senderEmail: args.senderEmail,
          },
          read: false,
          actionUrl: "/dashboard",
          createdAt: new Date().toISOString(),
        });
      } catch (notifError) {
        console.error("Failed to create supplier message notification:", notifError);
      }
    }

    return { success: true, id: messageId };
  },
});

/**
 * Newsletter subscription
 * Subscribe an email to the newsletter
 */
export const subscribeToNewsletter = mutation({
  args: {
    email: v.string(),
    name: v.optional(v.string()),
    sector: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Normalize email
    const normalizedEmail = args.email.toLowerCase().trim();

    await enforceRateLimitInline(ctx, normalizedEmail, "newsletter_subscribe", 5);

    // Check if email already exists
    const existing = await ctx.db
      .query("newsletter_subscriptions")
      .withIndex("email", (q) => q.eq("email", normalizedEmail))
      .first();

    if (existing) {
      if (existing.status === "active") {
        return { success: true, message: "Email already subscribed", alreadySubscribed: true };
      }
      // Reactivate if previously unsubscribed (nouveau jeton à chaque réactivation)
      const token = crypto.randomUUID();
      await ctx.db.patch(existing._id, {
        status: "active",
        name: args.name || existing.name,
        sector: args.sector || existing.sector,
        subscribedAt: new Date().toISOString(),
        unsubscribedAt: undefined,
        token,
      });

      // Send welcome back email
      try {
        await ctx.scheduler.runAfter(0, internal.sendEmail.sendEmailAction as any, {
          to: normalizedEmail,
          subject: "Bon retour dans la newsletter Suji !",
          html: newsletterWelcomeBackTemplate({
            siteUrl: getSiteUrl(),
            name: args.name,
            email: normalizedEmail,
            token,
          }),
        });
      } catch (emailError) {
        console.error("Failed to send welcome back email:", emailError);
      }

      return { success: true, message: "Successfully resubscribed", alreadySubscribed: false };
    }

    // Create new subscription (jeton de désinscription P1)
    const token = crypto.randomUUID();
    const subscriptionId = await ctx.db.insert("newsletter_subscriptions", {
      email: normalizedEmail,
      name: args.name,
      sector: args.sector,
      status: "active",
      subscribedAt: new Date().toISOString(),
      token,
    });

    // Send welcome email
    try {
      await ctx.scheduler.runAfter(0, internal.sendEmail.sendEmailAction as any, {
        to: normalizedEmail,
        subject: "Bienvenue dans la newsletter Suji !",
        html: newsletterWelcomeTemplate({
          siteUrl: getSiteUrl(),
          name: args.name,
          email: normalizedEmail,
          token,
        }),
      });
    } catch (emailError) {
      console.error("Failed to schedule welcome email:", emailError);
    }

    return { success: true, id: subscriptionId, message: "Successfully subscribed", alreadySubscribed: false };
  },
});

/**
 * Unsubscribe from newsletter
 */
export const unsubscribeFromNewsletter = mutation({
  args: {
    email: v.string(),
    // P1 : jeton du lien email — requis quand l'abonnement en possède un
    token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const normalizedEmail = args.email.toLowerCase().trim();

    const subscription = await ctx.db
      .query("newsletter_subscriptions")
      .withIndex("email", (q) => q.eq("email", normalizedEmail))
      .first();

    if (!subscription) {
      return { success: false, message: "Email not found" };
    }

    // P1 : jeton requis quand l'abonnement en possède un (liens reçus par
    // email). Les anciens abonnements sans jeton restent désinscriptibles
    // par email seul (compatibilité — résidu documenté).
    if (subscription.token && args.token !== subscription.token) {
      return {
        success: false,
        message: "Lien de désinscription invalide. Utilisez le lien reçu par email.",
      };
    }

    await ctx.db.patch(subscription._id, {
      status: "unsubscribed",
      unsubscribedAt: new Date().toISOString(),
    });

    // Email de confirmation de désinscription (best-effort : jamais bloquant)
    try {
      await ctx.scheduler.runAfter(0, internal.sendEmail.sendEmailAction as any, {
        to: normalizedEmail,
        subject: "Désinscription confirmée — Suji",
        html: newsletterUnsubscribeTemplate({
          siteUrl: getSiteUrl(),
          email: normalizedEmail,
        }),
      });
    } catch (emailError) {
      console.error("Failed to send unsubscribe confirmation email:", emailError);
    }

    return { success: true, message: "Successfully unsubscribed" };
  },
});

/**
 * Send newsletter to all active subscribers
 * Admin only function — envoi par lots via l'endpoint batch Resend
 * (chunks de BATCH_SIZE, une action planifiée par chunk).
 */
/**
 * P1 (préparation, à exécuter après déploiement backend) : attribuer un
 * jeton de désinscription aux anciens abonnements actifs qui n'en ont pas
 * (ils restent désinscriptibles par email seul tant que ce backfill n'a pas
 * tourné sur le déploiement visé). Idempotent : ne touche que les lignes
 * sans jeton. Relançable par lots via `limit`.
 *   npx convex run emails:_backfillNewsletterTokens '{"limit":500}'
 */
export const _backfillNewsletterTokens = internalMutation({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 500, 2000);
    const subs = await ctx.db
      .query("newsletter_subscriptions")
      .withIndex("status", (q) => q.eq("status", "active"))
      .take(limit);
    let updated = 0;
    for (const s of subs) {
      if (!s.token) {
        await ctx.db.patch(s._id, { token: crypto.randomUUID() });
        updated++;
      }
    }
    return { checked: subs.length, updated };
  },
});

export const sendNewsletter = mutation({
  args: {
    subject: v.string(),
    html: v.string(),
    text: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    // Check if user is admin
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();

    if (!user || !user.is_admin) {
      throw new Error("Access denied. Admin only.");
    }

    // Get all active subscribers
    const subscribers = await ctx.db
      .query("newsletter_subscriptions")
      .withIndex("status", (q) => q.eq("status", "active"))
      .collect();

    if (subscribers.length === 0) {
      return { success: true, sent: 0, message: "No active subscribers" };
    }

    // P1 : envoi INDIVIDUEL par destinataire — le lien de désinscription
    // personnalisé (jeton) exige un HTML par abonné, incompatible avec
    // l'envoi batch (même HTML pour tous).
    let scheduledCount = 0;
    for (const subscriber of subscribers) {
      const html = newsletterCampaignTemplate({
        siteUrl: getSiteUrl(),
        subject: args.subject,
        html: args.html,
        unsubscribeUrl: newsletterUnsubscribeUrl(
          getSiteUrl(),
          subscriber.email,
          subscriber.token
        ),
      });
      try {
        await ctx.scheduler.runAfter(0, internal.sendEmail.sendEmailAction as any, {
          to: subscriber.email,
          subject: args.subject,
          html,
        });
        scheduledCount += 1;
      } catch (error) {
        console.error(
          `Failed to schedule newsletter email for subscriber ${subscriber._id}:`,
          error
        );
      }
    }

    return {
      success: true,
      sent: scheduledCount,
      total: subscribers.length,
      message: `Newsletter scheduled for ${scheduledCount} subscribers`,
    };
  },
});

/**
 * Get newsletter subscribers (admin only).
 * Query (et non mutation) : lecture pure via ctx.db, consommée par
 * useConvexQuery dans l'onglet admin Newsletter (refetch réactif sur filtre).
 */
export const getNewsletterSubscribers = query({
  args: {
    status: v.optional(v.string()), // 'active' | 'unsubscribed' | 'all'
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    // Check if user is admin
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email))
      .first();

    if (!user || !user.is_admin) {
      throw new Error("Access denied. Admin only.");
    }

    // `const` local : conserve le narrowing (string, pas string | undefined)
    // à l'intérieur de la callback withIndex (même pattern que getAllPurchaseRequests).
    const status = args.status;
    let query;
    if (status && status !== "all") {
      query = ctx.db.query("newsletter_subscriptions").withIndex("status", (q) => q.eq("status", status));
    } else {
      query = ctx.db.query("newsletter_subscriptions");
    }

    const subscribers = await query.collect();
    return { success: true, subscribers, count: subscribers.length };
  },
});
