import { v } from "convex/values";
import { action, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";

/**
 * Internal query: Get approved suppliers with minimal fields (light version)
 * Only returns fields needed for search suggestions
 */
export const _getApprovedSuppliersLight = internalQuery({
  args: {},
  handler: async (ctx) => {
    const suppliers = await ctx.db
      .query("suppliers")
      .withIndex("approved", (q) => q.eq("approved", true))
      .take(1000); // P1 : home suggestions — borne réduite (3000 fournisseurs en prod, 1000 suffisent pour 100 termes/lieux)
    
    // Return only necessary fields to minimize bandwidth
    return suppliers.map(s => ({
      business_name: s.business_name,
      city: s.city,
      state: s.state,
      category: s.category,
    }));
  },
});

/**
 * Internal query: Get products with minimal fields (light version)
 * Only returns fields needed for search suggestions
 */
export const _getProductsLight = internalQuery({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 1000;
    const products = await ctx.db.query("products").take(limit);
    
    // Return only necessary fields to minimize bandwidth
    return products.map(p => ({
      name: p.name,
      category: p.category,
      supplierId: p.supplierId,
    }));
  },
});

/**
 * Internal query: Get active categories with minimal fields (light version)
 */
export const _getActiveCategoriesLight = internalQuery({
  args: {},
  handler: async (ctx) => {
    const categories = await ctx.db
      .query("categories")
      .withIndex("is_active", (q) => q.eq("is_active", true))
      .collect();
    
    // Return only necessary fields to minimize bandwidth
    return categories.map(c => ({
      name: c.name,
    }));
  },
});

// Internal query to get approved suppliers (full version for search with query)
export const getApprovedSuppliers = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("suppliers")
      .withIndex("approved", (q) => q.eq("approved", true))
      .collect();
  },
});

// Internal query to get all products
export const getAllProducts = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("products").collect();
  },
});

// Internal query to get active categories
export const getActiveCategories = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("categories")
      .withIndex("is_active", (q) => q.eq("is_active", true))
      .collect();
  },
});

// Internal query to get suppliers by category
export const getSuppliersByCategory = internalQuery({
  args: {
    category: v.string(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("suppliers")
      .withIndex("approved", (q) => q.eq("approved", true))
      .filter((q) => q.eq(q.field("category"), args.category))
      .take(10);
  },
});

/**
 * Get all search suggestions from the database - OPTIMIZED ACTION VERSION
 * Uses internal queries to minimize bandwidth
 * Returns unique values for: products, suppliers, categories, and locations
 */
export const getSearchSuggestions = action({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Number(args.limit ?? 100);

    // Use internal queries to fetch data server-side
    const suppliers = await ctx.runQuery(internal.searchSuggestions._getApprovedSuppliersLight, {});
    const products = await ctx.runQuery(internal.searchSuggestions._getProductsLight, { limit: 1000 });
    const categories = await ctx.runQuery(internal.searchSuggestions._getActiveCategoriesLight, {});

    // Extract unique supplier business names
    const supplierNames = suppliers
      .map(s => s.business_name)
      .filter((name): name is string => !!name && name.trim() !== '');

    // Extract unique product names
    const productNames = products
      .map(p => p.name)
      .filter((name): name is string => !!name && name.trim() !== '');

    // Extract unique category names
    const categoryNames = categories
      .map(c => c.name)
      .filter((name): name is string => !!name && name.trim() !== '');

    // Extract unique cities and states for location suggestions
    const cities = suppliers
      .map(s => s.city)
      .filter((city): city is string => !!city && city.trim() !== '');

    const states = suppliers
      .map(s => s.state)
      .filter((state): state is string => !!state && state.trim() !== '');

    // Combine all suggestions and remove duplicates
    const searchTerms = [...new Set([...supplierNames, ...productNames, ...categoryNames])];

    // Combine locations and remove duplicates
    const locations = [...new Set([...cities, ...states])];

    return {
      searchTerms: searchTerms.slice(0, limit),
      locations: locations.slice(0, limit),
      categories: categoryNames,
    };
  },
});
