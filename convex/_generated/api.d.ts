/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as adBanners from "../adBanners.js";
import type * as admin from "../admin.js";
import type * as adminImport from "../adminImport.js";
import type * as adminProductImport from "../adminProductImport.js";
import type * as categories from "../categories.js";
import type * as checkMigration from "../checkMigration.js";
import type * as crons from "../crons.js";
import type * as dashboard from "../dashboard.js";
import type * as emailLog from "../emailLog.js";
import type * as emailLogUtils from "../emailLogUtils.js";
import type * as emailTemplates from "../emailTemplates.js";
import type * as emails from "../emails.js";
import type * as embeddingBackfill from "../embeddingBackfill.js";
import type * as embeddings from "../embeddings.js";
import type * as htmlEscape from "../htmlEscape.js";
import type * as http from "../http.js";
import type * as init from "../init.js";
import type * as messages from "../messages.js";
import type * as migration from "../migration.js";
import type * as migrations from "../migrations.js";
import type * as moneroo from "../moneroo.js";
import type * as nimEmbeddings from "../nimEmbeddings.js";
import type * as notificationUtils from "../notificationUtils.js";
import type * as notifications from "../notifications.js";
import type * as payments from "../payments.js";
import type * as paymentsData from "../paymentsData.js";
import type * as paymentsProcessing from "../paymentsProcessing.js";
import type * as pricing from "../pricing.js";
import type * as productDictionary from "../productDictionary.js";
import type * as productMigration from "../productMigration.js";
import type * as productSourcing from "../productSourcing.js";
import type * as productTranslation from "../productTranslation.js";
import type * as products from "../products.js";
import type * as purchaseRequests from "../purchaseRequests.js";
import type * as quoteRequests from "../quoteRequests.js";
import type * as rateLimit from "../rateLimit.js";
import type * as recommendations from "../recommendations.js";
import type * as reviews from "../reviews.js";
import type * as searchNative from "../searchNative.js";
import type * as searchSuggestions from "../searchSuggestions.js";
import type * as searchTextBackfill from "../searchTextBackfill.js";
import type * as sendEmail from "../sendEmail.js";
import type * as statsOptimized from "../statsOptimized.js";
import type * as supplierFlow from "../supplierFlow.js";
import type * as supplierSearches from "../supplierSearches.js";
import type * as suppliers from "../suppliers.js";
import type * as suppliersInternal from "../suppliersInternal.js";
import type * as taxonomy from "../taxonomy.js";
import type * as translation from "../translation.js";
import type * as users from "../users.js";
import type * as verification from "../verification.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  adBanners: typeof adBanners;
  admin: typeof admin;
  adminImport: typeof adminImport;
  adminProductImport: typeof adminProductImport;
  categories: typeof categories;
  checkMigration: typeof checkMigration;
  crons: typeof crons;
  dashboard: typeof dashboard;
  emailLog: typeof emailLog;
  emailLogUtils: typeof emailLogUtils;
  emailTemplates: typeof emailTemplates;
  emails: typeof emails;
  embeddingBackfill: typeof embeddingBackfill;
  embeddings: typeof embeddings;
  htmlEscape: typeof htmlEscape;
  http: typeof http;
  init: typeof init;
  messages: typeof messages;
  migration: typeof migration;
  migrations: typeof migrations;
  moneroo: typeof moneroo;
  nimEmbeddings: typeof nimEmbeddings;
  notificationUtils: typeof notificationUtils;
  notifications: typeof notifications;
  payments: typeof payments;
  paymentsData: typeof paymentsData;
  paymentsProcessing: typeof paymentsProcessing;
  pricing: typeof pricing;
  productDictionary: typeof productDictionary;
  productMigration: typeof productMigration;
  productSourcing: typeof productSourcing;
  productTranslation: typeof productTranslation;
  products: typeof products;
  purchaseRequests: typeof purchaseRequests;
  quoteRequests: typeof quoteRequests;
  rateLimit: typeof rateLimit;
  recommendations: typeof recommendations;
  reviews: typeof reviews;
  searchNative: typeof searchNative;
  searchSuggestions: typeof searchSuggestions;
  searchTextBackfill: typeof searchTextBackfill;
  sendEmail: typeof sendEmail;
  statsOptimized: typeof statsOptimized;
  supplierFlow: typeof supplierFlow;
  supplierSearches: typeof supplierSearches;
  suppliers: typeof suppliers;
  suppliersInternal: typeof suppliersInternal;
  taxonomy: typeof taxonomy;
  translation: typeof translation;
  users: typeof users;
  verification: typeof verification;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  migrations: import("@convex-dev/migrations/_generated/component.js").ComponentApi<"migrations">;
};
