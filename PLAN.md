# PLAN — Suji / NaijaFind : inventaire qualité/sécurité et plan d'action

> Document de travail créé le 2026-12-16 à partir de l'audit exhaustif de la codebase
> (backend `convex/` 52 fichiers / 21 123 lignes / 316 handlers, frontend `src/`
> ~36 000 lignes, infra/tests/scripts/docs). Toutes les preuves sont au format
> `fichier:ligne`. Vérifié par exécution : `bun run build` ✅, `bun run test:run`
> ✅ 45/45, `bunx tsc --noEmit` ❌ **667 erreurs**, santé Gortex 65/100 (grade C).

## 1. État des lieux (synthèse)

- **Bien** : module paiements Moneroo (prix 100 % serveur, webhook HMAC corps brut
  fail-closed, re-vérification statut, idempotence transactionnelle, sweep cron),
  helpers admin du cœur métier, vrais `internal*` du chemin critique, `escapeHtml`
  backend systématique sur les emails, lazy routing, i18n EN/FR, 0 secret committé,
  0 TODO/FIXME, Zod testé sur le contact.
- **Partiel** : performance (90 `.collect()`, 7 `.paginate()`, 0 `searchIndex`),
  validation/unicité applicative sans bornes, rate-limit branché paiements seulement,
  god components frontend (admin 4 310 l., dashboard 2 407 l.), triple système de
  data-fetching, a11y uploads/modales, CSP/HSTS absents, docs contradictoires.
- **Mal** : couche legacy/CLI/migration **publique sans authentification**
  (escalade de privilège, wipe de tables, Xpress gratuit), IDOR PII, XSS stockée
  Mapbox, 0 `Suspense`/ErrorBoundary, code mort massif (stats ×3 dont table fantôme,
  VirtualTable, SkeletonLoader, service-worker jamais enregistré), CI sans garde-fou,
  4 déploiements contradictoires, `tsc` rouge (667 erreurs dont `ctx.db`
  en *action* = crash runtime).

## 2. P0 — Sécurité critique et correctifs bloquants

### P0.1 Routes HTTP publiques sans authentification
- [ ] `POST /admin/create` promeut n'importe quel email en admin — `convex/http.ts:77-155`, `convex/admin.ts:26-73`
- [ ] `GET/POST /init`, `POST /categories/init` (commentée « admin only », aucun contrôle), `POST /suppliers/migrate-booleans` — `convex/http.ts:9-270`
- [ ] Décision : supprimer les routes, ou les protéger par un secret bootstrap (`BOOTSTRAP_SECRET`, fail-closed si absent) + mettre à jour les scripts appelants (`scripts/create-admin.js`, `scripts/init-categories.js`)

### P0.2 Escalade de privilège `users.ensureUser`
- [ ] Interdire `user_type:'admin'` et `is_admin` pilotés par le client ; email = identité uniquement (`args.email || identity.email` → identité seule) ; rôle forcé serveur — `convex/users.ts:14-53,256-267`

### P0.3 Couche migration/CLI publique → internal*
- [ ] `migration.ts` : `bulkImport` / `clearTable` / `getTableStats` en `internalMutation`/`internalQuery` (ou suppression) — `convex/migration.ts:8-141`
- [ ] `adminProductImport.importFromCLI` / `clearAllProductsCLI` en `internalAction` — `convex/adminProductImport.ts:599,687`
- [ ] `productMigration.*CLI` (×5) + `removeTranslationsField` en `internal*` — `convex/productMigration.ts:186,568,671,862,1091,1218`
- [ ] `suppliers.removeDuplicateSuppliers` destructive sans garde → `internalAction` ou garde admin réelle — `convex/suppliers.ts:1862`
- [ ] `init.initCategories` (mutation publique) et `init.getCategoryStats` (mutation au lieu de query) → `internal*` — `convex/init.ts:205-218`

