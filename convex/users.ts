import { mutation, query, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { embedSupplierWithCorpusIdf } from "./embeddingBackfill";
import { getNimConfig, supplierSearchText } from "./embeddings";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";

// Helper function to ensure user exists
async function ensureUserHelper(ctx: any, args: any) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) {
    throw new Error("Non autorisé: Impossible d'obtenir l'identité utilisateur. Veuillez vous reconnecter.");
  }

  // SÉCURITÉ (P0) : l'email vient TOUJOURS de l'identité Clerk vérifiée,
  // jamais d'un argument client (sinon usurpation/écriture sur un tiers).
  const userEmail = identity.email;
  // Rôles auto-attribuables par le client ; 'admin' est volontairement absent.
  const requestedUserType = ['user', 'buyer', 'supplier'].includes(args.user_type)
    ? args.user_type
    : undefined;
  
  if (!userEmail) {
    throw new Error("Email requis: Aucun email trouvé pour cet utilisateur.");
  }
  
  const existing = await ctx.db
    .query("users")
    .withIndex("email", (q) => q.eq("email", userEmail))
    .first();

  const now = new Date().toISOString();
  if (existing) {
    // S'assurer que created_at existe, sinon l'ajouter
    const patchData: any = {};
    
    // Changement de rôle : uniquement vers la liste blanche ci-dessus.
    // Un client ne peut JAMAIS obtenir 'admin' ni toucher is_admin (P0 :
    // auto-promotion admin) ; un admin pré-créé conserve is_admin même en
    // repassant par le choix de rôle.
    if (requestedUserType && requestedUserType !== existing.user_type) {
      patchData.user_type = requestedUserType;
    }
    if (args.user_type === 'admin' && !existing.is_admin) {
      console.error("Tentative d'auto-promotion admin ignorée pour", userEmail);
    }
    
    // Mettre à jour les autres champs s'ils sont fournis et différents
    if (args.phone && args.phone !== existing.phone) {
      patchData.phone = args.phone;
    }
    if (args.firstName && args.firstName !== existing.firstName) {
      patchData.firstName = args.firstName;
    }
    if (args.lastName && args.lastName !== existing.lastName) {
      patchData.lastName = args.lastName;
    }
    
    if (!existing.created_at) {
      patchData.created_at = now;
    }

    // RÉCONCILIATION (fournisseurs importés via adminImport.ts) : le doc users
    // matched par email n'a pas de tokenIdentifier tant que son propriétaire
    // ne s'est jamais connecté via Clerk. À la première connexion, on le pose
    // et on repointe les références historiques (suppliers.userId et
    // notifications.userId) qui utilisaient l'_id du doc users vers le
    // tokenIdentifier — l'identité réelle des notifications.
    let reconciled = false;
    if (!existing.tokenIdentifier && identity.tokenIdentifier) {
      patchData.tokenIdentifier = identity.tokenIdentifier;
      reconciled = true;
    }

    // Ne patcher que si on a des changements à faire
    if (Object.keys(patchData).length > 0) {
      await ctx.db.patch(existing._id, patchData);
    }

    if (reconciled) {
      const legacyUserId = existing._id as unknown as string;
      try {
        // Repointer les fournisseurs importés référencés par l'ancien _id
        const legacySuppliers = await ctx.db
          .query("suppliers")
          .withIndex("userId", (q: any) => q.eq("userId", legacyUserId))
          .collect();
        for (const supplier of legacySuppliers) {
          await ctx.db.patch(supplier._id, { userId: identity.tokenIdentifier });
        }

        // Repointer les notifications historiques adressées à l'ancien _id
        const legacyNotifications = await ctx.db
          .query("notifications")
          .withIndex("userId", (q: any) => q.eq("userId", legacyUserId))
          .collect();
        for (const notification of legacyNotifications) {
          await ctx.db.patch(notification._id, { userId: identity.tokenIdentifier });
        }
      } catch (reconcileError) {
        // Best-effort : ne pas bloquer la connexion si la réconciliation échoue,
        // elle sera retentée à la connexion suivante (tokenIdentifier déjà posé
        // sur users — les repoints restants seront rattrapés par le plan admin
        // de migration ultérieur).
        console.error("Réconciliation tokenIdentifier échouée :", reconcileError);
      }
    }

    // Return the updated user data
    const updatedUser = await ctx.db.get(existing._id);
    const supplier = await ctx.db
      .query("suppliers")
      .withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier))
      .first();
    
    return { user: updatedUser, supplier };
  }

  const id = await ctx.db.insert("users", {
    email: userEmail ?? "",
    user_type: requestedUserType ?? 'user',
    is_admin: false,
    phone: args.phone,
    firstName: args.firstName,
    lastName: args.lastName,
    created_at: now,
    tokenIdentifier: identity.tokenIdentifier, // Store auth provider ID for notification lookups
  });
  
  // Send welcome notification for new users
  // IMPORTANT : l'identité d'une notification est TOUJOURS le tokenIdentifier
  // Clerk (cf. convex/notifications.ts getNotifications) — jamais l'_id du doc
  // users, sinon la notification est invisible pour son destinataire.
  await ctx.db.insert('notifications', {
    userId: identity.tokenIdentifier,
    type: 'system',
    title: 'Bienvenue sur Suji !',
    message: `Bonjour ${args.firstName || ''}, votre compte a été créé avec succès. Complétez votre profil pour commencer.`,
    data: { type: 'welcome', isNewAccount: true },
    read: false,
    actionUrl: '/dashboard?tab=profile',
    createdAt: now,
  });
  
  // Return the created user data
  const newUser = await ctx.db.get(id);
  return { user: newUser, supplier: null };
}

