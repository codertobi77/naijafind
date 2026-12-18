import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// ==========================================
// MODULE DE PAIEMENT MONEROO
// ==========================================

/**
 * Cron job (module Moneroo) : toutes les 30 minutes, re-vérifier auprès de
 * Moneroo les paiements en attente de plus de 15 minutes (filet de sécurité
 * si un webhook payment.success n'a pas été reçu).
 */
crons.interval(
  "sweepPendingPayments",
  { minutes: 30 },
  internal.payments.sweepPendingPayments,
  {}
);

/**
 * Cron job (module Moneroo) : une fois par jour, désactiver les statuts
 * Vitrine/abonnements expirés et notifier les fournisseurs concernés.
 */
crons.interval(
  "checkExpiredFeatured",
  { hours: 24 },
  internal.payments.checkExpiredFeatured,
  {}
);

/**
 * Cron job (module Moneroo) : une fois par jour, rappeler les fournisseurs
 * dont le statut Vitrine ou l'abonnement expire sous 3 jours
 * (notification in-app + email — idempotent via expiryReminderSentAt).
 */
crons.interval(
  "notifyExpiringSoon",
  { hours: 24 },
  internal.payments._notifyExpiringSoon,
  {}
);

/**
 * Cron job (P1) : purge quotidienne des tentatives rate-limit de plus de
 * 24h — sans cela, la table rate_limit_attempts ne fait que croître.
 */
crons.interval(
  "cleanupRateLimitAttempts",
  { hours: 24 },
  internal.rateLimit.cleanupOldAttempts,
  { olderThanMinutes: 1440 }
);

// NOTE (P1, 2026-12-18) : les anciens crons de stats (basés sur la table
// `stats`, supprimée du schéma) ont été retirés avec les modules
// convex/stats.ts et convex/statsCron.ts (code mort, jamais exécuté).
// Les statistiques sont calculées en temps réel par convex/statsOptimized.ts.

export default crons;
