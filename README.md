# Edge CMF — Alternative Drupal headless, 100 % Edge

CMF Edge-natif conforme au cahier des charges v3, étendu en véritable alternative headless à Drupal : modélisation de contenu dynamique (équivalent Field UI), taxonomies, RBAC, admin UI, et API REST publique — le tout en micro-services Cloudflare Workers reliés par Service Bindings, typage strict de bout en bout (zéro `any`).

## Architecture

```
Visiteurs ──HTTPS──▶ apps/frontend  (Astro 7 SSR, Cloudflare Workers)   ← exposé, site public
Admins    ──HTTPS──▶ apps/admin     (Astro 7 + îlots Preact, Workers)   ← exposé, séparé du site
Apps externes ─HTTPS─▶ gateway-worker (REST /v1, clés API)              ← exposé (lecture seule)
                          │ Service Bindings (< 2ms, réseau interne)
                          ├──▶ content-worker  (types dynamiques, champs, taxonomies,
                          │                     nœuds — D1 "edge-cmf-content" + cache KV)
                          ├──▶ auth-worker     (JWT/RBAC, users — D1 "edge-cmf-users")
                          └──▶ media-worker    (R2 "edge-cmf-media" — ÉCRITURES seulement)

apps/frontend ──R2 direct (lecture seule)──▶ edge-cmf-media
```

`apps/frontend` binde le bucket R2 **directement** pour servir `/media/*` : le
reproxy vers `media-worker` ajoutait un saut interne par fichier (latence et CPU
d'un second isolat). Ce n'est pas une économie de requêtes facturées : en
forfait Standard, un appel par Service Binding n'est pas compté comme une
requête supplémentaire. La logique de diffusion
(ETag/304, Range/416, cache versionné) n'est pas dupliquée — elle vit dans
`@edge-cmf/media-worker/serve`, partagée par les deux. Les écritures (upload,
remplacement, suppression) restent l'apanage exclusif du `media-worker`, appelé
par l'admin : le type R2 exposé au front n'a ni `put` ni `delete`.

`apps/frontend` et `apps/admin` sont deux Workers Cloudflare indépendants
(Astro 7 + `@astrojs/cloudflare` v14 — Cloudflare Pages n'est plus supporté par
l'adaptateur depuis sa v13 ; migration effectuée), déployés séparément via
`wrangler deploy`, chacun avec ses propres Service Bindings : `apps/frontend`
ne parle qu'à `content-worker` (aucune SSR de données sensibles, thème résolu
côté serveur) ; `apps/admin` parle à `content-worker` et `auth-worker`, ne fait
aucun SSR de données (tout passe par des îlots Preact `client:only` + API JSON
`/api/*`).

Depuis Astro 6/l'adaptateur v13+, `astro dev` tourne directement sur le
runtime `workerd` réel (via le plugin Vite Cloudflare) et l'accès aux bindings
se fait par `import { env } from 'cloudflare:workers'` (l'ancienne API
`Astro.locals.runtime.env` a été supprimée). Les Service Bindings vers
`content-worker`/`auth-worker` sont démarrés automatiquement en dev via
`auxiliaryWorkers` dans `astro.config.mjs` — plus besoin de les lancer dans des
terminaux séparés pour développer sur `apps/frontend`/`apps/admin` seuls.

## Correspondance Drupal

| Drupal | Edge CMF |
|---|---|
| Node system | `content_nodes` + rendu SSR Astro |
| Content types + Field UI | Tables `content_types`/`fields`, validation Zod générée à la volée |
| Paragraphs | Types de paragraphes (`kind='paragraph'`, même Field API) + `node_paragraphs` ordonnés ; éditeur par blocs dans l'admin |
| Taxonomy | `vocabularies`/`terms`/`node_terms`, filtre `?term=` |
| Users + rôles | auth-worker : JWT, PBKDF2, rôles admin/editor/viewer |
| Cache tags | Cache API + version KV partagée (invalidation sur mutation) |
| JSON:API / headless | gateway-worker `/v1/*` (clés API, rate-limit, CORS, cache) |
| Admin UI | `apps/admin` (projet séparé) : contenu, types & champs, taxonomie, utilisateurs |

## Démarrage

```bash
npm install
npm run db:migrate:local        # crée les tables D1 locales (content + users)
cp apps/auth-worker/.dev.vars.example apps/auth-worker/.dev.vars   # puis éditer les secrets
npm run dev                     # tout lancer d'un coup (recommandé)
```

Avant chaque commit, deux commandes qui doivent passer :

```bash
npm run typecheck    # TS strict sur les 6 workspaces
npm test             # tests dans workerd (content, auth) + Node (media)
```

Ou 6 terminaux séparés (ports wrangler et inspecteurs distincts, déjà configurés) :

```bash
npm run dev:content    # 8701 — worker contenu (interne)
npm run dev:auth       # 8702 — worker auth (interne)
npm run dev:gateway    # 8703 — API publique /v1 (optionnel en dev)
npm run dev:media      # 8704 — worker médias R2 (interne)
npm run dev:front      # 4321 — site public (apps/frontend, Astro dev)
npm run dev:admin      # 4322 — admin (apps/admin, Astro dev)
```

Les Service Bindings se connectent automatiquement entre processus (`[connected]`).
En local, le site public pointe vers l'admin via `PUBLIC_ADMIN_URL` (défaut
`http://localhost:4322`) et l'admin pointe vers le site public via
`PUBLIC_SITE_URL` (défaut relatif/vide). Ces variables se définissent dans les
fichiers `.env`/`.dev.vars` respectifs de chaque app, ou en variables
d'environnement Cloudflare Pages en production.

