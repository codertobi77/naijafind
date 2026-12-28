import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';
import { EMBEDDING_DIMENSIONS, SEMANTIC_EMBEDDING_DIMENSIONS } from "./embeddings";

export default defineSchema({
  // IDF corpus pour les embeddings (embeddingBackfill.computeCorpusIdf)
  embeddingIdf: defineTable({
    token: v.string(),
    idf: v.float64(),
  }).index("token", ["token"]),
  embeddingMeta: defineTable({
    key: v.string(),
    totalDocs: v.float64(),
    avgIdf: v.float64(),
  }).index("key", ["key"]),
  users: defineTable({
    email: v.optional(v.string()),
    phone: v.optional(v.string()),
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    user_type: v.optional(v.string()), // 'user' | 'supplier' | 'admin'
    is_admin: v.optional(v.boolean()),
    created_at: v.optional(v.string()),
    tokenIdentifier: v.optional(v.string()), // Auth provider ID (e.g., auth0|...)
  })
    .index("email", ["email"]) 
    .index("phone", ["phone"])
    .index("tokenIdentifier", ["tokenIdentifier"]),
  suppliers: defineTable({
    userId: v.string(), // id de l'utilisateur propriétaire
    business_name: v.string(),
    email: v.string(),
    phone: v.optional(v.string()),
    description: v.optional(v.string()),
    category: v.string(),
    address: v.optional(v.string()),
    city: v.string(),
    state: v.string(),
    country: v.optional(v.string()),
    location: v.optional(v.string()),
    website: v.optional(v.string()),
    rating: v.optional(v.float64()),
    reviews_count: v.optional(v.int64()),
    verified: v.boolean(),
    approved: v.boolean(), // Supplier approval status: false (pending approval), true (approved)
    featured: v.boolean(), // Featured business status: false (not featured), true (featured)
    logo_url: v.optional(v.string()),
    cover_image_url: v.optional(v.string()),
    image: v.optional(v.string()), // Profile image URL
    imageGallery: v.optional(v.array(v.string())), // Array of gallery image URLs
    business_hours: v.optional(v.record(v.string(), v.string())),
    social_links: v.optional(v.record(v.string(), v.string())),
    latitude: v.optional(v.float64()),
    longitude: v.optional(v.float64()),
    business_type: v.optional(v.string()), // 'products' or 'services'
    created_at: v.string(),
    updated_at: v.string(),
    claimStatus: v.optional(v.string()), // 'pending', 'approved', 'rejected'
    claimId: v.optional(v.string()), // Reference to supplierClaims
    // Abonnements & Vitrine (module de paiement Moneroo)
    subscriptionPlan: v.optional(v.string()), // 'basic' | 'premium' (absent = gratuit)
    subscriptionExpiresAt: v.optional(v.string()), // Date ISO de fin d'abonnement
    featuredUntil: v.optional(v.string()), // Date ISO de fin du statut Vitrine
    expiryReminderSentAt: v.optional(v.string()), // Date ISO du dernier rappel d'expiration envoyé (idempotence du cron)
    embedding: v.optional(v.array(v.float64())), // Recherche vectorielle locale (embeddings.ts ; backfill via embeddingBackfill)
    semanticEmbedding: v.optional(v.array(v.float64())), // Embeddings sémantiques externes NVIDIA NIM (nimEmbeddings.ts) — hors chemin chaud recherche
    searchText: v.optional(v.string()), // Doc de recherche dénormalisé (Muse Ember Phase 1 A)
    matchBoost: v.optional(v.float64()), // Feedback devis→poids (respondToQuoteRequest) : multiplicateur appris [-0.3, +0.5]
  })
    .index("userId", ["userId"])
    .index("approved", ["approved"])
    .index("featured", ["featured"])
    .index("approved_featured", ["approved", "featured"])
    .index("claimStatus", ["claimStatus"])
    .index("business_name", ["business_name"])
    .index("category", ["category"])
    .index("approved_category", ["approved", "category"])
    .index("city", ["city"])
    .index("state", ["state"])
    .searchIndex("searchByBusinessName", { searchField: "business_name", filterFields: ["approved", "category"] })
    .searchIndex("searchAllSuppliers", { searchField: "searchText", filterFields: ["approved", "category"] })
    .vectorIndex("searchByEmbedding", { vectorField: "embedding", dimensions: EMBEDDING_DIMENSIONS, filterFields: ["approved", "category"] })
    .vectorIndex("semanticByEmbedding", { vectorField: "semanticEmbedding", dimensions: SEMANTIC_EMBEDDING_DIMENSIONS, filterFields: ["approved", "category"] }),
  products: defineTable({
    supplierId: v.string(),
    name: v.string(),
    price: v.float64(),
    stock: v.int64(),
    status: v.string(),
    category: v.optional(v.string()),
    description: v.optional(v.string()),
    shortDescription: v.optional(v.string()), // Brief summary for search results
    images: v.optional(v.array(v.string())),
    keywords: v.optional(v.array(v.string())), // Search-optimized keywords
    originalLanguage: v.optional(v.string()), // Source language for translation: 'en', 'fr', etc.
    isSearchable: v.optional(v.boolean()), // Whether product appears in search results
    translations: v.optional(v.any()), // TEMPORARY: for migration cleanup only
    embedding: v.optional(v.array(v.float64())), // Recherche vectorielle locale (embeddings.ts ; backfill via embeddingBackfill)
    semanticEmbedding: v.optional(v.array(v.float64())), // Embeddings sémantiques externes NVIDIA NIM (nimEmbeddings.ts) — hors chemin chaud recherche
    searchText: v.optional(v.string()), // Doc de recherche dénormalisé (Muse Ember Phase 1 A)
    canonicalKey: v.optional(v.string()), // Taxonomie canonique (taxonomy.ts) : cluster de produits équivalents
    supplierMatchScore: v.optional(v.float64()), // Score d'auto-attribution fournisseur (0-1)
    supplierAssignedBy: v.optional(v.string()), // "auto-matching" | origine (traçabilité des attributions)
    created_at: v.string(),
    updated_at: v.string(),
  })
    .index("supplierId", ["supplierId"])
    .index("status", ["status"])
    .index("category", ["category"])
    .index("isSearchable", ["isSearchable"])
    .index("status_category", ["status", "category"])
    .index("canonicalKey", ["canonicalKey"])
    // P1 : index de recherche plein-texte (utilisé par searchNative en rappel fusionné au scan)
    .searchIndex("searchByName", { searchField: "name", filterFields: ["category", "status", "isSearchable"] })
    .searchIndex("searchAllProducts", { searchField: "searchText", filterFields: ["category", "status", "isSearchable"] })
    .vectorIndex("searchByEmbedding", { vectorField: "embedding", dimensions: EMBEDDING_DIMENSIONS, filterFields: ["category", "status", "isSearchable"] })
    .vectorIndex("semanticByEmbedding", { vectorField: "semanticEmbedding", dimensions: SEMANTIC_EMBEDDING_DIMENSIONS, filterFields: ["category", "status", "isSearchable"] }),
  reviews: defineTable({
    supplierId: v.string(),
    userId: v.string(),
    rating: v.float64(),
    comment: v.optional(v.string()),
    response: v.optional(v.string()),
    status: v.optional(v.string()),
    sourceLanguage: v.optional(v.string()), // Langue détectée du commentaire (ex: 'en', 'fr', 'es')
    created_at: v.string(),
  })
    .index("supplierId", ["supplierId"])
    .index("userId", ["userId"])
    .index("userId_supplierId", ["userId", "supplierId"])
    .index("created_at", ["created_at"]),
  categories: defineTable({
    name: v.string(),
    description: v.optional(v.string()),
    icon: v.optional(v.string()),
    image: v.optional(v.string()),
    is_active: v.optional(v.boolean()),
    order: v.optional(v.float64()),
    created_at: v.string(),
    created_by: v.optional(v.string()), // userId de l'admin qui a créé
  })
    .index("name", ["name"])
    .index("is_active", ["is_active"]),
  contacts: defineTable({
    name: v.string(),
    email: v.string(),
    subject: v.string(),
    message: v.string(),
    type: v.string(), // 'general' | 'supplier' | 'technical' | 'partnership' | 'feedback'
    status: v.string(), // 'pending' | 'in_progress' | 'resolved'
    created_at: v.string(),
  })
    .index("email", ["email"])
    .index("status", ["status"])
    .index("created_at", ["created_at"]),
  messages: defineTable({
    supplierId: v.string(),
    senderName: v.string(),
    senderEmail: v.string(),
    senderPhone: v.optional(v.string()),
    subject: v.string(),
    message: v.string(),
    status: v.string(), // 'unread' | 'read' | 'replied'
    created_at: v.string(),
  })
    .index("supplierId", ["supplierId"])
    .index("status", ["status"])
    .index("created_at", ["created_at"]),
  message_replies: defineTable({
    messageId: v.string(), // ID of the parent message in messages table
    senderType: v.string(), // 'supplier' | 'buyer'
    senderName: v.string(),
    message: v.string(),
    created_at: v.string(),
  })
    .index("messageId", ["messageId"])
    .index("created_at", ["created_at"]),
  verification_tokens: defineTable({
    userId: v.string(),
    email: v.string(),
    token: v.string(),
    type: v.string(), // 'email' | 'supplier_verification'
    expiresAt: v.string(),
    created_at: v.string(),
  })
    .index("token", ["token"])
    .index("userId", ["userId"])
    .index("email", ["email"]),
  password_reset_tokens: defineTable({
    userId: v.string(),
    email: v.string(),
    token: v.string(),
    expiresAt: v.string(),
    created_at: v.string(),
  })
    .index("token", ["token"])
    .index("email", ["email"]),
  verification_documents: defineTable({
    supplierId: v.string(),
    documentType: v.string(), // 'business_registration' | 'tax_certificate' | 'id_card' | 'proof_of_address'
    documentUrl: v.string(),
    documentName: v.string(),
    status: v.string(), // 'pending' | 'approved' | 'rejected'
    rejectionReason: v.optional(v.string()),
    uploadedAt: v.string(),
    reviewedAt: v.optional(v.string()),
    reviewedBy: v.optional(v.string()), // userId of admin who reviewed
  })
    .index("supplierId", ["supplierId"])
    .index("status", ["status"]),
  rate_limit_attempts: defineTable({
    identifier: v.string(), // email or IP address
    action: v.string(), // 'contact_form', 'supplier_message', etc.
    timestamp: v.number(),
  })
    .index("identifier_action", ["identifier", "action"])
    .index("timestamp", ["timestamp"]),
  // Newsletter subscriptions
  newsletter_subscriptions: defineTable({
    email: v.string(),
    // P1 : jeton de désinscription (liens email) — optionnel pour les
    // abonnements antérieurs au 2026-12-18 (désinscription par email seul).
    token: v.optional(v.string()),
    name: v.optional(v.string()),
    sector: v.optional(v.string()),
    status: v.string(), // 'active' | 'unsubscribed' | 'bounced'
    subscribedAt: v.string(),
    unsubscribedAt: v.optional(v.string()),
  })
    .index("email", ["email"])
    .index("status", ["status"]),
  // Notifications system for users and suppliers
  notifications: defineTable({
    userId: v.string(), // Recipient user ID
    type: v.string(), // 'order', 'review', 'message', 'system', 'verification', 'approval'
    title: v.string(),
    message: v.string(),
    data: v.optional(v.record(v.string(), v.any())), // Additional data (orderId, reviewId, etc.)
    read: v.boolean(),
    actionUrl: v.optional(v.string()), // Optional link to navigate to
    createdAt: v.string(),
  })
    .index("userId", ["userId"])
    .index("userId_read", ["userId", "read"])
    .index("createdAt", ["createdAt"]),
  // Ad banners for homepage and other pages
  ad_banners: defineTable({
    name: v.string(), // Banner name/title
    image: v.string(), // Image URL or base64
    link: v.optional(v.string()), // Optional click-through URL
    position: v.string(), // 'homepage_top', 'homepage_bottom', 'sidebar', etc.
    is_active: v.boolean(),
    order: v.optional(v.number()), // Display order
    start_date: v.optional(v.string()), // Optional start date (ISO string)
    end_date: v.optional(v.string()), // Optional end date (ISO string)
    created_at: v.string(),
    updated_at: v.string(),
  })
    .index("position", ["position"])
    .index("is_active", ["is_active"])
    .index("position_active", ["position", "is_active"]),
  // Supplier claims for business ownership verification
  supplierClaims: defineTable({
    supplierId: v.id("suppliers"),
    userId: v.string(),
    userEmail: v.string(),
    supplierEmail: v.string(),
    status: v.string(), // 'pending', 'approved', 'rejected'
    claimType: v.optional(v.union(v.literal("email_verified"), v.literal("manual_review"))),
    claimedAt: v.string(),
    verifiedAt: v.optional(v.string()),
    verifiedBy: v.optional(v.string()), // userId of admin who verified
    notes: v.optional(v.string()),
  })
    .index("supplierId", ["supplierId"])
    .index("userId", ["userId"])
    .index("status", ["status"]),
  // Bulk import jobs for tracking scheduled imports
  importJobs: defineTable({
    status: v.string(), // 'pending', 'processing', 'completed', 'failed'
    totalSuppliers: v.number(),
    processedSuppliers: v.number(),
    successCount: v.number(),
    errorCount: v.number(),
    errors: v.optional(v.array(v.object({ supplier: v.string(), error: v.string() }))),
    startedAt: v.string(),
    completedAt: v.optional(v.string()),
    scheduledBy: v.string(), // admin userId
  })
    .index("status", ["status"])
    .index("scheduledBy", ["scheduledBy"]),
  // Bulk import jobs for tracking scheduled product imports
  productImportJobs: defineTable({
    status: v.string(), // 'pending', 'processing', 'completed', 'failed'
    totalProducts: v.number(),
    processedProducts: v.number(),
    successCount: v.number(),
    errorCount: v.number(),
    errors: v.optional(v.array(v.object({ product: v.string(), error: v.string() }))),
    startedAt: v.string(),
    completedAt: v.optional(v.string()),
    scheduledBy: v.string(), // admin userId
  })
    .index("status", ["status"])
    .index("scheduledBy", ["scheduledBy"]),
  // Product import items - one row per product to import
  productImportItems: defineTable({
    jobId: v.id("productImportJobs"),
    name: v.string(),
    price: v.number(),
    stock: v.number(),
    status: v.string(), // 'pending', 'processing', 'completed', 'error'
    category: v.optional(v.string()),
    description: v.optional(v.string()),
    images: v.optional(v.array(v.string())),
    supplier_email: v.optional(v.string()),
    supplier_business_name: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    processedAt: v.optional(v.string()),
    createdAt: v.string(),
  })
    .index("jobId", ["jobId"])
    .index("jobId_status", ["jobId", "status"])
    .index("status", ["status"]),
  // Product import errors for detailed error tracking
  productImportErrors: defineTable({
    jobId: v.id("productImportJobs"), // Reference to the import job
    productName: v.string(), // Name of the product that failed
    supplierEmail: v.optional(v.string()), // Supplier email if provided
    supplierBusinessName: v.optional(v.string()), // Supplier business name if provided
    errorType: v.string(), // 'validation', 'not_found', 'duplicate', 'server_error', etc.
    errorMessage: v.string(), // Detailed error message
    rowData: v.optional(v.record(v.string(), v.any())), // The original data that failed
    createdAt: v.string(),
  })
    .index("jobId", ["jobId"])
    .index("errorType", ["errorType"])
    .index("createdAt", ["createdAt"]),
  // Global statistics counters
  // NOTE: The stats table has been removed. Stats are now calculated in real-time
  // using optimized actions in statsOptimized.ts for maximum accuracy.
  // This eliminates the need for cron jobs and ensures stats are always up-to-date.
  
  // stats: defineTable({ ... }) // REMOVED - use statsOptimized queries instead

  // ==========================================
  // PRODUCT-FIRST SOURCING SEARCH SYSTEM
  // ==========================================

  // ProductSupplierCandidate: Links products to potential suppliers with match scores
  productSupplierCandidates: defineTable({
    productId: v.id("products"),
    supplierId: v.id("suppliers"),
    matchScore: v.float64(), // Normalized score 0-1
    matchConfidence: v.union(v.literal("high"), v.literal("medium"), v.literal("low")),
    matchSource: v.union(v.literal("manual"), v.literal("rule_engine"), v.literal("ai_inference"), v.literal("import")),
    isApproved: v.boolean(),
    adminValidationScore: v.optional(v.float64()), // Manual admin adjustment 0-1
    // Match component scores for transparency
    categoryMatchScore: v.optional(v.float64()),
    keywordMatchScore: v.optional(v.float64()),
    countryMatchScore: v.optional(v.float64()),
    profileCompletenessScore: v.optional(v.float64()),
    createdAt: v.string(),
    updatedAt: v.string(),
  })
    .index("productId", ["productId"])
    .index("supplierId", ["supplierId"])
    .index("productId_approved", ["productId", "isApproved"])
    .index("supplierId_approved", ["supplierId", "isApproved"])
    .index("productId_score", ["productId", "matchScore"]),

  // QuoteRequest: Request for quotes from buyers
  quoteRequests: defineTable({
    productId: v.id("products"),
    quantity: v.optional(v.float64()),
    quantityUnit: v.optional(v.string()), // 'units', 'kg', 'liters', etc.
    message: v.string(),
    buyerName: v.string(),
    buyerEmail: v.string(),
    buyerPhone: v.optional(v.string()),
    buyerCountry: v.optional(v.string()),
    buyerCompany: v.optional(v.string()),
    preferredDeliveryDate: v.optional(v.string()),
    budgetRange: v.optional(v.string()), // 'low', 'medium', 'high' or custom
    status: v.union(v.literal("pending"), v.literal("sent"), v.literal("responded"), v.literal("closed")),
    createdAt: v.string(),
    updatedAt: v.string(),
    userId: v.optional(v.string()), // Optional: authenticated user who created request
  })
    .index("productId", ["productId"])
    .index("createdAt", ["createdAt"])
    .index("status", ["status"])
    .index("buyerEmail", ["buyerEmail"]),

  // QuoteRequestSupplier: Links quote requests to specific suppliers
  quoteRequestSuppliers: defineTable({
    quoteRequestId: v.id("quoteRequests"),
    supplierId: v.id("suppliers"),
    deliveryStatus: v.union(v.literal("pending"), v.literal("sent"), v.literal("delivered"), v.literal("failed")),
    responseStatus: v.union(v.literal("pending"), v.literal("viewed"), v.literal("responded"), v.literal("declined")),
    supplierMessage: v.optional(v.string()), // Response from supplier
    quotedPrice: v.optional(v.float64()),
    quotedCurrency: v.optional(v.string()),
    deliveryTimeDays: v.optional(v.int64()),
    createdAt: v.string(),
    updatedAt: v.string(),
  })
    .index("quoteRequestId", ["quoteRequestId"])
    .index("supplierId", ["supplierId"])
    .index("quoteRequestId_supplierId", ["quoteRequestId", "supplierId"])
    .index("responseStatus", ["responseStatus"]),

  // ProductTranslation: Multilingual support for product data
  productTranslations: defineTable({
    productId: v.id("products"),
    language: v.string(), // 'en', 'fr', 'es', etc.
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    shortDescription: v.optional(v.string()),
    keywords: v.optional(v.array(v.string())), // Search-optimized keywords
    translatedAt: v.string(),
    translatedBy: v.optional(v.union(v.literal("deepl"), v.literal("manual"), v.literal("import"))),
    translationStatus: v.union(v.literal("pending"), v.literal("completed"), v.literal("failed")),
  })
    .index("productId_language", ["productId", "language"])
    .index("language", ["language"])
    .index("productId", ["productId"])
    .index("translationStatus", ["translationStatus"]),

  // Purchase Requests: Buyer requests for products/services (Simplified)
  purchaseRequests: defineTable({
    description: v.string(),
    quantity: v.number(),
    unit: v.string(),
    budget: v.optional(v.string()),
    whatsapp: v.string(),
    attachment: v.optional(v.string()), // File URL (image, document, video)
    // Champ legacy : présent sur des documents prod antérieurs (ex. data URL base64)
    // avant l'unification sur `attachment`. Conservé optionnel pour la validation du schéma.
    image: v.optional(v.string()),
    // Legacy fields - kept for backward compatibility but optional
    location: v.optional(v.string()),
    currency: v.optional(v.string()),
    additionalInfo: v.optional(v.string()),
    contactName: v.optional(v.string()),
    contactEmail: v.optional(v.string()),
    contactPhone: v.optional(v.string()),
    preferredDeliveryDate: v.optional(v.string()),
    // N° de suivi séquentiel, communiqué à l'utilisateur à la publication de sa
    // demande (écran de succès) et affiché dans le dashboard. Les lignes
    // antérieures au champ n'en ont pas (undefined).
    requestNumber: v.optional(v.number()),
    // Option de traitement : 'normal' (gratuit, 1 à 2 semaines) | 'xpress' (payant, 48-72h)
    processingOption: v.optional(v.union(v.literal('normal'), v.literal('xpress'))),
    expectedResponseAt: v.optional(v.string()), // Date ISO d'échéance (createdAt + 14j ou + 72h)
    status: v.string(), // 'pending', 'contacted', 'quoted', 'completed', 'cancelled'
    userId: v.string(),
    createdAt: v.string(),
    updatedAt: v.string(),
  })
    .index("userId", ["userId"])
    .index("status", ["status"])
    .index("createdAt", ["createdAt"])
    .index("requestNumber", ["requestNumber"]),

  // Supplier Search Tracking: Track what users are searching for
  supplierSearches: defineTable({
    query: v.string(),
    category: v.optional(v.string()),
    location: v.optional(v.string()),
    userId: v.optional(v.string()),
    ipAddress: v.optional(v.string()),
    resultsCount: v.number(),
    createdAt: v.string(),
  })
    .index("createdAt", ["createdAt"])
    .index("query", ["query"])
    .index("userId", ["userId"]),

  // Quotes: Supplier quotes for purchase requests
  quotes: defineTable({
    requestId: v.id("purchaseRequests"),
    supplierId: v.id("suppliers"),
    supplierName: v.string(),
    supplierEmail: v.string(),
    price: v.number(),
    currency: v.string(),
    deliveryTime: v.string(),
    message: v.string(),
    validUntil: v.optional(v.string()),
    status: v.string(), // 'pending', 'accepted', 'rejected', 'expired'
    createdAt: v.string(),
  })
    .index("requestId", ["requestId"])
    .index("supplierId", ["supplierId"])
    .index("status", ["status"]),

  // Payments: Payment records for subscriptions and purchases
  payments: defineTable({
    userId: v.string(),
    supplierId: v.optional(v.id("suppliers")),
    purchaseRequestId: v.optional(v.id("purchaseRequests")), // Paiement Xpress lié à une demande d'achat
    type: v.string(), // 'featured_upgrade', 'subscription', 'purchase', 'xpress_upgrade'
    amount: v.number(), // Montant dans l'unité principale de la devise (ex: 30000 = 30 000 NGN)
    currency: v.string(),
    status: v.string(), // 'pending', 'completed', 'failed', 'refunded'
    monerooPaymentId: v.string(),
    monerooCheckoutUrl: v.optional(v.string()),
    description: v.optional(v.string()),
    metadata: v.optional(v.record(v.string(), v.string())),
    guestEmail: v.optional(v.string()), // Email du payeur invité (Xpress sans compte)
    createdAt: v.string(),
    updatedAt: v.string(),
    paidAt: v.optional(v.string()),
    failedAt: v.optional(v.string()),
    refundReason: v.optional(v.string()),
  })
    .index("userId", ["userId"])
    .index("monerooPaymentId", ["monerooPaymentId"])
    .index("userId_status", ["userId", "status"])
    .index("status", ["status"])
    .index("type", ["type"])
    .index("purchaseRequestId", ["purchaseRequestId"]),

  // Commissions Xpress : 5% du prix payé pour chaque demande d'achat passée
  // en option Xpress (paiement confirmé). Une ligne par demande Xpress payée,
  // créée au moment de la confirmation du paiement (flux « xpress_upgrade » et
  // « xpress_new », cf. convex/purchaseRequests.ts). Le N° de demande est
  // dénormalisé : la ligne survit à la suppression de la demande
  // (piste d'audit financière).
  xpressCommissions: defineTable({
    requestId: v.id("purchaseRequests"), // Demande d'achat concernée
    requestNumber: v.optional(v.number()), // N° de suivi de la demande (dénormalisé)
    paymentId: v.optional(v.id("payments")), // Paiement Xpress confirmé correspondant
    paymentAmount: v.number(), // Prix payé pour l'option Xpress (ex : 15 000 XOF)
    commissionAmount: v.number(), // 5% du prix payé (ex : 750 XOF)
    currency: v.string(), // Devise du paiement
    createdAt: v.string(), // Date de confirmation du paiement
  })
    .index("requestId", ["requestId"])
    .index("requestNumber", ["requestNumber"])
    .index("createdAt", ["createdAt"]),

  // Journal d'envoi d'emails (module Resend) — une ligne par tentative d'envoi,
  // quel que soit le résultat (succès, échec API, configuration absente).
  email_log: defineTable({
    to: v.string(), // Adresse du destinataire
    subject: v.string(),
    status: v.string(), // 'sent' | 'failed'
    resendId: v.optional(v.string()), // ID Resend en cas de succès
    error: v.optional(v.string()), // Message d'erreur en cas d'échec
    createdAt: v.string(),
  })
    .index("status", ["status"])
    .index("createdAt", ["createdAt"]),
});
