import { query, mutation, action, internalQuery, internalMutation } from "./_generated/server";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { embedProductWithCorpusIdf } from "./embeddingBackfill";
import { getNimConfig, productSearchText } from "./embeddings";
import { canonicalKeyForProduct } from "./taxonomy";

export const listProducts = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    const supplier = await ctx.db
      .query("suppliers")
      .withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier))
      .first();
    if (!supplier) throw new Error("Profil fournisseur non trouvé");

    const supplierId = supplier._id;
    const products = await ctx.db
      .query("products")
      .withIndex("supplierId", (q) => q.eq("supplierId", supplierId))
      .collect();

    return products;
  }
});

export const createProduct = mutation({
  args: {
    name: v.string(),
    price: v.float64(),
    stock: v.int64(),
    status: v.string(),
    category: v.optional(v.string()),
    description: v.optional(v.string()),
    images: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    const supplier = await ctx.db
      .query("suppliers")
      .withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier))
      .first();
    if (!supplier) throw new Error("Profil fournisseur non trouvé");

    // P1 : bornes de validation (avant : prix/stock négatifs et textes
    // illimités acceptés par l'API)
    if (args.price < 0) throw new Error("Le prix ne peut pas être négatif");
    if (args.stock < BigInt(0)) throw new Error("Le stock ne peut pas être négatif");
    if (args.status !== "active" && args.status !== "inactive") throw new Error("Statut invalide (active | inactive)");
    if (args.name.trim().length === 0 || args.name.length > 200) {
      throw new Error("Le nom du produit doit contenir entre 1 et 200 caractères");
    }
    if (args.description && args.description.length > 5000) {
      throw new Error("La description est trop longue (5000 caractères maximum)");
    }

    const now = new Date().toISOString();
    const id = await ctx.db.insert("products", {
      supplierId: supplier._id,
      name: args.name,
      price: args.price,
      stock: args.stock,
      status: args.status,
      category: args.category,
      description: args.description,
      images: args.images,
      isSearchable: true, // Automatically make active products searchable
      embedding: await embedProductWithCorpusIdf(ctx, args),
      searchText: productSearchText(args),
      canonicalKey: canonicalKeyForProduct(args),
      created_at: now,
      updated_at: now,
    });
    
    // Sémantique externe (arrière-plan uniquement, jamais bloquant)
    if (getNimConfig(process.env as any)) {
      await ctx.scheduler.runAfter(0, internal.nimEmbeddings.embedProductSemantic, { productId: id });
    }
    return { success: true, id };
  }
});

export const updateProduct = mutation({
  args: {
    id: v.id("products"),
    name: v.optional(v.string()),
    price: v.optional(v.float64()),
    stock: v.optional(v.int64()),
    status: v.optional(v.string()),
    category: v.optional(v.string()),
    description: v.optional(v.string()),
    images: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    const prod = await ctx.db.get(args.id);
    if (!prod) throw new Error("Produit introuvable");

    const supplier = await ctx.db.query("suppliers").withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier)).first();
    if (!supplier || prod.supplierId !== supplier._id) throw new Error("Accès refusé");

    // P1 : mêmes bornes qu'à la création, sur les champs fournis
    if (args.price !== undefined && args.price < 0) throw new Error("Le prix ne peut pas être négatif");
    if (args.stock !== undefined && args.stock < BigInt(0)) throw new Error("Le stock ne peut pas être négatif");
    if (args.status !== undefined && args.status !== "active" && args.status !== "inactive") throw new Error("Statut invalide (active | inactive)");
    if (args.name !== undefined && (args.name.trim().length === 0 || args.name.length > 200)) {
      throw new Error("Le nom du produit doit contenir entre 1 et 200 caractères");
    }
    if (args.description !== undefined && args.description.length > 5000) {
      throw new Error("La description est trop longue (5000 caractères maximum)");
    }

    await ctx.db.patch(args.id, {
      name: args.name ?? prod.name,
      price: args.price ?? prod.price,
      stock: args.stock ?? prod.stock,
      status: args.status ?? prod.status,
      category: args.category !== undefined ? args.category : prod.category,
      description: args.description !== undefined ? args.description : prod.description,
      embedding: await embedProductWithCorpusIdf(ctx, {
        name: args.name ?? prod.name,
        description: args.description !== undefined ? args.description : prod.description,
        shortDescription: prod.shortDescription,
        keywords: prod.keywords,
        category: args.category !== undefined ? args.category : prod.category,
      }),
      searchText: productSearchText({
        name: args.name ?? prod.name,
        description: args.description !== undefined ? args.description : prod.description,
        shortDescription: prod.shortDescription,
        keywords: prod.keywords,
        category: args.category !== undefined ? args.category : prod.category,
      }),
      canonicalKey: canonicalKeyForProduct({
        name: args.name ?? prod.name,
        keywords: prod.keywords,
      }),
      images: args.images !== undefined ? args.images : prod.images,
      updated_at: new Date().toISOString(),
    });
    if (getNimConfig(process.env as any)) {
      await ctx.scheduler.runAfter(0, internal.nimEmbeddings.embedProductSemantic, { productId: args.id });
    }
    return { success: true };
  }
});

