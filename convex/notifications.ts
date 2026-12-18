import { v } from 'convex/values';
import { query, mutation } from './_generated/server';
import type { Doc } from './_generated/dataModel';

// Get all notifications for the current user
export const getNotifications = query({
  args: {
    limit: v.optional(v.number()),
    onlyUnread: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<Doc<'notifications'>[]> => {
    // Identité Clerk : userId au format tokenIdentifier,
    // comme toutes les écritures de notifications.
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      // Auth pas encore prête (course au chargement) : liste vide, comme
      // getUnreadCount. La souscription repart dès que l'authentification arrive.
      return [];
    }

    const userId = identity.tokenIdentifier;

    let notifications;
    const limit = Math.min(args.limit ?? 50, 200);
    if (args.onlyUnread) {
      notifications = await ctx.db
        .query('notifications')
        .withIndex('userId_read', (q) => q.eq('userId', userId).eq('read', false))
        .order('desc')
        .take(limit);
    } else {
      notifications = await ctx.db
        .query('notifications')
        .withIndex('userId', (q) => q.eq('userId', userId))
        .order('desc')
        .take(limit);
    }

    return notifications;
  },
});

// Get unread notification count
export const getUnreadCount = query({
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return 0;
    }

    const userId = identity.tokenIdentifier;

    const notifications = await ctx.db
      .query('notifications')
      .withIndex('userId_read', (q) => q.eq('userId', userId).eq('read', false))
      .take(1000);

    // Return capped count - for accurate counts at scale, use a denormalized counter
    return notifications.length < 1000 ? notifications.length : 1000;
  },
});

// Create a notification (for internal use or admin)
export const createNotification = mutation({
  args: {
    userId: v.string(),
    type: v.string(),
    title: v.string(),
    message: v.string(),
    data: v.optional(v.record(v.string(), v.any())),
    actionUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error('Not authenticated');
    }

    // Look up current user by tokenIdentifier
    const currentUser = await ctx.db
      .query('users')
      .withIndex('tokenIdentifier', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .first();

    // Check if user is admin or creating for themselves
    if (args.userId !== identity.tokenIdentifier && !currentUser?.is_admin) {
      throw new Error('Unauthorized to create notification for this user');
    }

    const notificationId = await ctx.db.insert('notifications', {
      userId: args.userId,
      type: args.type,
      title: args.title,
      message: args.message,
      data: args.data,
      read: false,
      actionUrl: args.actionUrl,
      createdAt: new Date().toISOString(),
    });

    return notificationId;
  },
});

// Mark notification as read
export const markAsRead = mutation({
  args: {
    notificationId: v.id('notifications'),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error('Not authenticated');
    }

    const notification = await ctx.db.get(args.notificationId);
    if (!notification) {
      throw new Error('Notification not found');
    }

    if (notification.userId !== identity.tokenIdentifier) {
      throw new Error('Unauthorized to modify this notification');
    }

    await ctx.db.patch(args.notificationId, { read: true });
    return true;
  },
});

// Mark all notifications as read
export const markAllAsRead = mutation({
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error('Not authenticated');
    }

    const notifications = await ctx.db
      .query('notifications')
      .withIndex('userId_read', (q) => q.eq('userId', identity.tokenIdentifier).eq('read', false))
      .collect();

    await Promise.all(
      notifications.map((n) => ctx.db.patch(n._id, { read: true }))
    );

    return notifications.length;
  },
});

// Delete notification
export const deleteNotification = mutation({
  args: {
    notificationId: v.id('notifications'),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error('Not authenticated');
    }

    const notification = await ctx.db.get(args.notificationId);
    if (!notification) {
      throw new Error('Notification not found');
    }

    if (notification.userId !== identity.tokenIdentifier) {
      throw new Error('Unauthorized to delete this notification');
    }

    await ctx.db.delete(args.notificationId);
    return true;
  },
});

// Create a contact request notification when a customer wants to contact a supplier
export const createContactRequest = mutation({
  args: {
    supplierUserId: v.string(),
    customerName: v.string(),
    customerEmail: v.optional(v.string()),
    customerPhone: v.optional(v.string()),
    message: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error('Not authenticated');
    }

    const currentUserId = identity.tokenIdentifier;

    // Create notification for supplier
    const notificationId = await ctx.db.insert('notifications', {
      userId: args.supplierUserId,
      type: 'contact_request',
      title: 'Nouvelle demande de contact',
      message: `${args.customerName} souhaite vous contacter${args.message ? `: "${args.message.substring(0, 100)}${args.message.length > 100 ? '...' : ''}"` : ''}`,
      data: {
        customerUserId: currentUserId,
        customerName: args.customerName,
        customerEmail: args.customerEmail,
        customerPhone: args.customerPhone,
        message: args.message,
      },
      read: false,
      actionUrl: '/dashboard?tab=notifications',
      createdAt: new Date().toISOString(),
    });

    return notificationId;
  },
});