### Premier admin (bootstrap)

```bash
curl -X POST http://localhost:8702/register \
  -H "content-type: application/json" \
  -H "x-setup-token: <SETUP_TOKEN de .dev.vars>" \
  -d '{"email":"admin@example.com","password":"motdepassefort","role":"admin"}'
```

Puis http://localhost:4322 → connexion → tout se gère depuis l'interface :
créer des types de contenu et leurs champs (texte, nombre, booléen, date, liste,
référence…), des types de paragraphes (composants réutilisables — deux fournis :
« Bloc de texte » et « Citation »), des vocabulaires et termes, des utilisateurs
et leurs rôles, et du contenu via des formulaires générés dynamiquement — y compris
la composition par blocs de paragraphes (ajout/retrait, validation par type).

## API headless publique (gateway)

Lecture seule, contenu publié uniquement : `GET /v1/nodes?type=&term=&limit=&offset=`,
`/v1/nodes/:slug`, `/v1/types`, `/v1/types/:id`, `/v1/vocabularies`.

Clé API requise (header `x-api-key`) sauf si `PUBLIC_API_OPEN = "1"`.

**La clé n'est jamais stockée en clair** : KV indexe son empreinte SHA-256, pour
qu'un listing du namespace ne suffise pas à usurper un consommateur.

```bash
CLE=$(openssl rand -hex 32)                                             # à transmettre au client
EMPREINTE=$(printf '%s' "$CLE" | openssl dgst -sha256 -hex | awk '{print $2}')
npx wrangler kv key put --binding=API_KEYS "apikey:$EMPREINTE" "nom-du-client"
echo "clé à transmettre : $CLE"                                          # affichée une seule fois

curl https://gateway-worker.<compte>.workers.dev/v1/nodes -H "x-api-key: $CLE"
```

CORS activé (préflight compris) : l'API est consommable depuis un navigateur.
Rate limiting natif Cloudflare, binding `[[ratelimits]]` : d'abord par IP avant
toute lecture KV, puis 100 req/60 s par clé — **par centre de données**, pas au
global.

## Provisionnement Cloudflare (une fois)

```bash
npx wrangler d1 create edge-cmf-content     # → id dans apps/content-worker/wrangler.toml
npx wrangler d1 create edge-cmf-users       # → id dans apps/auth-worker/wrangler.toml
npx wrangler kv namespace create CACHE_KV   # → id dans content, gateway, media ET frontend
npx wrangler kv namespace create API_KEYS   # → id dans apps/gateway-worker/wrangler.toml
npx wrangler r2 bucket create edge-cmf-media  # binder par media-worker (RW) et frontend (RO)
cd apps/auth-worker && npx wrangler secret put JWT_SECRET && npx wrangler secret put SETUP_TOKEN
```

## Actions requises après cette mise à jour

Dans l'ordre. Les trois premières sont **bloquantes** : sans elles, le
déploiement échoue ou l'API refuse toutes les clés.

### 1. Réinstaller et migrer

```bash
npm install                  # le front dépend désormais de @edge-cmf/media-worker
npm run db:migrate:local     # migration 0004 : index des requêtes de liste
npm test && npm run typecheck
```

