import { mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";

// Helper function to check if user is admin
async function isAdmin(ctx: any) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return false;

  const user = await ctx.db
    .query("users")
    .withIndex("email", (q) => q.eq("email", identity.email ?? ""))
    .first();

  return user?.is_admin === true || user?.user_type === 'admin';
}

// Get all active categories (public query)
// Convex automatically caches this - cache invalidates when categories table changes
export const getAllCategories = query({
  args: {},
  handler: async (ctx) => {
    const allCategories = await ctx.db
      .query("categories")
      .collect();

    // Filter: include categories where is_active is true OR undefined (treat undefined as active)
    const categories = allCategories.filter(c => c.is_active !== false);

    // Sort by order field if available, otherwise by name
    return categories.sort((a, b) => {
      if (a.order !== undefined && b.order !== undefined) {
        return Number(a.order) - Number(b.order);
      }
      if (a.order !== undefined) return -1;
      if (b.order !== undefined) return 1;
      return a.name.localeCompare(b.name);
    });
  },
});

// Get all categories including inactive ones (admin only)
export const getAllCategoriesAdmin = query({
  args: {},
  handler: async (ctx) => {
    if (!(await isAdmin(ctx))) {
      throw new Error("Non autorisé - Admin uniquement");
    }

    const categories = await ctx.db
      .query("categories")
      .collect();

    return categories.sort((a, b) => {
      if (a.order !== undefined && b.order !== undefined) {
        return Number(a.order) - Number(b.order);
      }
      if (a.order !== undefined) return -1;
      if (b.order !== undefined) return 1;
      return a.name.localeCompare(b.name);
    });
  },
});

// Get filtered categories using indexes (admin only)
export const getFilteredCategories = query({
  args: {
    isActive: v.optional(v.boolean()),
    searchQuery: v.optional(v.string()),
    sortBy: v.optional(v.string()), // 'name', 'order', 'created_at'
    sortOrder: v.optional(v.string()), // 'asc', 'desc'
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error("Non autorisé - Admin uniquement");
    }

    const limit = args.limit ?? 1000;
    const sortBy = args.sortBy || 'order';
    const sortOrder = args.sortOrder || 'asc';
    let categories: any[] = [];

    // Use is_active index when possible
    if (args.isActive !== undefined) {
      categories = await ctx.db
        .query("categories")
        .withIndex("is_active", (q) => q.eq("is_active", args.isActive))
        .take(limit);
    } else {
      // Fetch all (admin wants filtering on the full dataset)
      categories = await ctx.db
        .query("categories")
        .take(limit);
    }

    // Apply search filter in memory if specified
    if (args.searchQuery && args.searchQuery.trim()) {
      const q = args.searchQuery.toLowerCase().trim();
      categories = categories.filter(c =>
        c.name?.toLowerCase().includes(q) ||
        c.description?.toLowerCase().includes(q)
      );
    }

    // Apply sorting
    categories.sort((a, b) => {
      let comparison = 0;
      switch (sortBy) {
        case 'name':
          comparison = (a.name || '').localeCompare(b.name || '');
          break;
        case 'created_at':
          comparison = (a.created_at || '').localeCompare(b.created_at || '');
          break;
        case 'order':
        default:
          if (a.order !== undefined && b.order !== undefined) {
            comparison = Number(a.order) - Number(b.order);
          } else if (a.order !== undefined) {
            comparison = -1;
          } else if (b.order !== undefined) {
            comparison = 1;
          } else {
            comparison = (a.name || '').localeCompare(b.name || '');
          }
          break;
      }
      return sortOrder === 'asc' ? comparison : -comparison;
    });

    return categories;
  },
});

// Add a new category (admin only)
export const addCategory = mutation({
  args: {
    name: v.string(),
    description: v.optional(v.string()),
    icon: v.optional(v.string()),
    image: v.optional(v.string()),
    is_active: v.optional(v.boolean()),
    order: v.optional(v.float64()),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error("Non autorisé - Admin uniquement");
    }

    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Non autorisé");

    // P1 : bornes de validation
    if (!args.name.trim() || args.name.length > 100) {
      throw new Error("Le nom de la catégorie doit contenir entre 1 et 100 caractères");
    }
    if (args.description && args.description.length > 1000) {
      throw new Error("La description est trop longue (1000 caractères maximum)");
    }

    // Check if category already exists
    const existing = await ctx.db
      .query("categories")
      .withIndex("name", (q) => q.eq("name", args.name))
      .first();

    if (existing) {
      throw new Error("Une catégorie avec ce nom existe déjà");
    }

    const now = new Date().toISOString();
    const userId = identity.tokenIdentifier;

    const id = await ctx.db.insert("categories", {
      name: args.name,
      description: args.description,
      icon: args.icon,
      image: args.image,
      is_active: args.is_active ?? true,
      order: args.order !== undefined ? args.order : undefined,
      created_at: now,
      created_by: userId,
    });

    return { id };
  },
});

// Update a category (admin only)
export const updateCategory = mutation({
  args: {
    id: v.id("categories"),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    icon: v.optional(v.string()),
    image: v.optional(v.string()),
    is_active: v.optional(v.boolean()),
    order: v.optional(v.float64()),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error("Non autorisé - Admin uniquement");
    }

    const { id, ...updates } = args;
    const category = await ctx.db.get(id);

    if (!category) {
      throw new Error("Catégorie non trouvée");
    }

    // P1 : bornes de validation
    if (updates.name !== undefined && (!updates.name.trim() || updates.name.length > 100)) {
      throw new Error("Le nom de la catégorie doit contenir entre 1 et 100 caractères");
    }
    if (updates.description !== undefined && updates.description.length > 1000) {
      throw new Error("La description est trop longue (1000 caractères maximum)");
    }

    // If name is being updated, check for duplicates
    if (updates.name && updates.name !== category.name) {
      const existing = await ctx.db
        .query("categories")
        .withIndex("name", (q) => q.eq("name", updates.name))
        .first();

      if (existing) {
        throw new Error("Une catégorie avec ce nom existe déjà");
      }
    }

    const patchData: any = {};
    if (updates.name !== undefined) patchData.name = updates.name;
    if (updates.description !== undefined) patchData.description = updates.description;
    if (updates.icon !== undefined) patchData.icon = updates.icon;
    if (updates.image !== undefined) patchData.image = updates.image;
    if (updates.is_active !== undefined) patchData.is_active = updates.is_active;
    if (updates.order !== undefined) patchData.order = updates.order;

    await ctx.db.patch(id, patchData);

    return { success: true };
  },
});

// Delete a category (admin only)
export const deleteCategory = mutation({
  args: {
    id: v.id("categories"),
  },
  handler: async (ctx, args) => {
    if (!(await isAdmin(ctx))) {
      throw new Error("Non autorisé - Admin uniquement");
    }

    const category = await ctx.db.get(args.id);
    if (!category) {
      throw new Error("Catégorie non trouvée");
    }

    // Check if any suppliers are using this category
    const suppliers = await ctx.db
        .query("suppliers")
        .filter((q) => q.eq(q.field("category"), category.name))
        .collect();

    for (const supplier of suppliers) {
      await ctx.runMutation(
        internal.admin.deleteSupplierCascade,
        {
          supplierId: supplier._id,
        }
      );
    }

    await ctx.db.delete(args.id);
    return { success: true };
  },
});

