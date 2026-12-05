import { z } from 'zod';

export { reportServerError, serverErrorMessage, type ErrorContext } from './errors';

// ---------------------------------------------------------------------------
// Primitives communes
// ---------------------------------------------------------------------------

/** Nom machine à la Drupal : minuscules, chiffres, underscores */
export const machineNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/)
  .max(64);

export const slugSchema = z.string().regex(/^[a-z0-9-]+$/);

export const slugParamSchema = z.object({ slug: slugSchema });
export const idParamSchema = z.object({ id: z.string().uuid() });
export const machineParamSchema = z.object({ id: machineNameSchema });

// ---------------------------------------------------------------------------
// Modélisation dynamique (équivalent "Content Types + Field UI" de Drupal)
// ---------------------------------------------------------------------------

export const fieldTypeEnum = z.enum([
  'text',
  'textarea',
  'richtext',
  'number',
  'boolean',
  'date',
  'select',
  'reference',
  'media',
]);
export type FieldType = z.infer<typeof fieldTypeEnum>;

export const fieldSettingsSchema = z
  .object({
    /** Options pour fieldType 'select' */
    options: z.array(z.string().min(1)).optional(),
    /** Content type ciblé pour fieldType 'reference' */
    targetType: machineNameSchema.optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    /**
     * Cardinalité multiple (équivalent "unlimited values" de Drupal) :
     * la valeur du champ devient un tableau du type de base, itérable
     * dans les nœuds comme dans les paragraphes.
     */
    multiple: z.boolean().optional(),
  })
  .default({});
export type FieldSettings = z.infer<typeof fieldSettingsSchema>;

/**
 * Nature d'un bundle : 'node' = type de contenu à part entière (page, article…),
 * 'paragraph' = composant structuré réutilisable (équivalent Paragraphs de Drupal).
 * Les deux partagent la même Field API.
 */
export const typeKindEnum = z.enum(['node', 'paragraph']);
export type TypeKind = z.infer<typeof typeKindEnum>;

export const insertContentTypeSchema = z.object({
  /** Identifiant machine, ex. 'article', 'recipe', 'hero_banner' */
  id: machineNameSchema,
  label: z.string().min(1).max(255),
  description: z.string().max(1024).default(''),
  kind: typeKindEnum.default('node'),
});
export type InsertContentType = z.infer<typeof insertContentTypeSchema>;

export const listTypesQuerySchema = z.object({
  kind: typeKindEnum.optional(),
  /**
   * `expand=fields` : joint la Field API de chaque type à la liste, en UNE
   * requête. Sans ça, un consommateur qui a besoin des champs de N types
   * enchaîne 1 + N appels (l'éditeur de contenu le faisait pour construire
   * la palette de paragraphes).
   */
  expand: z.literal('fields').optional(),
});

export const insertFieldSchema = z.object({
  id: z.string().uuid(),
  contentTypeId: machineNameSchema,
  name: machineNameSchema,
  label: z.string().min(1).max(255),
  fieldType: fieldTypeEnum,
  required: z.boolean().default(false),
  settings: fieldSettingsSchema,
  weight: z.number().int().default(0),
});
export type InsertField = z.infer<typeof insertFieldSchema>;

/** Définition de champ hydratée (settings déjà parsés) */
export interface FieldDef {
  readonly id: string;
  readonly contentTypeId: string;
  readonly name: string;
  readonly label: string;
  readonly fieldType: FieldType;
  readonly required: boolean;
  readonly settings: FieldSettings;
  readonly weight: number;
}

/**
 * Construit à la volée le schéma Zod des valeurs de champs personnalisés
 * d'un content type — c'est l'équivalent Edge de la validation Field API.
 */
/**
 * Borne des champs texte longs.
 *
 * D1 refuse toute ligne dépassant 2 000 000 octets, et `fields_json` agrège
 * TOUS les champs d'un nœud dans une seule colonne. Sans borne, un éditeur qui
 * colle un document volumineux ne l'apprenait qu'au moment d'enregistrer, sous
 * la forme d'une erreur de base illisible — après avoir tout saisi.
 *
 * 256 Ko par champ laisse une marge confortable pour plusieurs champs longs
 * sur un même nœud, tout en gardant l'erreur du côté validation, avec un
 * message compréhensible.
 */
export const LONG_TEXT_MAX_CHARS = 256 * 1024;