// Garde admin des envois de notifications + auto-réparation du doc admin.
// Typage volontairement lâche (ctx/identity: any) — même style qu'ensureUserHelper (convex/users.ts).
async function requireAdminSender(ctx: any, identity: any) {
  let currentUser = await ctx.db
    .query('users')
    .withIndex('tokenIdentifier', (q: any) => q.eq('tokenIdentifier', identity.tokenIdentifier))
    .first();

  // Repli email : cf. users.searchUsers — le doc d'un admin créé via /admin/create
  // n'a pas de tokenIdentifier (ensureUserHelper ne s'exécute jamais pour lui,
  // la réconciliation de choose-role est court-circuitée par check-role). Au
  // premier envoi, on pose son tokenIdentifier réel et on repointe ses
  // notifications historiques adressées à l'_id du doc (invisibles sinon : 
  // getNotifications lit le tokenIdentifier).
  if (!currentUser && identity.email) {
    currentUser = await ctx.db
      .query('users')
      .withIndex('email', (q: any) => q.eq('email', identity.email))
      .first();

    if (currentUser && !currentUser.tokenIdentifier) {
      // Réconciliation one-shot : pose le tokenIdentifier réel…
      await ctx.db.patch(currentUser._id, {
        tokenIdentifier: identity.tokenIdentifier,
      });
      // …et repointe les notifications adressées à l'ancien _id.
      const legacyUserId = currentUser._id as unknown as string;
      try {
        const legacyNotifications = await ctx.db
          .query('notifications')
          .withIndex('userId', (q: any) => q.eq('userId', legacyUserId))
          .take(1000);
        for (const notification of legacyNotifications) {
          await ctx.db.patch(notification._id, {
            userId: identity.tokenIdentifier,
          });
        }
      } catch (reconcileError) {
        // Best-effort : sera retentée tant que le doc n'a pas son tokenIdentifier.
        console.error('Réconciliation tokenIdentifier admin échouée :', reconcileError);
      }
      currentUser = { ...currentUser, tokenIdentifier: identity.tokenIdentifier };
    }
  }

  if (!currentUser?.is_admin && currentUser?.user_type !== 'admin') {
    throw new Error('Unauthorized: Only admins can send notifications');
  }
  return currentUser;
}

// Résout l'identité réelle d'un destinataire de notification.
// searchUsers/getAllUserNotificationTargets renvoient `tokenIdentifier || _id` :
// si la cible est un _id de doc users (compte sans tokenIdentifier au moment
// de la recherche), la notification serait invisible pour son destinataire
// (getNotifications lit le tokenIdentifier). Si le doc a désormais un
// tokenIdentifier (ex. admin réconcilié par requireAdminSender), on l'utilise.
async function resolveRecipientUserId(ctx: any, userId: string): Promise<string> {
  // Un tokenIdentifier Clerk contient toujours '|' ou '://' (domaine + id).
  if (userId.includes('|') || userId.includes('://')) {
    return userId;
  }
  try {
    const doc = await ctx.db.get(userId);
    if (doc && (doc as any).tokenIdentifier) {
      return (doc as any).tokenIdentifier as string;
    }
  } catch {
    // Pas un _id de table valide (ex. 'anonymous', 'guest:…') : garder tel quel
  }
  return userId;
}

// Admin: Send custom notification to any user
export const sendAdminNotification = mutation({
  args: {
    userId: v.string(),
    title: v.string(),
    message: v.string(),
    type: v.optional(v.string()),
    actionUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error('Not authenticated');
    }

    // Garde admin + réconciliation du doc admin (repli email : cf. requireAdminSender)
    await requireAdminSender(ctx, identity);

    // Cible réelle : _id → tokenIdentifier si connu (cf. resolveRecipientUserId)
    const userId = await resolveRecipientUserId(ctx, args.userId);

    const notificationId = await ctx.db.insert('notifications', {
      userId,
      type: args.type || 'system',
      title: args.title,
      message: args.message,
      data: { sentByAdmin: true, adminId: identity.tokenIdentifier },
      read: false,
      actionUrl: args.actionUrl,
      createdAt: new Date().toISOString(),
    });

    return notificationId;
  },
});

// Admin: Send bulk notification to multiple users
export const sendBulkNotification = mutation({
  args: {
    userIds: v.array(v.string()),
    title: v.string(),
    message: v.string(),
    type: v.optional(v.string()),
    actionUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error('Not authenticated');
    }

    // Garde admin + réconciliation du doc admin (repli email : cf. requireAdminSender)
    await requireAdminSender(ctx, identity);

    // P1 : plafond de lot (avant : Promise.all non borné sur la liste client)
    if (args.userIds.length > 500) {
      throw new Error("Lot trop volumineux (500 destinataires maximum par appel)");
    }

    // Cibles réelles : _id → tokenIdentifier si connu (cf. resolveRecipientUserId)
    const userIds = await Promise.all(
      args.userIds.map((id) => resolveRecipientUserId(ctx, id))
    );

    const notificationIds = await Promise.all(
      userIds.map((userId) =>
        ctx.db.insert('notifications', {
          userId,
          type: args.type || 'system',
          title: args.title,
          message: args.message,
          data: { sentByAdmin: true, adminId: identity.tokenIdentifier, bulk: true },
          read: false,
          actionUrl: args.actionUrl,
          createdAt: new Date().toISOString(),
        })
      )
    );

    return notificationIds;
  },
});