### P0.4 « Internes » publics → vrais internal*
- [ ] `purchaseRequests._createPurchaseRequest` (Xpress gratuit, `userId` usurpable), `_createNotification` — `convex/purchaseRequests.ts:13,69`
- [ ] `supplierSearches._insertSearch` — `convex/supplierSearches.ts:36`
- [ ] `rateLimit.checkRateLimitInternal` / `recordAttemptInternal` (+ geler `recordAttempt`/`cleanupOldAttempts` publics) — `convex/rateLimit.ts:45-150`
- [ ] `statsOptimized._adminStatsInternal` / `_getCategoryStatsInternal` + action publique `calculateGlobalStatsAction` — `convex/statsOptimized.ts:38-50,326-357`
- [ ] `adBanners` : garde admin sur les 4 mutations — `convex/adBanners.ts:29-105`
- [ ]chercher tout appelant frontend de ces fonctions avant conversion (sinon casser l'UI)

### P0.5 IDOR / fuites PII
- [ ] `quoteRequests.getQuoteRequest` / `getBuyerQuoteRequests` : auth + ownership (acheteur par email d'identité, fournisseur impliqué, ou admin) — `convex/quoteRequests.ts:317,365`
- [ ] `messages.getMessageReplies` / `markMessageAsRead` / `replyToMessage` : contrôle d'appartenance au fil — `convex/messages.ts:76-168`
- [ ] `purchaseRequests.getPurchaseRequestById` : acheteur propriétaire ou fournisseur notifié/impliqué ou admin — `convex/purchaseRequests.ts:514`
- [ ] `supplierFlow.getPurchaseRequestDetail` : même filtre que ci-dessus — `convex/supplierFlow.ts:294`
- [ ] `verification.getVerificationStatus` : propriétaire ou admin — `convex/verification.ts:207`
- [ ] `createPurchaseRequest` : forcer `processingOption:'normal'` sauf paiement Xpress vérifié lié — `convex/purchaseRequests.ts:362,400`

### P0.6 Frontend
- [ ] Échapper les popups Mapbox `setHTML()` (helper `escapeHtml` frontend) — `src/pages/search/page.tsx:268,518,799`, `src/pages/supplier/page.tsx:271`, vérifier `contact/page.tsx:81`
- [ ] Ajouter `Suspense` + ErrorBoundary racine (27 routes lazy sans filet = écran blanc) — `src/router/index.ts`, `src/main.tsx`

### P0.7 Infra bloquante
- [ ] `public/manifest.json:8` invalide (`":="`) + lier le manifest dans `index.html`, retirer les screenshots inexistants
- [ ] Healthcheck Docker : `curl` absent de `nginx:alpine` → `wget` — `Dockerfile:65-66`, `docker-compose.yml:18`
- [ ] CI : ajouter un job gaté `test:run` (et `tsc` dès que le compteur repasse à 0) avant le build/push Docker — `.github/workflows/docker-ghcr.yml`

## 3. P1 — Robustesse et performance

- [ ] Bugs runtime : `ctx.db` en *action* (`productTranslation.ts:107,190`, `productSourcing.ts:563`, `quoteRequests.ts:550`, `searchNative.ts:597`), `ctx.runAction` en mutation (`reviews.ts:69`), cursor inutilisé (`searchNative.ts:69`), compteurs tronqués dashboard
- [ ] Stats : une seule implémentation (supprimer `stats.ts`/`statsCron.ts` morts, table fantôme `schema.ts:306`), réactiver ou supprimer les crons commentés (`crons.ts:52-101`)
- [ ] Recherche : une implémentation au lieu de 5, ajouter des `searchIndex`, supprimer les `collect()`/`take(10000)` silencieux (comptages faux)
- [ ] Validation : bornes de longueur/prix, statuts en unions littérales, FK en `v.id()` cohérentes, unicités robustes (`requestNumber` race)
- [ ] Rate-limit interne branché sur contact/newsletter/traduction ; jeton de désinscription newsletter ; purge schedulée de `rate_limit_attempts`
- [ ] Reviews : garde sur l'auteur (pas le fournisseur), anti auto-avis ; remboursement Moneroo révoquant vitrine/abonnement ; comparaison HMAC à temps constant (`http.ts:345`)
- [ ] `claimSupplier` : preuve d'email réelle, cohérence `userId` (`_id` vs `tokenIdentifier`)
- [ ] Bulk admin bornés (`deletePurchaseRequestsAdmin`, `sendBulkNotification`)
- [ ] Déploiement unique : aligner/supprimer Netlify (`dist`), PM2 (`dist`), `nginx.conf` (`suji.com`) sur Docker/`out/` ; CSP + HSTS nginx (+ héritage `location`) ; `USER` non-root ; pinner les images

### Suivi P1 (2026-12-18) — lot « bugs runtime + sécurité P1 » ✅

- **`ctx.db` en *action* éliminé partout** (0 erreur `tsc` de ce type) : aides `internalQuery` dédiées dans `productTranslation` (`_getProductById`), `productSourcing` (`_getRecomputeContext`), `quoteRequests` (`_collectQuoteStats` + contrôle d'accès fournisseur sur les stats), `searchNative` (`_listCategories`), `adminProductImport` (phase 2 de `clearAllProductsCLI` réécrite en batches paginés).
- **Reviews** : détection de langue planifiée (`_detectAndSetReviewLanguage`, champ `detectedLanguage` corrigé — il était lu comme `language`) ; garde séparée auteur/statut vs fournisseur/réponse vs admin ; suppression réservée auteur/admin ; anti auto-avis ; commentaire ≤ 2000 car.
- **Recherche** : curseurs réellement exploités (`paginate`) dans `_getProductsBatch`/`_getSuppliersBatch` + boucles de collecte des appelants (avant : 1er batch de 500 effectif, le reste du corpus invisible) ; filtre suggestions catégories corrigé (`|| is_active` retournait 3 catégories arbitraires).
- **Dashboard** : compteurs exhaustifs par pagination (avant : tronqués à 500).
- **Paiements** : révocation Vitrine/abonnement au remboursement (`_updateSupplierFeatured` : `featured` optionnel + `clearSubscription`) ; HMAC webhook comparé à temps constant.
- **Claims** : preuve d'email réelle (`email_verified` ⇒ email Clerk == email entreprise ; `manual_review` inchangé), refus des doublons pending, `claimedAt` serveur, approbation assignant le `tokenIdentifier` (avant : `_id` users, qui cassait les lookups du propriétaire).
- **Rate-limit** : formulaires publics (`contact_email`, `supplier_contact_email`, `newsletter_subscribe` — inline check+record car une mutation ne peut pas appeler d'action) et traductions DeepL (par sujet, bucket invité large, textes ≤ 10 000 car, logs de contenu supprimés) ; cron quotidien de purge `rate_limit_attempts` (> 24h).
- **Newsletter** : jeton de désinscription par abonné (schéma + génération/réactivation, liens welcome/campagne personnalisés, envoi individuel au lieu du batch, exigence du jeton quand présent ; les anciens abonnements sans jeton restent désinscriptibles par email seul). Plafonds bulk admin : suppressions ≤ 200/lot, notifications ≤ 500/lot.
- **Stats** : `convex/stats.ts` et `convex/statsCron.ts` **supprimés** (table fantôme, 0 appelant) + crons commentés retirés ; `statsOptimized.ts` reste l'implémentation unique.
- **Infra** : CSP + HSTS + Permissions-Policy dans `nginx-docker.conf` et `nginx.conf`, redéclarés dans les `location` statiques (héritage nginx), `X-XSS-Protection` retiré, pages d'erreur 500 → `index.html`.
- **Vérifié** : `tsc` 664 → **515** (0 erreur `ctx.db`/`runAction` ; le reste est pré-existant), build ✅, tests 45/45 ✅, déployé dev + prod, sondes `convex run` OK (suggestions, recherche sur corpus complet, traduction, jeton newsletter refusé sans jeton, `stats:*` introuvable).

**P1 différée — lot « Vercel only » (2026-12-18)** : consignes de déploiement respectées (aucun déploiement Convex sur ce lot).
- Fait et déployable via Vercel : bouton « Supprimer » retiré du dashboard fournisseur (le backend réserve la suppression à l'auteur/admin depuis la P1 précédente) ; configs de déploiement mortes supprimées (`netlify.toml`, `ecosystem.config.cjs`, `nginx.conf` racine) ; workflow Docker passé en **manuel uniquement** ; nouveau workflow dédié **`.github/workflows/deploy-vercel.yml`** (tests bloquants → `vercel build` → `deploy --prebuilt --prod`, chemins `convex/**` ignorés) ; intégration Git Vercel désactivée (`git.deploymentEnabled: false` dans `vercel.json`) — le workflow dédié devient le seul chemin automatique. **Secrets GitHub requis avant le premier run utile : `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`** (org/project issus du `.vercel/project.json` local).
- Dans le code mais **non déployé** sur ce lot (actifs au prochain déploiement Convex) : bornes de validation produits (prix/stock ≥ 0, nom 1-200, description ≤ 5000) et devis (noms/messages bornés, ≤ 50 fournisseurs, quantité > 0) ; fonction de backfill des jetons newsletter (`emails:_backfillNewsletterTokens`, idempotente — à lancer sur dev **et** prod après déploiement backend).
- Toujours différé : unification des 5 implémentations de recherche + `searchIndex` au schéma et validation généralisée complète (statuts en unions littérales, FK en `v.id()` cohérentes) — exigent un déploiement Convex, hors périmètre « Vercel only » ; passage nginx en utilisateur non-root/port 8080 (daemon Docker toujours inaccessible depuis cette session — `sudo` requiert un mot de passe ; les workers tournent déjà sous l'utilisateur `nginx`).
- **Lot recherche vectorielle + recommandations (2026-12-20)** : embeddings locaux déterministes 128-dim (`convex/embeddings.ts` : hachage FNV de mots + trigrammes, pondération TF par champ — nom ×3, catégorie/mots-clés ×2, description ×1 — normalisation L2 ; aucun service externe, la similarité est lexicale et non sémantique profonde, frontière assumée dans le module) stockés sur produits et fournisseurs (calculés à l'écriture : création/édition produit, profil et inscription fournisseur) avec index vectoriels Convex `searchByEmbedding` (filtres catégorie/statut/recherche et approuvé/catégorie) ; rappel vectoriel fusionné au scan dans `searchNative` (produits + fournisseurs, boost ≤ ×30 au-delà du seuil 0.2, best-effort try/catch) ; normalisation sans accents du scoring lexical (FR/EN : « telephone » trouve « Téléphone ») ; module canonique `convex/recommendations.ts` (`getSimilarProducts`, `getSimilarSuppliers` : vectoriel puis repli catégorie ; `getSuppliersForProduct` : candidats pré-calculés + scoring à la volée `calculateMatchScore` + repli vectoriel croisé plafonné au rôle de remplissage) ; backfill par lots (`embeddingBackfill`, idempotent) exécuté dev+prod (5 923 produits, 3 000 fournisseurs) ; frontend : page fournisseur branchée sur `getSimilarSuppliers`, section « Produits similaires » cliquable dans la modale produit. Déployé Convex dev+prod et Vercel (CLI manuel — les secrets du workflow dédié sont toujours absents). Limites connues : similarité lexicale seulement ; le repli croisé produit→fournisseurs est bruité entre domaines (plafonné, confiance basse affichée) ; l'embedding vit dans le document (+~1-3 Ko sur les lectures complètes).
- **Lot durcissement recherche (2026-12-28)** : embeddings v2 — synonymes FR/EN curatés (~40 groupes, bucket canonique partagé), variantes stem (pluriels), bigrammes de mots, trigrammes allégés (×0,25), pondération **IDF corpus** (tables `embeddingIdf`/`embeddingMeta` ; 10 035 jetons sur 8 923 documents ; calculée par `embeddingBackfill.computeCorpusIdf`, consommée par les écritures, le backfill et les requêtes) ; scoring lexical par **jetons entiers** dans `searchNative` (fin du préfixe 3 lettres et des substrings parasites : « montre » ne ramène plus « Money », « robe » ne ramène plus « wardrobe ») + expansion synonymes des mots-clés ; seuil vectoriel relevé (inclusion ≥ 0,45, boost `(vs−0,15)×25`). Mesuré avant/après sur le même jeu de 14 requêtes FR/EN (dev) : `telephone` — la colle détrônée par les vrais téléphones ; `montre`, `perruque`, `imprimante`, `vetement`, `voiture` propres ; `ciment` honnêtement vide au lieu de bruit. Déployé dev+prod (IDF + backfill v2 : 5 923 produits, 3 000 fournisseurs, sondes identiques des deux côtés). Piège rencontré : les objets Convex sont plafonnés à 1024 champs — `_getIdfForTokens` retourne un tableau d'entrées. Reste différé : embeddings sémantiques externes (aucune clé API configurée — point de branchement documenté dans `convex/embeddings.ts`), calibration fine au-delà du jeu de sondes.
- **Lot embeddings sémantiques NVIDIA NIM (2026-12-28, hors chemin chaud)** : provider externe **optionnel et inactif par défaut** (`convex/nimEmbeddings.ts` + helpers purs dans `embeddings.ts` : `getNimConfig`, `parseNimEmbeddingsResponse`, textes sémantiques) — la recherche produits/fournisseurs **ne l'appelle jamais** (latence/dépendance externes exclues du chemin requête ; les actions de recherche sont inchangées). Stockage : champ `semanticEmbedding` (1024 dim., modèle par défaut `nvidia/nv-embedqa-e5-v5`, validation stricte des dimensions à l'écriture) + index vectoriels `semanticByEmbedding` sur les deux tables. Alimentation **en arrière-plan uniquement** : planification à l'écriture (produit créé/édité, profil/inscription fournisseur — les mutations ne fetchent pas, elles schedulent une action) et backfill par lots (`backfillSemanticEmbeddings`, requis `NIM_API_KEY`|`NVIDIA_API_KEY`, `NIM_EMBED_MODEL`/`NIM_BASE_URL` optionnels pour NIM auto-hébergé). Consommation : `getSimilarProducts`/`getSimilarSuppliers` tentent le sémantique d'abord (vecteur déjà stocké, zéro réseau), repli local inchangé ; `semanticEmbedding` strippé des réponses publiques. Tests unitaires des helpers purs (+8). Déployé Convex dev+prod **sans clé** : backfill no-op explicite (`not_configured`) vérifié des deux côtés, recommandations locales inchangées. **Activation** : définir la clé sur les déploiements, lancer les deux backfills, vérifier les sondes similaires. Reste différé : matching de demandes par sémantique (arrière-plan post-paiement) et calibration sur corpus réel post-activation.
- **Lot calibration ciblée (2026-12-28)** : scoring lexical par jetons avec **poids de position** dans le nom (début ≫ fin — corrige `laptop` : le stand repasse devant le joystick « ...For PC Laptop »), **discount synonymes ×0,75**, **couverture des mots primaires** sur les requêtes multi-concepts (`score × (0,35 + 0,65 × couverture)` — « robe femme » ne hisse plus un produit ne matchant qu'un concept ambigu), bonus de phrase partielle réservé aux requêtes multi-mots (mono-mot « robe » ne matche plus « Robert »/« wardrobe »), groupes synonymes `femme/homme` ajoutés. Mesuré dev → prod : `laptop` stand n°1, `robe femme` — l'insecticide « Dress Force » sort du top (restent des accessoires mode, bruit de corpus lexical), `telephone`/`montre` inchangés. Déployé Convex dev+prod.
- **Lot durcissement mesuré (2026-12-28)** : harnais `scripts/eval-search.mjs` (13 requêtes FR/EN notées, hit@1/hit@3, `--prod` optionnel) — baseline dev 12/13 hit@1 → **13/13 après**, prod confirmée par re-sondes ciblées (2 échecs CLI réseau transitoires dans le run complet). Correctifs : pondération **IDF des mots-clés dans le scoring lexical** (produits + fournisseurs, facteur borné [0,5–2] appliqué par mot-clé via `_getIdfForTokens`), **tolérance typo** (distance d'édition ≤ 1 pour les jetons ≥ 5, nom/catégorie/description, fournisseurs inclus), **bonus de proximité** (concepts primaires adjacents dans le nom), embeddings portés à **256 dimensions** (index vectoriels recréés dev+prod, re-backfill complet 5 923 + 3 000 ; IDF inchangé). Piège : les objets Convex sont plafonnés à 1024 champs — `_getIdfForTokens` retourne un tableau d'entrées. Reste différé : embeddings sémantiques externes (clé non configurée), lemmatisation fine, calibration sur corpus réel au-delà du jeu de sondes.
- **Audit du cahier de Muse Ember (`/home/tobi/Architecture recherche suji`, 18/12) + Phase 1 A / Phase 2 (2026-12-28)** : vérification point par point — ✅ une seule engine (`searchNative` + adaptateurs), `searchIndex` + vectoriel, CTA Xpress unique ; ❌ restaient : doc dénormalisé multi-champs, notification de demande par substrings ad-hoc, latence 6–44 s (seuil B > 300 ms p95), `supplierId:"unassigned"` sur les 5 923 produits importés (0 fournisseur rattaché → conversion bloquée), aucune canonisation D / feedback devis→poids. Implémenté et déployé dev+prod : `searchText` dénormalisé (nom×2 + mots-clés + catégorie + description, normalisé) + `searchAllProducts`/`searchAllSuppliers` avec rappel **par jetons et synonymes en parallèle** (union, jamais de scan complet sur requête textuelle ; navigation bornée à 1 batch de 500), chargement fournisseurs en 1 appel groupé (fin du N+1), `_findMatchingSuppliers` v2 (rappel indexé + score décomposé `matchDetails` + couverture + top-N plafonné), backfill `searchText` (5 923 produits, 3 000 fournisseurs),/home suggestions borne réduite 5000→1000. Mesuré prod : mêmes résultats qu'avant, latence divisée de 6–44 s à 4,3–5,1 s dont ~4,5 s de overhead CLI → **~0,5 s serveur** (hors cold start). **Écarts résiduels documentés** : D (produits canoniques / clusters) et feedback devis→poids non implémentés ; rapport produit→fournisseur cassé à la source (import Jumia `supplierId:"unassigned"`, hors portée search) ; pas de Typesense (non nécessaire à ~9 k documents), pas d'embeddings sémantiques externes (clé non configurée).
- **Lot écarts D + relation (2026-12-28)** : (3) relation produit→fournisseur réparée — les produits importés en `supplierId:"unassigned"` (origine `adminProductImport` sans email fournisseur source) sont attribués par matching canonique (`assignUnassignedProducts` : candidats pré-calculés + scoring catégorie à la volée + repli vectoriel plafonné, seuil 0,55, garde catégorie exacte sauf score ≥0,75, dry-run par défaut, provenance `supplierAssignedBy:"auto-matching"` + `supplierMatchScore`, rollback `revertAutoAssignments`) : **4 931 assignés (83 %)**, 992 sous le seuil laissés orphelins ; produits désormais pourvus en recherche native (8/10 sur l'échantillon phone prod, vs 0/10 avant). (2) Taxonomie canonique légère : `canonicalKey` (jetons du nom canonicalisés synonymes/stems, triés, max 5) calculée à l'écriture + backfill dev+prod (5 923), index `canonicalKey` ; feedback devis→poids : `matchBoost` fournisseur appris sur `respondToQuoteRequest` (+0,03 répondu / −0,015 décliné, borné [−0,3, +0,5]) appliqué dans `_findMatchingSuppliers` et `getSuppliersForProduct`. Déployé Convex dev+prod. Reste différé : clustering supervisé complet, feedback par acceptation de devis, affichage de la rupture de score en admin.
- **Lot recherche (2026-12-20)** : `searchIndex` ajoutés (`products.searchByName` sur `name`, `suppliers.searchByBusinessName`), utilisés par le canonique `searchNative` en rappel fusionné au scan par mots-clés (union dédupliquée avant scoring, try/catch best-effort) ; surfaces mortes supprimées après vérification zéro appelant (frontend + interne) : module complet `productSearch.ts` (644 l.), `suppliers.searchSuppliersQuery`, `searchSuggestionsWithQuery*` (265 l.). Les surfaces vivantes aux comportements uniques sont **conservées telles quelles** et documentées comme legacy : `products.searchProducts` (inférence de catégories + snapshots fournisseurs par catégorie, page Produits), `suppliers.searchSuppliers` (tri distance géographique, page Recherche), `searchSuggestions.getSearchSuggestions` (termes/lieux/catégories de la home) — leur unification réelle exige une refonte produit des formes de résultats, pas une simple délégation. Déployé dev + prod ; backfill des jetons newsletter exécuté sur les deux (dev 7/7, prod 7/7) ; bornes de validation du lot précédent activées par ce déploiement.
- **Lot unification + validation généralisée (2026-12-20)** : adaptateurs délégants sur le canonique `searchNative` étendu (tri `name_desc`/`distance`, args géo haversine) — `suppliers.searchSuppliers` réhydrate les documents complets (signature et forme inchangées pour la page Recherche), `products.searchProducts` conserve filtre services + nom-contient + snapshots fournisseurs par catégorie sur la page servie (collecte paginée bornée ; `total` canonique documenté) ; `_getSupplierByIdInternal` implémenté (le canonique l'appelait déjà : le snapshot fournisseur des produits natifs était toujours `null`) ; helpers orphelins des anciennes implémentations supprimés (~1 000 lignes). Écart assumé : scoring canonique à la place de l'inférence par dictionnaire et du boost « catégories cibles ». Validation : statuts fermés produits (`active|inactive`) et demandes (`pending|contacted|quoted|completed|cancelled`, contrôles handler — schéma inchangé pour les données existantes), bornes profil fournisseur/devis/réponses/messages/catégories. Déployé dev + prod, sondes adaptateurs OK des deux côtés (docs complets, distance croissante, 50 snapshots). Reste différé : nginx non-root/port 8080 (daemon Docker toujours inaccessible depuis cette session).

## 4. P2 — Qualité et dette

- [ ] Extraire les god components (admin/dashboard/search/supplier), dédupliquer uploads ×4 et hooks recherche
- [ ] Unifier le data-fetching (Convex réactif **ou** React Query, pas les deux) ; brancher `VirtualTable`/`SkeletonLoader` ou les supprimer ; `service-worker` enregistré correctement ou supprimé
- [ ] A11y : `htmlFor`, `role="dialog"`/focus-trap, `aria-label` boutons icône, zones de drop focusables, contrastes
- [ ] Perf : `sourcemap:false`, lazy images généralisé, retirer hotlinks `readdy.ai`, code-split `recharts`/`xlsx` déjà dynamique à conserver
- [ ] Hygiène repo : trancher Bun (`bun.lock`) vs npm (`package-lock.json`), `.env.example`, `engines`/`.nvmrc`, retirer `scripts/Hotels Lagos.xlsx` de git, ajouter `out`/`*.jsonl` au `.dockerignore`, nettoyer les 11+ scripts orphelins et les commandes fantômes des docs, créer un `README.md`
- [ ] ESLint : créer une config effective + script `lint`, ou retirer les dépendances mortes

## 5. Suivi d'exécution P0

| Item | Statut | Détail |
|---|---|---|
| P0.1 Routes HTTP init/admin | ✅ Fait | Garde `BOOTSTRAP_SECRET` fail-closed sur `/init` (GET+POST), `/admin/create`, `/categories/init`, `/suppliers/migrate-booleans` (`convex/http.ts`) ; scripts `create-admin.js`/`init-categories.js` envoient `x-bootstrap-secret`. **Action équipe : `convex env set BOOTSTRAP_SECRET …` + même valeur dans `.env.local`, sinon les routes répondent 401 (voulu).** |
| P0.2 `ensureUser` | ✅ Fait | Email = identité Clerk uniquement ; rôles client limités à `user/buyer/supplier` ; `is_admin` jamais piloté par le client, jamais rétrogradé (`convex/users.ts`) |
| P0.3 Migration/CLI → internal* | ✅ Fait | `migration.ts` (3), `productMigration.*CLI` (5) + `removeTranslationsField`, `adminProductImport.*CLI` (2), `suppliers.removeDuplicateSuppliers`, `init.getCategoryStats` → `internal*`. `initCategories` reste publique mais gardée admin (utilisée par l'UI admin). `dedup-suppliers.js` réécrit via `convex run` |
| P0.4 Faux internes → internal* | ✅ Fait* | `_createPurchaseRequest`, `_createNotification`, `_insertSearch`, `checkRateLimitInternal`, `recordAttemptInternal`, `enforceRateLimit`, `cleanupOldAttempts`, `_getCategoryStatsInternal`, `_adminStatsInternal`, `calculateGlobalStatsAction` → vrais `internal*` ; garde admin sur `adBanners.*`. *Résidu assumé : `rateLimit.checkRateLimit`/`recordAttempt` restent publics car utilisés par la page contact — à migrer en P1 (action interne côté serveur) |
| P0.5 IDOR | ✅ Fait | `quoteRequests.getQuoteRequest/getBuyerQuoteRequests`, `messages.*` (3), `purchaseRequests.getPurchaseRequestById`, `supplierFlow.getPurchaseRequestDetail`, `verification.getVerificationStatus` : ownership vérifié ; `createPurchaseRequest` force `processingOption:'normal'` (Xpress = paiement vérifié uniquement) |
| P0.6 XSS Mapbox + Suspense/ErrorBoundary | ✅ Fait | `src/lib/escapeHtml.ts` appliqué aux 4 popups `setHTML()` + `categoryIcon` ; `ErrorBoundary` + `Suspense` racine (`src/router/index.tsx`, renommé depuis `.ts`) |
| P0.7 Manifest + healthcheck + CI | ✅ Fait* | `manifest.json` réparé (JSON valide, screenshots inexistants retirés) + lié dans `index.html` ; healthcheck `curl`→`wget` (Dockerfile + compose) ; job CI `verify` (tests bloquants) gatant le build Docker. *Typecheck CI en `continue-on-error` tant que `tsc` ≠ 0 (voir ci-dessous) |
| Vérification finale | ✅ Fait | `bun run build` ✅ · `bun run test:run` 45/45 ✅ · `tsc --incremental false` : **667 → 664 erreurs** (aucune nouvelle ; le reste est pré-existant = P1) · syntaxe scripts ✅ · manifest/YAML valides ✅ · `convex codegen` ✅ (a poussé les fonctions sur le déploiement **dev**, pas `--prod`) |

### Side-task 2026-12-18 — suppression de l'option gratuite ✅

- Formulaire public : plus de choix Normal/Xpress — Xpress unique (15 000 XOF), email toujours requis, soumission = checkout Moneroo immédiat.
- Backend : action publique `createPurchaseRequest` + `_createPurchaseRequest` **supprimées** ; `_createRequestFromXpressPayment` Xpress-only (+ commission systématique) ; fallback « paiement annulé → demande Normal » **supprimé** dans `paymentsProcessing` ; `retryXpressCheckout` relance un `xpress_new` depuis le payload stocké (branche legacy upgrade conservée pour les anciennes demandes Normal).
- Page de retour paiement : cas « annulé sans demande créée » avec bouton réessai (nouvelles clés `payment.xpress_failed_no_request_message` FR/EN).
- Conservés volontairement : champ `processingOption` au schéma, badges et upgrade payant des anciennes demandes Normal (legacy).
- Vérifié : build ✅, tests 45/45 ✅, `tsc` 664 = baseline (0 erreur sur fichiers touchés), déploiement dev + `convex run` (action gratuite introuvable, checkout Xpress fonctionnel).

### Environnements dev (staging) / prod (2026-12-18) ✅

- **Code** : version actuelle déployée sur Convex **prod** (`polished-hornet-11`) et **dev** (`zealous-lapwing-818`) — action gratuite absente des deux.
- **Env** : parité des noms utilisés par le code entre dev et prod (prod→dev : `CONTACT_EMAIL`, `DEEPL_API_KEY`, `FROM_EMAIL`, `MONEROO_SECRET_KEY` ; dev→prod : `BOOTSTRAP_SECRET`). Reste à définir des deux côtés : **`MONEROO_WEBHOOK_SECRET`** (absent des deux — le webhook Moneroo répond 500 fail-closed tant qu'il n'est pas défini).
- **Données** : snapshot prod importé dans dev (`--replace-all`, 49 153 documents) — stats dev ≡ prod (3 654 users, 3 000 fournisseurs, 5 923 produits, 2 478 vérifiés). Limite : les fichiers Convex storage ne sont pas inclus dans l'export (images externes Cloudinary inchangées).
- **Vercel** : Production → backend prod ; Preview & Development → backend dev (staging), même clé Clerk partout. Vérifié par les bundles (prod : `polished-hornet`, preview : `zealous-lapwing`, clé `pk_live` présente dans les deux).
- **Mode d'emploi** : tester sur une Preview (branche ou `vercel deploy` sans `--prod`) pointe sur le staging dev, miroir de la prod ; ne jamais importer de données dans prod sans export préalable.

### Résidus P0 connus (hors périmètre de ce lot, voir P1)

- `claimSupplier` (preuve d'email jetée), table `stats` fantôme + `statsCron` mort,
  `ctx.db` en *action* (`productTranslation`, `productSourcing`, `quoteRequests`
  stats…), `reviews.createReview` `runAction` en mutation : inchangés, en P1.
- Les actions CLI converties en `internalAction` supposent que `convex run`
  (crédentiels admin du déploiement) les invoque — à confirmer au premier usage
  ops (`bun run dedup:suppliers`, `bun run migrate:products`).
- `convex codegen` a déployé les changements sur l'environnement dev lié à
  `.env.local` ; la mise en production suit le flux habituel (`convex deploy --prod`).