// Query admin : lister tous les produits
export const listAllProductsAdmin = query({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    // Vérifier si admin
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email ?? ""))
      .first();
    if (!user || (!user.is_admin && user.user_type !== 'admin')) {
      throw new Error("Non autorisé - Admin uniquement");
    }
    // Limit to prevent bandwidth issues (default 100, max 500)
    const limit = Math.min(args.limit ?? 100, 500);
    const products = await ctx.db.query("products").take(limit);
    return products;
  },
});

// Query admin : get filtered products using indexes
export const getFilteredProducts = query({
  args: {
    status: v.optional(v.string()),
    category: v.optional(v.string()),
    supplierId: v.optional(v.string()),
    searchQuery: v.optional(v.string()),
    minPrice: v.optional(v.float64()),
    maxPrice: v.optional(v.float64()),
    sortBy: v.optional(v.string()), // 'name', 'price', 'created_at', 'stock'
    sortOrder: v.optional(v.string()), // 'asc', 'desc'
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    // Vérifier si admin
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", identity.email ?? ""))
      .first();
    if (!user || (!user.is_admin && user.user_type !== 'admin')) {
      throw new Error("Non autorisé - Admin uniquement");
    }

    const limit = Math.min(args.limit ?? 2000, 2000);
    const sortBy = args.sortBy || 'created_at';
    const sortOrder = args.sortOrder || 'desc';
    let products: any[] = [];

    // Use index-based filtering when possible
    if (args.status) {
      // Use status index
      products = await ctx.db
        .query("products")
        .withIndex("status", (q) => q.eq("status", args.status as string ?? ""))
        .take(limit);
    } else if (args.category) {
      // Use category index
      const category = args.category as string;
      products = await ctx.db
        .query("products")
        .withIndex("category", (q) => q.eq("category", category))
        .take(limit);
    } else if (args.supplierId) {
      // Use supplierId index
      products = await ctx.db
        .query("products")
        .withIndex("supplierId", (q) => q.eq("supplierId", args.supplierId!))
        .take(limit);
    } else {
      // No index filter, fetch all
      products = await ctx.db
        .query("products")
        .take(limit);
    }

    // Apply additional filters in memory
    if (args.category && !args.status) {
      products = products.filter(p => p.category === args.category);
    }
    if (args.supplierId && !args.status && !args.category) {
      products = products.filter(p => p.supplierId === args.supplierId);
    }
    if (args.status && args.category) {
      products = products.filter(p => p.category === args.category);
    }

    // Apply price range filter
    if (args.minPrice !== undefined) {
      products = products.filter(p => p.price >= args.minPrice!);
    }
    if (args.maxPrice !== undefined) {
      products = products.filter(p => p.price <= args.maxPrice!);
    }

    // Apply search filter
    if (args.searchQuery && args.searchQuery.trim()) {
      const q = args.searchQuery.toLowerCase().trim();
      products = products.filter(p =>
        p.name?.toLowerCase().includes(q) ||
        p.description?.toLowerCase().includes(q)
      );
    }

    // Apply sorting
    products.sort((a, b) => {
      let comparison = 0;
      switch (sortBy) {
        case 'name':
          comparison = (a.name || '').localeCompare(b.name || '');
          break;
        case 'price':
          comparison = (a.price || 0) - (b.price || 0);
          break;
        case 'stock':
          comparison = (a.stock || 0) - (b.stock || 0);
          break;
        case 'created_at':
        default:
          comparison = (a.created_at || '').localeCompare(b.created_at || '');
          break;
      }
      return sortOrder === 'asc' ? comparison : -comparison;
    });

    return products;
  },
});

export const deleteProduct = mutation({
  args: { id: v.id("products") },
  handler: async (ctx, { id }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    const prod = await ctx.db.get(id);
    if (!prod) throw new Error("Produit introuvable");

    const supplier = await ctx.db.query("suppliers").withIndex("userId", (q) => q.eq("userId", identity.tokenIdentifier)).first();
    if (!supplier || prod.supplierId !== (supplier._id as unknown as string)) throw new Error("Accès refusé");

    await ctx.db.delete(id);
    
    return { success: true };
  }
});

export const listProductsBySupplier = query({
  args: { supplierId: v.string() },
  handler: async (ctx, args) => {
    // Get supplier by ID to verify existence
    const supplier = await ctx.db.get(args.supplierId as Id<"suppliers">);
    if (!supplier) throw new Error("Supplier not found");
    
    // Get products for this supplier
    const products = await ctx.db
      .query("products")
      .withIndex("supplierId", (q) => q.eq("supplierId", args.supplierId))
      .collect();

    return products;
  }
});

/**
 * Internal query: base products loader for search
 * Uses indexes and returns only fields needed by searchProducts action.
 * Now supports filtering by inferred categories for better relevance.
 */

/**
 * Internal query: get product by ID for sourcing system
 */
