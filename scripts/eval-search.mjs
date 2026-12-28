#!/usr/bin/env node
/**
 * Évaluation reproductible de la recherche canonique (dev par défaut).
 *
 * Usage :
 *   bun scripts/eval-search.mjs            # contre le déploiement dev (.env.local)
 *   bun scripts/eval-search.mjs --prod     # contre la prod Convex
 *
 * Pour chaque requête, on vérifie si le top-1 / top-3 contient un des jetons
 * attendus (normalisés sans accents, sous-chaîne du nom). Sert à comparer
 * avant/après un changement de scoring/embedding — pas un test CI (lent :
 * chaque requête passe par le CLI Convex).
 */
import { execFileSync } from "child_process";

const prod = process.argv.includes("--prod");

const PRODUCT_QUERIES = [
  { q: "telephone", expect: ["phone", "telephone"] },
  { q: "phone case", expect: ["phone case"] },
  { q: "chaussures running", expect: ["running", "sneaker", "shoes"] },
  { q: "robe femme", expect: ["dress", "robe"] },
  { q: "laptop", expect: ["laptop"] },
  { q: "montre", expect: ["watch", "montre"] },
  { q: "perruque", expect: ["wig"] },
  { q: "imprimante", expect: ["printer", "imprimante"] },
  { q: "ecouteurs bluetooth", expect: ["earbud", "headphone", "bluetooth"] },
  { q: "ciment", expect: [] }, // aucun ciment au catalogue : vide attendu
];

const SUPPLIER_QUERIES = [
  { q: "phone", expect: ["phone"] },
  { q: "voiture", expect: ["auto", "car", "automobile"] },
  { q: "beaute", expect: ["beauty", "beaute", "cosmetic"] },
  { q: "vetement", expect: ["clothing", "vetement", "clothes"] },
];

function fold(s) {
  return (s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

function convexRun(fn, args) {
  const cmd = ["bunx", "convex", "run", ...(prod ? ["--prod"] : []), fn, JSON.stringify(args)];
  try {
    const out = String(execFileSync(cmd[0], cmd.slice(1), { encoding: "utf-8", timeout: 300000 }));
    return JSON.parse(out.slice(out.indexOf("{")));
  } catch (e) {
    // Échec transitoire du CLI/réseau : compté comme miss, l'éval continue
    return { _error: String(e?.stderr || e?.message || e).slice(-200) };
  }
}

function evaluate(queries, fn, nameOf) {
  let hit1 = 0;
  let hit3 = 0;
  let judged = 0;
  for (const { q, expect } of queries) {
    const r = convexRun(fn, { q, limit: 3 });
    const items = r.products || r.suppliers || [];
    const names = items.map((x) => fold(nameOf(x)));
    const top1 = names[0] || "(aucun résultat)";
    if (expect.length === 0) {
      console.log(`  [${q}] total=${r.total ?? "?"} top1=${top1} (vide attendu)`);
      continue;
    }
    judged++;
    const ok1 = names.slice(0, 1).some((n) => expect.some((t) => n.includes(t)));
    const ok3 = names.some((n) => expect.some((t) => n.includes(t)));
    if (ok1) hit1++;
    if (ok3) hit3++;
    console.log(`  [${q}] hit@1=${ok1 ? "OK" : "KO"} hit@3=${ok3 ? "OK" : "KO"} top1=${top1}`);
  }
  console.log(`  => hit@1 ${hit1}/${judged} · hit@3 ${hit3}/${judged}`);
  return { judged, hit1, hit3 };
}

console.log(`\n=== Produits (${prod ? "PROD" : "DEV"}) ===`);
const p = evaluate(PRODUCT_QUERIES, "searchNative:searchProductsNative", (x) => x.name || "");
console.log(`\n=== Fournisseurs (${prod ? "PROD" : "DEV"}) ===`);
const s = evaluate(SUPPLIER_QUERIES, "searchNative:searchSuppliersNative", (x) => x.business_name || "");
const judged = p.judged + s.judged;
console.log(
  `\nTOTAL hit@1 ${p.hit1 + s.hit1}/${judged} · hit@3 ${p.hit3 + s.hit3}/${judged}`
);