export function buildFieldValuesSchema(
  defs: readonly FieldDef[],
): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const f of defs) {
    let s: z.ZodTypeAny;
    switch (f.fieldType) {
      case 'text':
        s = z.string().max(255);
        break;
      case 'textarea':
      case 'richtext':
        s = z.string().max(LONG_TEXT_MAX_CHARS);
        break;
      case 'number': {
        let n = z.number();
        if (f.settings.min !== undefined) n = n.min(f.settings.min);
        if (f.settings.max !== undefined) n = n.max(f.settings.max);
        s = n;
        break;
      }
      case 'boolean':
        s = z.boolean();
        break;
      case 'date':
        s = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
        break;
      case 'select': {
        const opts = f.settings.options;
        s =
          opts !== undefined && opts.length > 0
            ? z.enum(opts as [string, ...string[]])
            : z.string();
        break;
      }
      case 'reference':
        s = z.string().uuid();
        break;
      case 'media':
        // Chemin public d'un média R2 : `/media/<clé>`
        s = z.string().regex(/^\/media\/.+/).max(512);
        break;
    }
    if (f.settings.multiple === true) {
      const arr = z.array(s);
      s = f.required ? arr.min(1) : arr;
    }
    shape[f.name] = f.required ? s : s.optional();
  }
  return z.object(shape).strict();
}

// ---------------------------------------------------------------------------
// Taxonomies (équivalent module Taxonomy de Drupal)
// ---------------------------------------------------------------------------

export const insertVocabularySchema = z.object({
  id: machineNameSchema,
  label: z.string().min(1).max(255),
});
export type InsertVocabulary = z.infer<typeof insertVocabularySchema>;

export const insertTermSchema = z.object({
  id: z.string().uuid(),
  vocabularyId: machineNameSchema,
  label: z.string().min(1).max(255),
  slug: slugSchema,
  parentId: z.string().uuid().nullable().default(null),
});
export type InsertTerm = z.infer<typeof insertTermSchema>;

// ---------------------------------------------------------------------------
// Nœuds de contenu
// ---------------------------------------------------------------------------

/** Instance de paragraphe attachée à un nœud (équivalent Paragraphs) */
export const insertParagraphSchema = z.object({
  /** Nom machine du type de paragraphe (content type de kind 'paragraph') */
  type: machineNameSchema,
  /** Valeurs des champs — validées dynamiquement selon le type */
  fields: z.record(z.string(), z.unknown()).default({}),
  weight: z.number().int().default(0),
});
export type InsertParagraph = z.infer<typeof insertParagraphSchema>;

export const insertNodeSchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(3).max(255),
  slug: slugSchema,
  // Même contrainte que les champs longs : `body` part dans la même ligne D1,
  // plafonnée à 2 Mo.
  body: z.string().max(LONG_TEXT_MAX_CHARS).default(''),
  /** Nom machine du content type (dynamique, plus d'enum figé) */
  contentType: machineNameSchema,
  status: z.boolean().default(true),
  /** Valeurs des champs personnalisés — validées dynamiquement côté worker */
  fields: z.record(z.string(), z.unknown()).default({}),
  /** Termes de taxonomie associés */
  termIds: z.array(z.string().uuid()).default([]),
  /** Paragraphes ordonnés composant le contenu */
  paragraphs: z.array(insertParagraphSchema).default([]),
});
export type InsertNode = z.infer<typeof insertNodeSchema>;

export const updateNodeSchema = insertNodeSchema.omit({ id: true }).partial();
export type UpdateNode = z.infer<typeof updateNodeSchema>;