export const _getProductByIdInternal = internalQuery({
  args: {
    id: v.id("products"),
  },
  handler: async (ctx, args) => {
    const product = await ctx.db.get(args.id);
    if (!product) return null;
    
    return {
      _id: product._id,
      name: product.name,
      description: product.description,
      category: product.category,
      keywords: product.keywords,
      status: product.status,
      isSearchable: product.isSearchable,
      images: product.images,
      supplierId: product.supplierId,
    };
  },
});
// Categories that are service-based and should be excluded from product search
const SERVICE_CATEGORIES = new Set([
  'hôtellerie',
  'hotellerie',
  'hotel',
  'hôtel',
  'hospitality',
  'tourism',
  'tourisme',
  'restaurant',
  'catering',
  'traiteur',
  'event',
  'événementiel',
  'evenementiel',
  'wedding',
  'mariage',
  'beauty salon',
  'salon de beauté',
  'hair salon',
  'coiffure',
  'spa',
  'wellness',
  'bien-être',
  'bien etre',
  'cleaning service',
  'nettoyage',
  'security',
  'sécurité',
  'consulting',
  'conseil',
  'audit',
  'legal',
  'avocat',
  'lawyer',
  'accounting',
  'comptabilité',
  'training',
  'formation',
  'education',
  'education',
  'transport service',
  'logistics service',
  'insurance',
  'assurance',
  'banking',
  'banque',
  'finance service',
  'real estate service',
  'immobilier service',
]);

const SERVICE_CATEGORIES_ARRAY = Array.from(SERVICE_CATEGORIES);
const serviceCategoryCache = new Map<string, boolean>();

// ==========================================
// KNOWLEDGE BASE: Category-Keyword Mapping
// Maps search keywords to potential product categories
// ==========================================
interface CategoryKeywordMap {
  [keyword: string]: string[];
}