export const signUpBuyer = mutation({
  args: {
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    phone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    // S'assurer que l'utilisateur existe et a le type buyer
    await ensureUserHelper(ctx, { 
      user_type: 'user',
      firstName: args.firstName,
      lastName: args.lastName,
      phone: args.phone,
    });
    
    return { success: true };
  }
});

export const signUpSupplier = mutation({
  args: {
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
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
    business_type: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    // S'assurer que l'utilisateur existe et a le type supplier
    await ensureUserHelper(ctx, { 
      user_type: 'supplier', 
      phone: args.phone,
      firstName: args.firstName,
      lastName: args.lastName,
      // N.B. : ne pas passer args.email — l'identité users vient du token Clerk
      // (cf. ensureUserHelper) ; args.email reste l'email métier du fournisseur ci-dessous.
    });

    // Application-level enforcement: Check for existing supplier profile for this user
    const existingSupplier = await ctx.db
      .query("suppliers")
      .withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier))
      .first();
    
    // If supplier already exists, throw an error to prevent duplicate creation
    if (existingSupplier) {
      throw new Error("Un profil fournisseur existe déjà pour cet utilisateur");
    }

    // Default business hours
    const defaultBusinessHours = {
      monday: "08:00-18:00",
      tuesday: "08:00-18:00",
      wednesday: "08:00-18:00",
      thursday: "08:00-18:00",
      friday: "08:00-18:00",
      saturday: "09:00-17:00",
      sunday: "closed"
    };

    const now = new Date().toISOString();
    const id = await ctx.db.insert("suppliers", {
      userId: identity.tokenIdentifier,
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
      business_type: args.business_type,
      business_hours: defaultBusinessHours,
      rating: 0,
      reviews_count: 0n,
      verified: false,
      approved: false, // Set to false by default - requires admin approval
      featured: false, // Set to false by default - requires admin to feature
      created_at: now,
      updated_at: now,
    });

    if (getNimConfig(process.env as any)) {
      await ctx.scheduler.runAfter(0, internal.nimEmbeddings.embedSupplierSemantic, { supplierId: id });
    }

    return { id };
  }
});

export const ensureUser = mutation({
  args: {
    user_type: v.optional(v.string()),
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    phone: v.optional(v.string()),
    email: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return await ensureUserHelper(ctx, args);
  }
});

export const me = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    // Use the same email logic as in ensureUserHelper
    const userEmail = identity.email;
    
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", userEmail ?? ""))
      .first();

    const supplier = await ctx.db
      .query("suppliers")
      .withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier))
      .first();

    return { user, supplier };
  }
});

/**
 * Internal query: Get user by email (public internal for deduplication)
 */