En production, `npm run db:migrate:remote` — ou laissez la CI le faire, elle
applique les migrations avant tout déploiement.

> La migration 0004 fait un `DROP INDEX` sur `content_nodes_type_status_idx`,
> remplacé par un index qui le couvre entièrement. Elle ne se rejoue pas à
> l'envers : revenir en arrière sur le code laisse le schéma modifié. Sans
> conséquence ici, mais à savoir avant un rollback.

### 2. Créer le namespace KV du gateway

Il n'existait pas — sa valeur était un texte à remplacer. Le déploiement du
gateway échouait donc **après** avoir migré D1 et déployé trois workers.

```bash
npx wrangler kv namespace create API_KEYS
# reporter l'id dans apps/gateway-worker/wrangler.toml
```

Un `wrangler deploy --dry-run` sur les quatre micro-workers tourne maintenant en
tête du job de déploiement : cette classe d'erreur est attrapée avant que quoi
que ce soit ne parte.

### 3. Réenregistrer les clés API

Les clés sont désormais indexées par leur empreinte SHA-256. Celles enregistrées
sous `apikey:<clé en clair>` **ne sont plus reconnues** — la valeur côté client
ne change pas, seulement son indexation. Voir la procédure en section
« API headless publique ».

### 4. Vérifier `workers_dev` avant d'activer Access

```bash
npx wrangler deploy --dry-run   # dans apps/admin
```

`workers_dev = false` doit être **au niveau racine** du `wrangler.toml`. Placée
après un bloc `[[services]]`, la clé est rattachée à ce binding et n'a aucun
effet — l'admin reste alors joignable sur `*.workers.dev`, ce qui contourne
Access de bout en bout et rend les en-têtes `Cf-Access-*` falsifiables.

### 5. Cloudflare Access (optionnel — requis en plan gratuit)

Le plan gratuit plafonne à **10 ms de CPU par requête**. PBKDF2 à 100 000
itérations est très au-dessus : la connexion applicative y est structurellement
impossible. Access déplace l'authentification en amont ; le Worker ne calcule
plus aucun hachage.

1. Zero Trust → Access → Applications → créer une application self-hosted sur le
   domaine de l'admin.
2. Relever le **tag AUD** de l'application.
3. Décommenter et renseigner dans `apps/admin/wrangler.toml` :

```toml
[vars]
CF_ACCESS_TEAM_DOMAIN = "mon-org"   # → mon-org.cloudflareaccess.com
CF_ACCESS_AUD = "<tag AUD>"
```

Les deux variables sont requises : si l'une manque, l'admin retombe sur
l'authentification par cookie. **Le RBAC reste en base dans les deux cas** — un
utilisateur authentifié par Access mais absent de la table `users` n'obtient
aucun droit, il faut donc créer le compte avec son rôle avant sa première
connexion.

## Déploiement

Push sur `main` → GitHub Actions : typecheck strict, tests, **validation à blanc
des 4 micro-workers**, migrations D1, deploy des micro-workers, build + deploy
des deux Workers Astro (`frontend` et `admin`, `wrangler deploy` — plus de
`wrangler pages deploy`). Secrets requis : `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID`.

Le `--dry-run` est en tête de job délibérément : une erreur de configuration sur
le dernier worker n'était découverte qu'après l'application des migrations et le
déploiement des précédents, laissant la production dans un état partiel.
Manuel : `npm run db:migrate:remote && npm run deploy:workers && npm run deploy:front && npm run deploy:admin`.

## Structure

```
├── packages/shared-types/   # Contrats Zod partagés + générateur de schémas de champs
├── apps/content-worker/     # Entités dynamiques, taxonomies, nœuds, cache Edge
├── apps/auth-worker/        # JWT, PBKDF2, RBAC, gestion utilisateurs
├── apps/gateway-worker/     # API REST publique /v1 (clés API, rate-limit, CORS)
├── apps/frontend/           # Astro 7 SSR (Cloudflare Workers) — site public, thème natif
├── apps/admin/              # Astro 7 + îlots Preact (Cloudflare Workers) — admin UI, projet séparé
└── .github/workflows/       # CI/CD
```

## Garanties (cahier des charges v1 §6)

TypeScript strict sur les 6 workspaces, zéro `any` ; validation Zod systématique
(y compris champs personnalisés dynamiques) ; workers < 100 Ko gzip (limite 1 Mo) ;
back-end invisible depuis Internet hors gateway lecture seule.