// NB : chaque mot-clé ne doit apparaître qu'UNE seule fois ci-dessous.
// Un mot-clé ambigu (ex. 'oil' : alimentaire / pétrochimie / énergie /
// automobile) ne peut mapper qu'une seule paire de catégories — en cas de
// doublon, la dernière occurrence écrase silencieusement les précédentes
// (esbuild émet un warning « Duplicate key » à chaque deploy).
const CATEGORY_KEYWORDS: CategoryKeywordMap = {
  // Agroalimentaire
  'riz': ['Agroalimentaire', 'Céréales'],
  'rice': ['Agroalimentaire', 'Céréales'],
  'maïs': ['Agroalimentaire', 'Céréales'],
  'mais': ['Agroalimentaire', 'Céréales'],
  'corn': ['Agroalimentaire', 'Céréales'],
  'blé': ['Agroalimentaire', 'Céréales'],
  'ble': ['Agroalimentaire', 'Céréales'],
  'wheat': ['Agroalimentaire', 'Céréales'],
  'sorgho': ['Agroalimentaire', 'Céréales'],
  'millet': ['Agroalimentaire', 'Céréales'],
  'farine': ['Agroalimentaire', 'Transformation'],
  'flour': ['Agroalimentaire', 'Transformation'],
  'palm': ['Agroalimentaire', 'Huiles'],
  'soja': ['Agroalimentaire', 'Légumineuses'],
  'soy': ['Agroalimentaire', 'Légumineuses'],
  'arachide': ['Agroalimentaire', 'Légumineuses'],
  'groundnut': ['Agroalimentaire', 'Légumineuses'],
  'noix': ['Agroalimentaire', 'Fruits secs'],
  'nuts': ['Agroalimentaire', 'Fruits secs'],
  'fruit': ['Agroalimentaire', 'Fruits'],
  'légume': ['Agroalimentaire', 'Légumes'],
  'legume': ['Agroalimentaire', 'Légumes'],
  'vegetable': ['Agroalimentaire', 'Légumes'],
  'piment': ['Agroalimentaire', 'Condiments'],
  'pepper': ['Agroalimentaire', 'Condiments'],
  'tomate': ['Agroalimentaire', 'Légumes'],
  'tomato': ['Agroalimentaire', 'Légumes'],
  'oignon': ['Agroalimentaire', 'Légumes'],
  'onion': ['Agroalimentaire', 'Légumes'],
  'gingembre': ['Agroalimentaire', 'Épices'],
  'ginger': ['Agroalimentaire', 'Épices'],
  'manioc': ['Agroalimentaire', 'Tubercules'],
  'cassava': ['Agroalimentaire', 'Tubercules'],
  'igname': ['Agroalimentaire', 'Tubercules'],
  'yam': ['Agroalimentaire', 'Tubercules'],
  'patate': ['Agroalimentaire', 'Tubercules'],
  'banane': ['Agroalimentaire', 'Fruits'],
  'banana': ['Agroalimentaire', 'Fruits'],
  'ananas': ['Agroalimentaire', 'Fruits'],
  'pineapple': ['Agroalimentaire', 'Fruits'],
  'mangue': ['Agroalimentaire', 'Fruits'],
  'mango': ['Agroalimentaire', 'Fruits'],
  'cacao': ['Agroalimentaire', 'Cash crops'],
  'cocoa': ['Agroalimentaire', 'Cash crops'],
  'café': ['Agroalimentaire', 'Cash crops'],
  'coffee': ['Agroalimentaire', 'Cash crops'],
  'sucre': ['Agroalimentaire', 'Sucrerie'],
  'sugar': ['Agroalimentaire', 'Sucrerie'],
  'lait': ['Agroalimentaire', 'Produits laitiers'],
  'milk': ['Agroalimentaire', 'Produits laitiers'],
  'viande': ['Agroalimentaire', 'Élevage'],
  'meat': ['Agroalimentaire', 'Élevage'],
  'poisson': ['Agroalimentaire', 'Pêche'],
  'fish': ['Agroalimentaire', 'Pêche'],
  'poulet': ['Agroalimentaire', 'Élevage'],
  'chicken': ['Agroalimentaire', 'Élevage'],
  'œuf': ['Agroalimentaire', 'Élevage'],
  'oeuf': ['Agroalimentaire', 'Élevage'],
  'egg': ['Agroalimentaire', 'Élevage'],
  'miel': ['Agroalimentaire', 'Apiculture'],
  'honey': ['Agroalimentaire', 'Apiculture'],
  'jus': ['Agroalimentaire', 'Boissons'],
  'juice': ['Agroalimentaire', 'Boissons'],
  'bière': ['Agroalimentaire', 'Boissons'],
  'beer': ['Agroalimentaire', 'Boissons'],

  // Textile & Habillement
  'tissu': ['Textile', 'Habillement'],
  'fabric': ['Textile', 'Habillement'],
  'textile': ['Textile', 'Habillement'],
  'coton': ['Textile', 'Fibres'],
  'cotton': ['Textile', 'Fibres'],
  'wax': ['Textile', 'Habillement'],
  'pagne': ['Textile', 'Habillement'],
  'habillement': ['Textile', 'Habillement'],
  'clothing': ['Textile', 'Habillement'],
  'vêtement': ['Textile', 'Habillement'],
  'vetement': ['Textile', 'Habillement'],
  'mode': ['Textile', 'Habillement'],
  'fashion': ['Textile', 'Habillement'],
  'chaussure': ['Textile', 'Chaussures'],
  'shoe': ['Textile', 'Chaussures'],
  'sac': ['Textile', 'Maroquinerie'],
  'bag': ['Textile', 'Maroquinerie'],

  // Construction & BTP
  'ciment': ['Construction', 'Matériaux'],
  'cement': ['Construction', 'Matériaux'],
  'brique': ['Construction', 'Matériaux'],
  'brick': ['Construction', 'Matériaux'],
  'sable': ['Construction', 'Matériaux'],
  'sand': ['Construction', 'Matériaux'],
  'gravier': ['Construction', 'Matériaux'],
  'gravel': ['Construction', 'Matériaux'],
  'acier': ['Construction', 'Métallurgie'],
  'steel': ['Construction', 'Métallurgie'],
  'fer': ['Construction', 'Métallurgie'],
  'iron': ['Construction', 'Métallurgie'],
  'béton': ['Construction', 'Matériaux'],
  'beton': ['Construction', 'Matériaux'],
  'concrete': ['Construction', 'Matériaux'],
  'planche': ['Construction', 'Bois'],
  'plank': ['Construction', 'Bois'],
  'tuile': ['Construction', 'Couverture'],
  'tile': ['Construction', 'Couverture'],
  'tole': ['Construction', 'Couverture'],
  'tôle': ['Construction', 'Couverture'],
  'sheet': ['Construction', 'Couverture'],
  'carrelage': ['Construction', 'Finitions'],
  'plomberie': ['Construction', 'Équipements'],
  'plumbing': ['Construction', 'Équipements'],
  'électric': ['Construction', 'Équipements'],

  // Chimie & Plastique
  'engrais': ['Chimie', 'Agrochimie'],
  'fertilizer': ['Chimie', 'Agrochimie'],
  'pesticide': ['Chimie', 'Agrochimie'],
  'produit chimique': ['Chimie', 'Chimie industrielle'],
  'chemical': ['Chimie', 'Chimie industrielle'],
  'caoutchouc': ['Chimie', 'Caoutchouc'],
  'rubber': ['Chimie', 'Caoutchouc'],
  'peinture': ['Chimie', 'Peintures'],
  'paint': ['Chimie', 'Peintures'],
  'détergent': ['Chimie', 'Produits ménagers'],
  'detergent': ['Chimie', 'Produits ménagers'],
  'savon': ['Chimie', 'Produits ménagers'],
  'soap': ['Chimie', 'Produits ménagers'],
  'cosmétique': ['Chimie', 'Cosmétiques'],
  'cosmetic': ['Chimie', 'Cosmétiques'],
  'beauté': ['Chimie', 'Cosmétiques'],
  'beauty': ['Chimie', 'Cosmétiques'],
  'parfum': ['Chimie', 'Parfumerie'],
  'perfume': ['Chimie', 'Parfumerie'],

  // Électronique & Électricité
  'électronique': ['Électronique', 'Équipements'],
  'electronique': ['Électronique', 'Équipements'],
  'electronics': ['Électronique', 'Équipements'],
  'téléphone': ['Électronique', 'Télécommunications'],
  'telephone': ['Électronique', 'Télécommunications'],
  'phone': ['Électronique', 'Télécommunications'],
  'mobile': ['Électronique', 'Télécommunications'],
  'computer': ['Électronique', 'Informatique'],
  'ordinateur': ['Électronique', 'Informatique'],
  'laptop': ['Électronique', 'Informatique'],
  'tv': ['Électronique', 'Audiovisuel'],
  'télévision': ['Électronique', 'Audiovisuel'],
  'television': ['Électronique', 'Audiovisuel'],
  'radio': ['Électronique', 'Audiovisuel'],
  'électroménager': ['Électronique', 'Électroménager'],
  'electromenager': ['Électronique', 'Électroménager'],
  'appliance': ['Électronique', 'Électroménager'],
  'frigo': ['Électronique', 'Électroménager'],
  'refrigerator': ['Électronique', 'Électroménager'],
  'climatisation': ['Électronique', 'Électroménager'],
  'ac': ['Électronique', 'Électroménager'],
  'air conditioner': ['Électronique', 'Électroménager'],
  'panneau': ['Électronique', 'Énergie'],
  'panel': ['Électronique', 'Énergie'],
  'câble': ['Électronique', 'Câblerie'],
  'cable': ['Électronique', 'Câblerie'],
  'composant': ['Électronique', 'Composants'],
  'component': ['Électronique', 'Composants'],
  'carte': ['Électronique', 'Composants'],
  'board': ['Électronique', 'Composants'],
  'circuit': ['Électronique', 'Composants'],
  'led': ['Électronique', 'Éclairage'],
  'ampoule': ['Électronique', 'Éclairage'],
  'light': ['Électronique', 'Éclairage'],

  // Minerais & Mines
  'or': ['Mines', 'Minerais'],
  'gold': ['Mines', 'Minerais'],
  'diamant': ['Mines', 'Minerais'],
  'diamond': ['Mines', 'Minerais'],
  'pierre': ['Mines', 'Minerais'],
  'stone': ['Mines', 'Minerais'],
  'minerai': ['Mines', 'Minerais'],
  'ore': ['Mines', 'Minerais'],
  'coal': ['Mines', 'Énergie'],
  'zinc': ['Mines', 'Minerais'],
  'cuivre': ['Mines', 'Minerais'],
  'copper': ['Mines', 'Minerais'],
  'aluminium': ['Mines', 'Minerais'],
  'aluminum': ['Mines', 'Minerais'],
  'manganèse': ['Mines', 'Minerais'],
  'manganese': ['Mines', 'Minerais'],
  'nickel': ['Mines', 'Minerais'],
  'cobalt': ['Mines', 'Minerais'],
  'lithium': ['Mines', 'Minerais'],
  'granite': ['Mines', 'Pierres'],
  'marbre': ['Mines', 'Pierres'],
  'marble': ['Mines', 'Pierres'],
  'bauxite': ['Mines', 'Minerais'],

  // Énergie
  'énergie': ['Énergie', 'Production'],
  'energie': ['Énergie', 'Production'],
  'energy': ['Énergie', 'Production'],
  'pétrole': ['Énergie', 'Hydrocarbures'],
  'petrol': ['Énergie', 'Hydrocarbures'],
  'gaz': ['Énergie', 'Hydrocarbures'],
  'gas': ['Énergie', 'Hydrocarbures'],
  'solaire': ['Énergie', 'Renouvelable'],
  'solar': ['Énergie', 'Renouvelable'],
  'éolien': ['Énergie', 'Renouvelable'],
  'wind': ['Énergie', 'Renouvelable'],
  'biogaz': ['Énergie', 'Renouvelable'],
  'biogas': ['Énergie', 'Renouvelable'],
  'biomasse': ['Énergie', 'Renouvelable'],
  'biomass': ['Énergie', 'Renouvelable'],
  'électricité': ['Énergie', 'Distribution'],
  'electricity': ['Énergie', 'Distribution'],
  'générateur': ['Énergie', 'Équipements'],
  'generator': ['Énergie', 'Équipements'],
  'transfo': ['Énergie', 'Équipements'],
  'transformer': ['Énergie', 'Équipements'],

  // Transport & Logistique (produits uniquement)
  'véhicule': ['Automobile', 'Véhicules'],
  'vehicule': ['Automobile', 'Véhicules'],
  'vehicle': ['Automobile', 'Véhicules'],
  'voiture': ['Automobile', 'Véhicules'],
  'car': ['Automobile', 'Véhicules'],
  'moto': ['Automobile', 'Motos'],
  'motorcycle': ['Automobile', 'Motos'],
  'camion': ['Automobile', 'Poids lourds'],
  'truck': ['Automobile', 'Poids lourds'],
  'bus': ['Automobile', 'Transport'],
  'pièce': ['Automobile', 'Pièces détachées'],
  'piece': ['Automobile', 'Pièces détachées'],
  'part': ['Automobile', 'Pièces détachées'],
  'pneu': ['Automobile', 'Pneumatiques'],
  'pneumatic': ['Automobile', 'Pneumatiques'],
  'tire': ['Automobile', 'Pneumatiques'],
  'batterie': ['Automobile', 'Pièces'],
  'battery': ['Automobile', 'Pièces'],
  'huile': ['Automobile', 'Lubrifiants'],
  'oil': ['Automobile', 'Lubrifiants'],
  'lubrifiant': ['Automobile', 'Lubrifiants'],
  'lubricant': ['Automobile', 'Lubrifiants'],
  'équipement': ['Automobile', 'Accessoires'],
  'equipment': ['Automobile', 'Accessoires'],

  // Santé & Pharmacie
  'médicament': ['Pharmacie', 'Médicaments'],
  'medicament': ['Pharmacie', 'Médicaments'],
  'drug': ['Pharmacie', 'Médicaments'],
  'pharma': ['Pharmacie', 'Médicaments'],
  'vaccin': ['Pharmacie', 'Vaccins'],
  'vaccine': ['Pharmacie', 'Vaccins'],
  'dispositif médical': ['Médical', 'Dispositifs'],
  'medical device': ['Médical', 'Dispositifs'],
  'matériel médical': ['Médical', 'Équipements'],
  'medical equipment': ['Médical', 'Équipements'],
  'laboratoire': ['Médical', 'Laboratoire'],
  'laboratory': ['Médical', 'Laboratoire'],
  'test': ['Médical', 'Diagnostics'],
  'diagnostic': ['Médical', 'Diagnostics'],
  'masque': ['Médical', 'Protection'],
  'mask': ['Médical', 'Protection'],
  'gant': ['Médical', 'Protection'],
  'glove': ['Médical', 'Protection'],
  'seringue': ['Médical', 'Consommables'],
  'syringe': ['Médical', 'Consommables'],

  // Bois & Meuble
  'bois': ['Bois', 'Bois brut'],
  'wood': ['Bois', 'Bois brut'],
  'forêt': ['Bois', 'Exploitation'],
  'forest': ['Bois', 'Exploitation'],
  'meuble': ['Bois', 'Meubles'],
  'furniture': ['Bois', 'Meubles'],
  'contreplaqué': ['Bois', 'Panneaux'],
  'plywood': ['Bois', 'Panneaux'],
  'mdf': ['Bois', 'Panneaux'],
  'charbon': ['Bois', 'Combustible'],
  'charcoal': ['Bois', 'Combustible'],

  // Artisanat & Décoration
  'artisanat': ['Artisanat', 'Produits artisanaux'],
  'craft': ['Artisanat', 'Produits artisanaux'],
  'décoration': ['Artisanat', 'Décoration'],
  'decoration': ['Artisanat', 'Décoration'],
  'céramique': ['Artisanat', 'Céramiques'],
  'ceramic': ['Artisanat', 'Céramiques'],
  'poterie': ['Artisanat', 'Poterie'],
  'pottery': ['Artisanat', 'Poterie'],
  'tissage': ['Artisanat', 'Textile artisanal'],
  'weaving': ['Artisanat', 'Textile artisanal'],
  'cuir': ['Artisanat', 'Maroquinerie'],
  'leather': ['Artisanat', 'Maroquinerie'],
  'bijou': ['Artisanat', 'Bijouterie'],
  'jewelry': ['Artisanat', 'Bijouterie'],
  'perle': ['Artisanat', 'Bijouterie'],
  'bead': ['Artisanat', 'Bijouterie'],

  // Emballage
  'emballage': ['Emballage', 'Emballages'],
  'packaging': ['Emballage', 'Emballages'],
  'cardboard': ['Emballage', 'Carton'],
  'plastique': ['Emballage', 'Plastique'],
  'plastic': ['Emballage', 'Plastique'],
  'bouteille': ['Emballage', 'Bouteilles'],
  'bottle': ['Emballage', 'Bouteilles'],
  'sachet': ['Emballage', 'Sachets'],
  'pouch': ['Emballage', 'Sachets'],
  'étiquette': ['Emballage', 'Étiquettes'],
  'label': ['Emballage', 'Étiquettes'],

  // Papeterie
  'papier': ['Papeterie', 'Papier'],
  'paper': ['Papeterie', 'Papier'],
  'cahier': ['Papeterie', 'Fournitures'],
  'notebook': ['Papeterie', 'Fournitures'],
  'stylo': ['Papeterie', 'Fournitures'],
  'pen': ['Papeterie', 'Fournitures'],
  'carton': ['Papeterie', 'Carton'],

  // Import/Export général
  'import': ['Import/Export', 'Services'],
  'export': ['Import/Export', 'Services'],
  'commerce': ['Import/Export', 'Commerce'],
  'trading': ['Import/Export', 'Commerce'],
  'fret': ['Import/Export', 'Logistique'],
  'freight': ['Import/Export', 'Logistique'],
  'douane': ['Import/Export', 'Services'],
  'custom': ['Import/Export', 'Services'],
};