export const getUserByEmailInternal = internalQuery({
  args: {
    email: v.string(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();
    return user;
  },
});

/**
 * Internal query: Get user by email
 */
export const _getUserByEmail = internalQuery({
  args: {
    email: v.string(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();
    return user;
  },
});

/**
 * Résultat de recherche d'utilisateurs (ciblage des notifications admin).
 * `userId` est la cible à passer aux mutations de notification : le
 * tokenIdentifier Clerk (identité réelle lue par getNotifications), avec
 * repli sur l'_id pour les users importés sans tokenIdentifier — ces
 * notifications sont repointées vers le tokenIdentifier à la première
 * connexion (cf. ensureUserHelper).
 */
export interface UserSearchResult {
  userId: string;
  name: string;
  email: string;
  user_type: string;
}

/**
 * Admin : rechercher des utilisateurs par nom ou email (formulaire de
 * notifications du dashboard). Recherche insensible à la casse.
 */
export const searchUsers = query({
  args: {
    query: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<UserSearchResult[]> => {
    const identity = await ctx.auth.getUserIdentity();
    // Auth pas encore prête (course au chargement) : vide plutôt qu'un throw
    if (!identity) return [];

    // Réservé aux administrateurs (même garde que sendAdminNotification).
    // Repli email : le doc users d'un admin créé via /admin/create n'a pas
    // de tokenIdentifier tant qu'il n'est pas repassé par choose-role
    // (ensureUserHelper) — comme les autres gardes admin du projet
    // (requireAdmin, getAdminStats, …), on accepte aussi le lookup email.
    let currentUser = await ctx.db
      .query("users")
      .withIndex("tokenIdentifier", (q) =>
        q.eq("tokenIdentifier", identity.tokenIdentifier)
      )
      .first();
    if (!currentUser && identity.email) {
      currentUser = await ctx.db
        .query("users")
        .withIndex("email", (q) => q.eq("email", identity.email))
        .first();
    }
    if (!currentUser?.is_admin && currentUser?.user_type !== "admin") {
      throw new Error("Non autorisé : administrateurs uniquement");
    }

    const search = args.query.trim();
    const needle = search.toLowerCase();
    if (needle.length < 2) return [];
    const limit = Math.min(args.limit ?? 10, 20);

    const toResult = (u: Doc<"users">): UserSearchResult => ({
      userId: u.tokenIdentifier || (u._id as unknown as string),
      name: [u.firstName, u.lastName].filter(Boolean).join(" ").trim(),
      email: u.email || "",
      user_type: u.user_type || "user",
    });

    // 1) Préfixe email via l'index (plage lexicographique)
    const emailMatches = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.gte("email", search).lt("email", search + "\uffff"))
      .take(limit);

    const results: UserSearchResult[] = emailMatches.map(toResult);
    const seen = new Set(emailMatches.map((u) => u._id.toString()));

    // 2) Nom ou email (insensible à la casse) — scan borné complémentaire,
    // même pattern que les autres recherches du projet (filtre JS sur take borné)
    if (results.length < limit) {
      const candidates = await ctx.db.query("users").take(2000);
      for (const u of candidates) {
        if (results.length >= limit) break;
        if (seen.has(u._id.toString())) continue;
        const hay = `${u.firstName || ""} ${u.lastName || ""} ${u.email || ""}`.toLowerCase();
        if (hay.includes(needle)) {
          seen.add(u._id.toString());
          results.push(toResult(u));
        }
      }
    }

    return results;
  },
});

/**
 * Admin : toutes les cibles de notification du bouton
 * « Envoyer à tous les utilisateurs » du dashboard.
 *
 * Renvoie TOUS les users (fournisseurs ET acheteurs), avec le même mapping
 * que searchUsers : tokenIdentifier Clerk, repli sur l'_id pour les users
 * importés sans tokenIdentifier — ces notifications sont repointées vers le
 * tokenIdentifier à la première connexion (cf. ensureUserHelper).
 */
export const getAllUserNotificationTargets = query({
  args: {},
  handler: async (ctx): Promise<string[]> => {
    const identity = await ctx.auth.getUserIdentity();
    // Auth pas encore prête (course au chargement) : vide plutôt qu'un throw
    if (!identity) return [];

    // Réservé aux administrateurs (garde identique à searchUsers : lookup
    // tokenIdentifier puis repli email — le doc d'un admin créé via
    // /admin/create n'a pas de tokenIdentifier avant le passage par
    // choose-role).
    let currentUser = await ctx.db
      .query("users")
      .withIndex("tokenIdentifier", (q) =>
        q.eq("tokenIdentifier", identity.tokenIdentifier)
      )
      .first();
    if (!currentUser && identity.email) {
      currentUser = await ctx.db
        .query("users")
        .withIndex("email", (q) => q.eq("email", identity.email))
        .first();
    }
    if (!currentUser?.is_admin && currentUser?.user_type !== "admin") {
      throw new Error("Non autorisé : administrateurs uniquement");
    }

    const users = await ctx.db.query("users").take(10000);

    // Dédup : des docs legacy peuvent partager le même tokenIdentifier —
    // chaque utilisateur ne doit recevoir qu'une seule notification.
    const seen = new Set<string>();
    const targets: string[] = [];
    for (const u of users) {
      const target = u.tokenIdentifier || (u._id as unknown as string);
      if (!seen.has(target)) {
        seen.add(target);
        targets.push(target);
      }
    }
    return targets;
  },
});

