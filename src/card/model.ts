import { z } from 'zod'

/**
 * What the download card shows for one generate_invoice result. Pure, so the
 * card script and the tests share it; the card itself only draws it.
 *
 * The file is the resource the result already carries: the card hands those
 * same bytes to the host to save, and nothing is fetched or kept anywhere.
 */

/**
 * The result `_meta` key that carries the file a second time, for the card.
 * claude.ai replaces a PDF resource in `content` with the text "Resources of
 * type 'application/pdf' are not currently supported." before the card sees
 * the result (seen 27 Oct 2026), but hands the card `_meta` as it came.
 */
export const CARD_FILE_META = 'com.normapi/file'

export type CardLanguage = 'de' | 'en' | 'fr'

/** The embedded resource as `ui/download-file` takes it. */
export type DownloadResource =
  | { readonly uri: string; readonly mimeType: string; readonly blob: string }
  | { readonly uri: string; readonly mimeType: string; readonly text: string }

export interface CardFile {
  readonly fileName: string
  readonly syntax: 'ubl' | 'cii' | 'zugferd'
  /** xrechnung, en16931, france or peppol; a profile a later server names is shown by its name. */
  readonly profile: string
  readonly bytes: number
  readonly rulesetVersion: string | null
  /** The id of the account's letterhead the PDF is printed on; null when it is not. */
  readonly letterhead: string | null
  readonly resource: DownloadResource
}

const downloadResource = z.union([
  z.object({ uri: z.string(), mimeType: z.string(), blob: z.string().min(1) }),
  z.object({ uri: z.string(), mimeType: z.string(), text: z.string().min(1) }),
])

const resourceBlock = z.object({
  type: z.literal('resource'),
  resource: downloadResource,
})

const generationResult = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.unknown()),
  structuredContent: z.object({
    syntax: z.enum(['ubl', 'cii', 'zugferd']),
    profile: z.string(),
    fileName: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    rulesetVersion: z.string().nullable(),
    // Results of a server older than 1.3.0 have no letterhead fields.
    letterhead: z.string().nullable().default(null),
  }),
  _meta: z.record(z.string(), z.unknown()).optional(),
})

/**
 * The file in a generate_invoice result, or null when there is none to save:
 * a refusal, a sign-in request or anything else that is not a document. The
 * resource in `content` comes first; `_meta` holds the same file for hosts
 * that drop that resource.
 */
export function cardFile(result: unknown): CardFile | null {
  const parsed = generationResult.safeParse(result)
  if (!parsed.success || parsed.data.isError === true) {
    return null
  }
  for (const block of parsed.data.content) {
    const resource = resourceBlock.safeParse(block)
    if (resource.success) {
      return { ...parsed.data.structuredContent, resource: resource.data.resource }
    }
  }
  const carried = downloadResource.safeParse(parsed.data._meta?.[CARD_FILE_META])
  return carried.success
    ? { ...parsed.data.structuredContent, resource: carried.data }
    : null
}

/**
 * The language the conversation asked for (the tool's own `language`
 * argument) wins over the host's interface language, then English.
 */
export function cardLanguage(toolLanguage: unknown, hostLocale: unknown): CardLanguage {
  if (toolLanguage === 'de' || toolLanguage === 'en' || toolLanguage === 'fr') {
    return toolLanguage
  }
  const prefix =
    typeof hostLocale === 'string' ? hostLocale.slice(0, 2).toLowerCase() : ''
  return prefix === 'de' || prefix === 'fr' ? prefix : 'en'
}

export interface CardTexts {
  readonly download: string
  readonly saving: string
  readonly saved: string
  readonly refused: string
  readonly unsupported: string
  readonly letterheadUsed: string
}

export const CARD_TEXTS: Record<CardLanguage, CardTexts> = {
  de: {
    download: 'Herunterladen',
    saving: 'Wird gespeichert …',
    saved: 'Gespeichert.',
    refused: 'Nicht gespeichert: Der Download wurde abgelehnt oder abgebrochen.',
    unsupported: 'Diese App kann Dateien nicht direkt aus dem Chat speichern.',
    letterheadUsed: 'Briefkopf: verwendet',
  },
  en: {
    download: 'Download',
    saving: 'Saving …',
    saved: 'Saved.',
    refused: 'Not saved: the download was refused or cancelled.',
    unsupported: 'This app cannot save files straight from the chat.',
    letterheadUsed: 'Letterhead: used',
  },
  fr: {
    download: 'Télécharger',
    saving: 'Enregistrement…',
    saved: 'Fichier enregistré.',
    refused: 'Fichier non enregistré\u00a0: le téléchargement a été refusé ou annulé.',
    unsupported:
      'Cette application ne peut pas enregistrer de fichier directement depuis la conversation.',
    letterheadUsed: 'Papier à en-tête\u00a0: utilisé',
  },
}

/** How the card writes a size: the number in the language's own way, then its unit. */
const SIZE: Record<CardLanguage, { readonly locale: string; readonly unit: string }> = {
  de: { locale: 'de-DE', unit: ' KB' },
  en: { locale: 'en-GB', unit: ' KB' },
  fr: { locale: 'fr-FR', unit: '\u00a0Ko' },
}

/**
 * The format word: French puts the kind of file first (« PDF ZUGFeRD », « XML
 * UBL »). A French invoice's PDF is a Factur-X.
 */
function formatWord(file: CardFile, language: CardLanguage): string {
  if (file.syntax === 'zugferd') {
    const name = file.profile === 'france' ? 'Factur-X' : 'ZUGFeRD'
    return { de: `${name}-PDF`, en: `${name} PDF`, fr: `PDF ${name}` }[language]
  }
  const name = file.syntax.toUpperCase()
  return language === 'fr' ? `XML ${name}` : `${name} XML`
}

/** The rules the file follows, by its profile; one this card does not know, by its name. */
function rulesWord(profile: string, language: CardLanguage): string {
  switch (profile) {
    case 'xrechnung':
      return 'XRechnung'
    case 'en16931':
      return 'EN 16931'
    case 'france':
      return {
        de: 'französische Regeln',
        en: 'French rules',
        fr: 'règles françaises',
      }[language]
    case 'peppol':
      return 'Peppol BIS'
    default:
      return profile
  }
}

/** "ZUGFeRD PDF · XRechnung · 41 KB" */
export function cardSummary(file: CardFile, language: CardLanguage): string {
  const kilobytes = Math.max(1, Math.round(file.bytes / 1024))
  const size = `${kilobytes.toLocaleString(SIZE[language].locale)}${SIZE[language].unit}`
  return [formatWord(file, language), rulesWord(file.profile, language), size].join(' · ')
}

/** "Checked before it was returned · rule set v2026-01-31" */
export function cardCheck(file: CardFile, language: CardLanguage): string {
  const checked = {
    de: 'Vor der Ausgabe geprüft',
    en: 'Checked before it was returned',
    fr: 'Facture contrôlée avant de vous être rendue',
  }[language]
  if (file.rulesetVersion === null) {
    return checked
  }
  const ruleset = { de: 'Regelwerk', en: 'rule set', fr: 'jeu de règles' }[language]
  return `${checked} · ${ruleset} ${file.rulesetVersion}`
}

/** "Letterhead: used" — a line of its own, only for a PDF printed on the account's letterhead. */
export function cardLetterhead(file: CardFile, language: CardLanguage): string | null {
  return file.letterhead === null ? null : CARD_TEXTS[language].letterheadUsed
}