// Reverse mapping: category -> keywords
const REVERSE_CATEGORY_MAP: { [category: string]: string[] } = {};
for (const [keyword, categories] of Object.entries(CATEGORY_KEYWORDS)) {
  const kwLower = keyword.toLowerCase();
  for (const cat of categories) {
    if (!REVERSE_CATEGORY_MAP[cat]) {
      REVERSE_CATEGORY_MAP[cat] = [];
    }
    if (!REVERSE_CATEGORY_MAP[cat].includes(kwLower)) {
      REVERSE_CATEGORY_MAP[cat].push(kwLower);
    }
  }
}

/**
 * Check if a category is a service category (should be excluded from product search)
 */
function isServiceCategory(category: string | undefined): boolean {
  if (!category) return false;
  const catLower = category.toLowerCase().trim();

  const cached = serviceCategoryCache.get(catLower);
  if (cached !== undefined) return cached;

  const isService = SERVICE_CATEGORIES.has(catLower) ||
         SERVICE_CATEGORIES_ARRAY.some(sc => catLower.includes(sc));

  serviceCategoryCache.set(catLower, isService);
  return isService;
}

/**
 * Infer categories from search keywords using the knowledge base
 * Returns an array of category names that match the keywords
 */

/**
 * Calculate supplier relevance score based on product category and search query
 * Uses category matching, name/description similarity, and keyword extraction
 */
