/**
 * Échappe les caractères HTML spéciaux avant interpolation dans un
 * `setHTML()` Mapbox / `innerHTML` (P0 : XSS stockée via les champs
 * fournisseur saisis par les utilisateurs).
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