export const listNodesQuerySchema = z.object({
  type: machineNameSchema.optional(),
  term: z.string().uuid().optional(),
  /** '1' = inclure les non-publiés (admin uniquement, jamais exposé au gateway) */
  all: z.literal('1').optional(),
  /**
   * `fields=summary` : n'embarque pas `body` ni les valeurs de champs.
   *
   * Les écrans de liste (accueil du site, tableau de contenu de l'admin)
   * n'affichent que titre, slug, type et statut — mais recevaient le corps
   * complet et le `fields_json` de chaque nœud. Sur vingt nœuds à contenu
   * riche, c'est un payload et un `JSON.parse` inutiles à chaque rendu, donc
   * du CPU pris sur les 10 ms du plan gratuit.
   *
   * La FORME de la réponse est inchangée (`body: ''`, `fields: {}`), comme
   * `terms` et `paragraphs` sont déjà vides en mode liste : les consommateurs
   * typés ne bougent pas, et le gateway public — qui n'envoie pas ce
   * paramètre — continue de recevoir les nœuds complets.
   */
  fields: z.literal('summary').optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ListNodesQuery = z.infer<typeof listNodesQuerySchema>;

/**
 * Compteurs du tableau de bord admin. Calculés en SQL (`count()`) et non en
 * mesurant la longueur d'une liste paginée : `listNodesQuerySchema` plafonne
 * `limit` à 100, un comptage côté client s'arrêterait donc à 100.
 */
export const contentStatsSchema = z.object({
  nodes: z.number().int(),
  publishedNodes: z.number().int(),
  types: z.number().int(),
  paragraphTypes: z.number().int(),
});
export type ContentStats = z.infer<typeof contentStatsSchema>;

// ---------------------------------------------------------------------------
// Authentification (Auth Service — RBAC + JWT)
// ---------------------------------------------------------------------------

export const roleEnum = z.enum(['admin', 'editor', 'viewer']);
export type Role = z.infer<typeof roleEnum>;

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const registerSchema = loginSchema.extend({
  role: roleEnum.default('viewer'),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const updateRoleSchema = z.object({ role: roleEnum });

/** Contexte utilisateur hydraté par le middleware JWT */
export interface UserContext {
  readonly sub: string;
  readonly email: string;
  readonly role: Role;
}

export const jwtPayloadSchema = z.object({
  sub: z.string().uuid(),
  email: z.string().email(),
  role: roleEnum,
  exp: z.number().int(),
  iat: z.number().int(),
});
export type JwtPayload = z.infer<typeof jwtPayloadSchema>;

/**
 * En-tête interne admin → auth-worker : identifiant d'un compte DÉJÀ
 * authentifié par l'admin via Cloudflare Access (pas de JWT applicatif dans ce
 * mode). L'auth-worker n'en tire que l'identité : le rôle est relu en base.
 *
 * Confiance accordée à l'appelant, comme pour `/access/resolve` : acceptable
 * uniquement parce que l'auth-worker n'est joignable que par Service Binding
 * (règle 3 de CLAUDE.md), et que l'admin construit cet en-tête lui-même au
 * lieu de relayer celui du navigateur.
 */
export const VERIFIED_CALLER_HEADER = 'x-cmf-verified-caller';

/**
 * En-tête interne admin → auth-worker : IP du navigateur à l'origine d'une
 * tentative de connexion, pour le freinage par source.
 *
 * Nécessaire parce qu'un appel par Service Binding n'arrive PAS avec le
 * `cf-connecting-ip` du client : l'auth-worker ne voyait aucune IP, et toutes
 * les tentatives partageaient la même clé de limitation. Cinq échecs de
 * n'importe qui bloquaient alors la connexion de tout le back-office.
 *
 * L'admin lit `cf-connecting-ip` sur SA requête entrante — posé par Cloudflare,
 * non falsifiable par le client — et ne relaie jamais cet en-tête-ci depuis le
 * navigateur.
 */
export const CLIENT_IP_HEADER = 'x-cmf-client-ip';

// ---------------------------------------------------------------------------
// Médias (media-worker — stockage R2, métadonnées en customMetadata)
// ---------------------------------------------------------------------------

/** Types MIME acceptés à l'upload, groupés par famille pour l'UI. */
export const MEDIA_MIME_TYPES = {
  image: ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif', 'image/svg+xml'],
  document: ['application/pdf'],
  audio: ['audio/mpeg', 'audio/ogg', 'audio/wav'],
  video: ['video/mp4', 'video/webm'],
} as const;

export type MediaKind = keyof typeof MEDIA_MIME_TYPES;

export const ALL_MEDIA_MIME_TYPES: readonly string[] = Object.values(MEDIA_MIME_TYPES).flat();

/** 50 Mo — sous la limite de corps de requête Cloudflare (100 Mo). */
export const MEDIA_MAX_BYTES = 50 * 1024 * 1024;

export function mediaKindOf(contentType: string): MediaKind | null {
  for (const [kind, mimes] of Object.entries(MEDIA_MIME_TYPES)) {
    if ((mimes as readonly string[]).includes(contentType)) return kind as MediaKind;
  }
  return null;
}

export const listMediaQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(60),
});

export const mediaAltSchema = z.object({ alt: z.string().max(512) });

/** Un objet R2 hydraté pour la bibliothèque de médias. */
export interface MediaItem {
  readonly key: string;
  readonly size: number;
  readonly uploaded: string; // ISO 8601
  readonly contentType: string;
  readonly kind: MediaKind;
  readonly originalName: string;
  readonly alt: string;
}

export interface MediaListResult {
  readonly data: MediaItem[];
  readonly cursor: string | null;
}

// ---------------------------------------------------------------------------
// Enveloppes de réponse API communes
// ---------------------------------------------------------------------------

export interface ApiError {
  readonly success: false;
  readonly error: string;
}