function calculateSupplierRelevanceScore(
  supplier: any,
  productCategory: string | undefined,
  searchKeywords: string[],
  productName: string,
  productDescription?: string
): { score: number; matchDetails: string[] } {
  let score = 0;
  const matchDetails: string[] = [];
  
  const supplierCategory = (supplier.category || '').toLowerCase();
  const supplierName = (supplier.business_name || '').toLowerCase();
  const supplierDesc = (supplier.description || '').toLowerCase();
  const prodCat = (productCategory || '').toLowerCase();
  const prodName = productName.toLowerCase();
  // Note: prodDesc available for future use
  
  // 1. CATEGORY MATCH (Highest priority - 40 points)
  if (prodCat && supplierCategory) {
    if (supplierCategory === prodCat) {
      score += 40;
      matchDetails.push('exact_category_match');
    } else if (supplierCategory.includes(prodCat) || prodCat.includes(supplierCategory)) {
      score += 30;
      matchDetails.push('partial_category_match');
    }
  }
  
  // 2. PRODUCT NAME MATCH IN SUPPLIER NAME/DESCRIPTION (20-25 points)
  // Extract key terms from product name (excluding common words)
  const productKeyTerms = prodName
    .split(/[\s,;:\-|\/\(\)\[\]\{\}_\*\.]+/)
    .filter(term => term.length > 2 && !['the', 'and', 'for', 'with', 'de', 'et', 'pour', 'avec'].includes(term));
  
  for (const term of productKeyTerms) {
    if (supplierName.includes(term)) {
      score += 25;
      matchDetails.push(`supplier_name_match:${term}`);
    }
    if (supplierDesc.includes(term)) {
      score += 15;
      matchDetails.push(`supplier_desc_match:${term}`);
    }
  }
  
  // 3. SEARCH KEYWORD MATCHES (10-15 points each)
  for (const keyword of searchKeywords) {
    if (keyword.length < 2) continue;
    const kw = keyword.toLowerCase();
    
    if (supplierName.includes(kw)) {
      score += 15;
      matchDetails.push(`keyword_name:${kw}`);
    }
    if (supplierDesc.includes(kw)) {
      score += 10;
      matchDetails.push(`keyword_desc:${kw}`);
    }
    if (supplierCategory.includes(kw)) {
      score += 12;
      matchDetails.push(`keyword_category:${kw}`);
    }
  }
  
  // 4. VERIFIED/APPROVED BOOST (10 points)
  if (supplier.verified && supplier.approved) {
    score += 10;
    matchDetails.push('verified_boost');
  }

  return { score, matchDetails };
}

/**
 * Enhanced keyword extraction with multi-word term support
 * Extracts both individual words and compound terms
 */
function extractSearchKeywords(query: string): string[] {
  if (!query) return [];
  
  const STOP_WORDS = new Set([
    "a","an","the","and","or","of","for","to","in","on","avec","pour","de","des","du","la","le","les","un","une","et","ou","dans","sur","je","tu","il","elle","nous","vous","ils","elles"
  ]);
  
  const normalized = query.toLowerCase().trim().replace(/\s+/g, " ");
  
  // Extract compound terms first (multi-word keywords from knowledge base)
  const compoundKeywords: string[] = [];
  const remainingText = normalized;
  
  // Sort compound terms by length (longest first) to match "dispositif médical" before "médical"
  const compoundTerms = Object.keys(CATEGORY_KEYWORDS)
    .filter(kw => kw.includes(' '))
    .sort((a, b) => b.length - a.length);
  
  let workingText = remainingText;
  for (const term of compoundTerms) {
    if (workingText.includes(term)) {
      compoundKeywords.push(term);
      workingText = workingText.replace(term, ' ');
    }
  }
  
  // Extract individual tokens from remaining text
  const tokens = workingText.split(/[\s,;:\-|\/\(\)\[\]\{\}_\*\.]+/);
  const singleKeywords = tokens.filter(
    (t) => t.length > 1 && !STOP_WORDS.has(t) && !/^\d+$/.test(t)
  );
  
  return [...new Set([...compoundKeywords, ...singleKeywords])];
}

/**
 * Calculate product relevance score based on name, description, and inferred categories
 */

/**
 * P1 (unification 2026-12-20) : le cœur de recherche est délégué au
 * canonique searchNative.searchProductsNative ; cette surface conserve ses
 * spécificités historiques par-dessus : filtre des catégories de services,
 * filtre nom-contient-la-requête, et snapshots fournisseurs par catégorie
 * (`supplier`/`potentialSuppliers` attendus par la page Produits).
 * Signature et forme de retour ({ products, total }) inchangées.
 * Écarts documentés : l'inférence de catégories par dictionnaire de
 * mots-clés et le seuil de score historique sont remplacés par le scoring
 * canonique (+ rappel index sur le nom) ; `total` est le total canonique
 * (pré-filtres service/nom) quand la collecte paginée s'arrête tôt, exact
 * quand le corpus filtré est entièrement collecté.
 */
export const searchProducts = action({
  args: {
    q: v.optional(v.string()),
    category: v.optional(v.string()),
    minPrice: v.optional(v.float64()),
    maxPrice: v.optional(v.float64()),
    verifiedSupplier: v.optional(v.boolean()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
    sortBy: v.optional(v.string()), // 'relevance' | 'price_asc' | 'price_desc' | 'newest'
  },
  handler: async (ctx, args) => {
    const limit = Number(args.limit ?? 20);
    const offset = Number(args.offset ?? 0);
    const sortBy = args.sortBy || "relevance";
    const hasQuery = !!(args.q && args.q.trim());
    const keywords = hasQuery ? extractSearchKeywords(args.q!) : [];
    const queryLower = hasQuery ? args.q!.toLowerCase().trim() : "";
    const explicitServiceCategory = !!args.category && isServiceCategory(args.category);

    const nativeSortBy: "relevance" | "price_asc" | "price_desc" | "newest" | "rating" =
      sortBy === "price_asc" || sortBy === "price_desc" || sortBy === "newest" || sortBy === "rating"
        ? sortBy
        : "relevance";

    // Collecte paginée bornée auprès du canonique (plafond 100/appel),
    // avec les filtres historiques appliqués chemin faisant.
    const collected: any[] = [];
    let nativeTotal = 0;
    let nativeOffset = 0;
    let exhausted = false;
    for (let round = 0; round < 10; round++) {
      const native = await ctx.runAction(internal.searchNative.searchProductsNative, {
        q: args.q,
        category: args.category,
        minPrice: args.minPrice,
        maxPrice: args.maxPrice,
        verifiedSupplier: args.verifiedSupplier,
        limit: 100,
        offset: nativeOffset,
        sortBy: nativeSortBy,
      });
      nativeTotal = native.total;
      for (const p of native.products as any[]) {
        if (!explicitServiceCategory && isServiceCategory(p.category)) continue;
        if (hasQuery && !(p.name || "").toLowerCase().includes(queryLower)) continue;
        collected.push(p);
      }
      if (collected.length >= offset + limit) break;
      if (!native.hasMore || native.products.length === 0) {
        exhausted = true;
        break;
      }
      nativeOffset += native.products.length;
    }

    const pageItems = collected.slice(offset, offset + limit);

    // Snapshots fournisseurs par catégorie (logique historique conservée,
    // limitée aux produits de la page servie)
    const categories = [...new Set(pageItems.map((p: any) => p.category).filter(Boolean))] as string[];
    const categoryToSuppliers = new Map<string, any[]>();
    await Promise.all(
      categories.map(async (cat) => {
        try {
          const candidates = await ctx.runQuery(
            internal.suppliers._getSuppliersByCategory,
            { category: cat, limit: 50 }
          );
          const isTargetService = isServiceCategory(cat);
          const filtered = isTargetService
            ? candidates
            : candidates.filter((s: any) => !isServiceCategory(s.category));
          const matchingProduct = pageItems.find((p: any) => p.category === cat);
          const scoredSuppliers = filtered.map((s: any) => {
            let score = 1;
            let matchDetails: string[] = ["fallback_match"];
            try {
              const result = calculateSupplierRelevanceScore(
                s,
                cat,
                keywords,
                matchingProduct?.name || "",
                matchingProduct?.description
              );
              score = result.score;
              matchDetails = result.matchDetails;
            } catch (err) {
              console.error(`Error calculating relevance score for supplier ${s._id}:`, err);
            }
            return { ...s, _supplierScore: score, _matchDetails: matchDetails };
          });
          scoredSuppliers.sort((a: any, b: any) => {
            const scoreDiff = (b._supplierScore || 0) - (a._supplierScore || 0);
            if (scoreDiff !== 0) return scoreDiff;
            const aVerified = a.verified && a.approved ? 1 : 0;
            const bVerified = b.verified && b.approved ? 1 : 0;
            if (bVerified !== aVerified) return bVerified - aVerified;
            const aRating = a.rating ?? 0;
            const bRating = b.rating ?? 0;
            if (bRating !== aRating) return bRating - aRating;
            return Number(b.reviews_count ?? 0) - Number(a.reviews_count ?? 0);
          });
          if (scoredSuppliers.length > 0) categoryToSuppliers.set(cat, scoredSuppliers);
        } catch (err) {
          console.error(`Error fetching suppliers for category "${cat}":`, err);
        }
      })
    );

    const products = pageItems.map((p: any) => {
      const { relevanceScore, supplier: _single, ...productData } = p;
      const list = (p.category && categoryToSuppliers.get(p.category)) || [];
      const supplierSnapshots = list.map((s: any) => ({
        id: s._id,
        name: s.business_name,
        rating: s.rating,
        reviews_count: s.reviews_count,
        verified: s.verified,
        location: s.location,
        city: s.city,
        state: s.state,
        category: s.category,
        matchScore: s._supplierScore || 0,
        matchConfidence:
          (s._supplierScore || 0) > 50 ? "high" : (s._supplierScore || 0) > 25 ? "medium" : "low",
      }));
      return {
        ...productData,
        supplier: supplierSnapshots[0] || null,
        potentialSuppliers: supplierSnapshots,
        relevanceScore: relevanceScore ?? 0,
      };
    });

    return { products, total: exhausted ? collected.length : nativeTotal };
  },
});

export const getProductsBySupplierIdInternal = internalQuery({
  args: {
    supplierId: v.string(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("products")
      .withIndex("supplierId", (q) => q.eq("supplierId", args.supplierId))
      .collect();
  },
});

/**
 * Internal mutation: Update product supplier ID
 */
export const updateProductSupplierInternal = internalMutation({
  args: {
    productId: v.string(),
    newSupplierId: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.productId as any, {
      supplierId: args.newSupplierId,
      updated_at: new Date().toISOString(),
    });
  },
});
