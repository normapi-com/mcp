import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server'
import type { CallToolResult, ScopeChallengeHandler } from '@modelcontextprotocol/server'
import {
  InvoiceNotPermittedError,
  NormapiError,
  RateLimitError,
  ValidatorBusyError,
  type Finding,
  type NextRelease,
  type ValidationResult,
} from '@normapi/client'
import { z } from 'zod'
import {
  clientFor,
  notMappedSchema,
  parseDocument,
  statedSchema,
  type ApiConnection,
  type Language,
  type ParsedInvoice,
  type ParseResponse,
} from './api'
import { INVOICE_CARD_HTML, INVOICE_CARD_VERSION } from './card/invoice-card.generated'
import { CARD_FILE_META } from './card/model'
import { downloadLinkedFile, linkedFileSchema, type LinkedFile } from './files'
import { invoiceSchema } from './invoice-schema'
import { peppolGaps } from './peppol'

// Relative imports only, and none from the app: the stdio package in
// packages/mcp bundles this directory as it is.

/**
 * The NormAPI MCP server: four tools over the public API, built once and
 * served two ways — over HTTP at normapi.com/mcp, and over stdio by the npm
 * package. What differs between the two (where the key comes from, what to
 * tell an agent that has none, how the API sees the caller) arrives through
 * {@link ServerSettings}; the tools themselves cannot tell which one they run
 * in.
 */

export type { ApiConnection, Language } from './api'

/** The scope that lets a token generate invoices; validation needs none. */
export const GENERATE_SCOPE = 'invoices:write'

/** The limit /v1/validate enforces; checked here first so the refusal can say why. */
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024

export interface ServerSettings {
  readonly version: string
  /** The API for one explanation language: its base URL, the key and the fetch that adds the headers. */
  readonly connection: (language: Language) => ApiConnection
  /** False when no key is available, so generation can answer with the remedy at once. */
  readonly canGenerate: boolean
  /** What an agent without a key is told to do — different over HTTP and over stdio. */
  readonly missingKeyAdvice: string
  /** HTTP only: asks a token without the generation scope to come back with it. */
  readonly generateScopeChallenge?: ScopeChallengeHandler
  /**
   * HTTP only: the WWW-Authenticate challenge an anonymous generate_invoice
   * call gets inside its result, where ChatGPT looks for it to offer sign-in.
   */
  readonly missingKeyChallenge?: string
  /** How a file handed over by link is downloaded; the global fetch unless a test replaces it. */
  readonly fetchFile?: typeof fetch
}

/**
 * Who may call each tool, as ChatGPT reads it: validating, reading and rule
 * lookups are anonymous, generation needs a token with the generation scope.
 */
const ANONYMOUS = [{ type: 'noauth' }]
const SIGNED_IN = [{ type: 'oauth2', scopes: [GENERATE_SCOPE] }]

/**
 * The card a host that renders MCP Apps (Claude, ChatGPT) shows with each
 * generate_invoice result: the file, what it passed, and a button that has
 * the host save it. A plain attachment is not offered as a file in a chat, so
 * without the card the user could not get the document out. The card takes
 * the bytes from the result itself; nothing is kept to serve them later.
 * Hosts without MCP Apps ignore it and keep the attached resource.
 *
 * The URI carries the card's content hash, so a host that keeps a card by its
 * URI fetches each new one. Every earlier name — the plain one every card had
 * until 1 December 2026, and any earlier hash — still answers with the current
 * card, for chats from before a change and a host still holding an older tool
 * list.
 */
export const INVOICE_CARD_URI = `ui://normapi/invoice-card-${INVOICE_CARD_VERSION}.html`
const EARLIER_CARD_URIS = [
  'ui://normapi/invoice-card.html',
  'ui://normapi/invoice-card-{version}.html',
]

/** The MCP Apps resource type, as ext-apps' RESOURCE_MIME_TYPE (a test holds them equal). */
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'

/**
 * ChatGPT marks every tool call with its own `_meta` keys (openai/subject,
 * openai/locale, openai/session …); no other client sends them.
 */
export function marksChatGpt(meta: unknown): boolean {
  return (
    typeof meta === 'object' &&
    meta !== null &&
    Object.keys(meta).some((key) => key.startsWith('openai/'))
  )
}

const language = z
  .enum(['en', 'de', 'fr'])
  .exactOptional()
  .describe(
    'Language of the plain-language explanations: en, de or fr. Left out: the chat’s language where the client says it (ChatGPT), otherwise en',
  )

/**
 * The language of one call's explanations: the one the agent passed, else the
 * chat's, else English. Only ChatGPT says the chat's language with a call (its
 * `openai/locale`); Claude's locale reaches the card alone, never the server.
 * A locale this server has no explanations in reads as none.
 */
export function callLanguage(given: Language | undefined, meta: unknown): Language {
  if (given !== undefined) {
    return given
  }
  if (typeof meta !== 'object' || meta === null || !('openai/locale' in meta)) {
    return 'en'
  }
  const locale = meta['openai/locale']
  const prefix = typeof locale === 'string' ? locale.slice(0, 2).toLowerCase() : ''
  return prefix === 'de' || prefix === 'fr' ? prefix : 'en'
}

const explanationOutput = z.looseObject({
  meaning: z.string(),
  cause: z.string(),
  fix: z.string(),
  url: z.string(),
})

const findingOutput = z.looseObject({
  code: z.string(),
  severity: z.enum(['ERROR', 'WARNING', 'INFORMATION']),
  origin: z
    .enum(['SCHEMA', 'SCHEMATRON', 'PDFA', 'NORMAPI'])
    .describe(
      "SCHEMA and SCHEMATRON are the rule set's findings, PDFA the PDF's, NORMAPI a note from NormAPI itself, such as a check that stopped part-way",
    ),
  text: z.string().describe('The rule as the official rule set words it'),
  location: z
    .string()
    .nullable()
    .describe('XPath of the offending node; null for schema findings'),
  line: z.number().int().nullable(),
  column: z.number().int().nullable(),
  explanation: explanationOutput
    .nullable()
    .describe(
      'Plain-language meaning, cause and fix; every business rule has one, schema findings and NormAPI notes none',
    ),
})

const validationOutput = z.looseObject({
  acceptable: z
    .boolean()
    .describe('The verdict: true when no ERROR-severity finding remains'),
  rulesetVersion: z
    .string()
    .describe(
      'The rule set release that produced the verdict: KoSIT’s for the German rules, OpenPeppol’s for Peppol BIS, FNFE-MPE’s for the French',
    ),
  scenario: z
    .string()
    .nullable()
    .describe('The rules that judged the document; null means nothing was checked'),
  schemaValid: z.boolean(),
  businessRulesEvaluated: z
    .boolean()
    .describe(
      'False when a schema failure stopped the run, so an empty list is not a pass',
    ),
  errors: z.number().int(),
  warnings: z.number().int(),
  findings: z.array(findingOutput),
  rules: z
    .string()
    .nullable()
    .describe(
      'france when the French rules (FNFE-MPE) judged the invoice, peppol when OpenPeppol’s did; null for the German rules',
    ),
  suggestedRules: z
    .string()
    .nullable()
    .describe(
      'france when the invoice looks French but the German rules judged it: validate again with rules "france"; null otherwise',
    ),
  notChecked: z
    .array(z.string())
    .describe(
      'What the rules could not check from the invoice alone; a passing verdict does not cover these. The French rules: siren-status, ppf-directory, invoice-number-uniqueness, rules-outside-schematron, chorus-pro. The Peppol rules: participant-registration, peppol-envelope, receiver-rules. Under the German rules, empty but for a Peppol document NormAPI recognises and does not check (peppol-self-billing, peppol-envelope-upload, peppol-in-pdf)',
    ),
  nextRelease: z
    .looseObject({
      rulesetVersion: z.string(),
      mandatoryFrom: z.string().describe('The date it becomes mandatory, as YYYY-MM-DD'),
      acceptable: z.boolean(),
      findings: z.array(findingOutput),
    })
    .exactOptional()
    .describe(
      'For a Peppol BIS document while a new OpenPeppol release is published but not yet mandatory: what it would say. Its findings are only those today’s findings lack, so an invoice refused today may be refused by it for the same errors with none listed. It never changes acceptable; absent otherwise',
    ),
})

const profile = z
  .enum(['xrechnung', 'en16931', 'france', 'peppol'])
  .describe(
    "xrechnung for German public-sector buyers: it requires buyerReference (the Leitweg-ID), a seller contact and both electronic addresses. en16931 for businesses (§ 14 UStG accepts it), without those. france for any seller established in France, whoever the buyer: EN 16931 under the French rules, with what only France asks in invoice.france; its PDF page is French unless pdfLanguage says otherwise. peppol for an invoice sent over the Peppol network (Peppol BIS Billing 3.0): UBL only, never cii or zugferd; both electronic addresses with a scheme from Peppol's list (EAS), such as 0088 for a GLN or 9930 for a German VAT number — there is no EM (e-mail) default — and a buyerReference or orderReference.",
  )

/**
 * Where an account uploads its letterhead; the notices send the user there. The
 * dashboard has no copy under /de, so this is the account area's own address
 * (accountLetterheadPath('de') on normapi.com) — server.test.ts holds it to that
 * route. Not imported from lib/i18n/routes.ts: the stdio package bundles this
 * file without the site's environment.
 */
export const LETTERHEAD_PAGE = 'normapi.com/konto/briefkopf'

const generationOutput = z.looseObject({
  syntax: z.enum(['ubl', 'cii', 'zugferd']),
  // Text, not the input's enum: a profile added later must fail no cached schema.
  profile: z
    .string()
    .describe(
      'The profile the invoice was written under: xrechnung, en16931, france or peppol',
    ),
  fileName: z.string(),
  mimeType: z.string(),
  bytes: z.number().int(),
  rulesetVersion: z
    .string()
    .nullable()
    .describe('The rule set the document passed before it was returned'),
  scenario: z.string().nullable(),
  letterhead: z
    .string()
    .nullable()
    .describe(
      "The id of the account's letterhead the ZUGFeRD PDF is printed on; null when it is not, for XML, and for an account without a letterhead",
    ),
  letterheadSkipped: z
    .string()
    .nullable()
    .describe(
      "Why the account's letterhead was left out: requested, customer-call, seller-mismatch, needs-confirmation, recheck-failed or render-failed; null when it was used, for XML, and for an account without a letterhead",
    ),
  xml: z
    .string()
    .exactOptional()
    .describe(
      'The XML document; absent for the ZUGFeRD PDF, which is the attached resource',
    ),
  nextRelease: z
    .looseObject({
      rulesetVersion: z.string(),
      mandatoryFrom: z.string().describe('The date it becomes mandatory, as YYYY-MM-DD'),
      acceptable: z.boolean(),
      findingCodes: z
        .array(z.string())
        .describe(
          'The codes of what it would find; explain_rule with rules "peppol" explains each',
        ),
    })
    .exactOptional()
    .describe(
      'For a Peppol BIS invoice while a new OpenPeppol release is published but not yet mandatory: what it says of the document. The document passed today’s rules either way; absent otherwise',
    ),
})

const ruleOutput = z.looseObject({
  code: z.string(),
  language: z.enum(['de', 'en', 'fr']),
  meaning: z.string(),
  cause: z.string(),
  fix: z.string(),
  url: z.string(),
  rules: z
    .string()
    .exactOptional()
    .describe(
      'peppol when the texts are those written for OpenPeppol’s rules; absent otherwise',
    ),
})

const parseOutput = z.looseObject({
  syntax: z.enum(['ubl', 'cii']),
  documentKind: z
    .enum(['invoice', 'creditNote'])
    .describe('UBL says so by its root element; in CII the type code (BT-3) decides'),
  source: z.looseObject({
    kind: z.enum(['xml', 'pdf']),
    attachment: z
      .string()
      .nullable()
      .describe('For a PDF, the embedded file the invoice was read from'),
  }),
  specificationId: z
    .string()
    .nullable()
    .describe('BT-24, the rules the document declares'),
  businessProcess: z.string().nullable().describe('BT-23'),
  // Text, not an enum: a profile added later must fail no cached schema.
  profile: z
    .string()
    .nullable()
    .describe(
      'The profile generate_invoice takes the invoice back under: xrechnung or en16931 by the BT-24 the document declares, peppol for Peppol BIS Billing 3.0’s BT-24, whatever BT-23 says, or france for an invoice read as French (a French cadre code in BT-23, or the notes PMT, PMD or AAB), since BT-24 cannot tell France from Germany. null for any other declaration',
    ),
  invoice: z
    .record(z.string(), z.unknown())
    .describe(
      'The invoice in the shape generate_invoice takes, with what the document lacks left out. Amounts are numbers; the exact decimals of the totals are in `stated`. Where the document has them, it also carries identifierScheme on the parties, taxCurrency and vatTotalInTaxCurrency, and for a French invoice `france`, with what only France asks of an invoice: generate_invoice takes it back under profile france.',
    ),
  readyToGenerate: z
    .boolean()
    .describe(
      "Whether `invoice` passes generate_invoice's schema as it is. A French invoice also needs its `france` part. A Peppol BIS one also both electronic addresses with a scheme from Peppol's list, and a buyerReference or orderReference (between two German parties the buyerReference, and what Germany's DE-R rules ask). A type code Peppol does not allow is refused by generate_invoice, naming typeCode",
    ),
  missingForGeneration: z
    .array(z.string())
    .describe(
      'What generate_invoice would refuse in `invoice`, field by field; empty when ready',
    ),
  stated: statedSchema,
  notMapped: z
    .array(notMappedSchema)
    .describe(
      'Every value of the document `invoice` and `stated` do not carry: a path without positions and how often. Empty for an invoice NormAPI generated.',
    ),
  validation: validationOutput
    .nullable()
    .describe(
      'With validate: true, the verdict as validate_invoice returns it; otherwise null',
    ),
})

const INSTRUCTIONS = [
  "NormAPI checks, produces and reads German and French e-invoices (XRechnung in UBL or CII, ZUGFeRD/Factur-X PDF, EN 16931) and Peppol BIS Billing 3.0 invoices against the official rules — KoSIT's for Germany, FNFE-MPE's for France, OpenPeppol's for Peppol BIS — and states the rule set version with every result. validate_invoice applies the French rules when you pass rules: \"france\", for an invoice from a seller established in France, and the Peppol rules to a Peppol BIS document by itself; generate_invoice applies them itself under profile france and profile peppol.",
  'validate_invoice needs no account. Its verdict is `acceptable`; every business-rule finding carries a plain-language explanation (meaning, cause, fix) — quote the fix rather than paraphrasing the rule text. For a Peppol BIS document, nextRelease says what the next OpenPeppol release, published but not yet mandatory, would add: tell the user what to fix before its date.',
  'parse_invoice needs no account either. It reads a received invoice into data: `invoice` in the shape generate_invoice takes, `stated` with the totals as the document wrote them, and `notMapped` naming every value it did not carry. Answer questions about an invoice from this data rather than from the raw XML, and say so when notMapped lists something relevant.',
  "generate_invoice turns invoice data into a document that passed validation before it was returned. It needs the user's NormAPI account and counts against their monthly allowance, so build the invoice from data the user gave you and do not retry blindly: a refusal names the rules the data breaks.",
  "Pick its profile by the seller first: france for a seller established in France, whoever the buyer, with what only France asks in invoice.france (the SIREN goes in registrationId with registrationIdScheme \"0002\"; the seller's electronicAddress is required, and the buyer's too unless it is a French business). For any other seller: xrechnung (the default) for a German public-sector buyer, en16931 for a business, which then needs no Leitweg-ID, contact person or electronic addresses. Whatever the seller: peppol when the invoice is to go over the Peppol network (Peppol BIS Billing 3.0, UBL only): both electronic addresses need a scheme from Peppol's list (EAS) rather than an e-mail address, and the invoice a buyerReference or orderReference. An XRechnung travels over Peppol too, so a German public-sector buyer still gets xrechnung; a French seller's invoice to a French business stays france.",
  `When the user's account has a letterhead (uploaded at ${LETTERHEAD_PAGE}), zugferd PDFs are printed on it automatically; pass letterhead "none" only when the user asks for NormAPI's standard layout.`,
  'explain_rule explains a rule code (e.g. BR-DE-15 or BR-FR-10) the user already has; pass rules "peppol" for a code from a Peppol BIS verdict.',
  "Explanations come in de, en or fr: pass language; in ChatGPT the chat's language is used when you pass none.",
  'Invoices are processed in memory and never stored. NormAPI sends no invoice anywhere — not to the recipient, a portal (Chorus Pro, OZG-RE, Peppol) or a French plateforme agréée — and does no e-reporting. This is technical validation, not tax or legal advice.',
].join('\n\n')

export function createNormapiServer(settings: ServerSettings): McpServer {
  const fetchFile = settings.fetchFile ?? fetch
  const server = new McpServer(
    {
      name: 'normapi',
      title: 'NormAPI — German, French and Peppol e-invoices',
      version: settings.version,
      description:
        'Validate, generate and read German and French e-invoices (XRechnung, ZUGFeRD, Factur-X) and Peppol BIS Billing 3.0 against the official rules — KoSIT for Germany, FNFE-MPE for France, OpenPeppol for Peppol BIS — with a plain-language explanation for every business-rule finding.',
      websiteUrl: 'https://normapi.com/en/docs/mcp',
      icons: [
        {
          src: 'https://normapi.com/icon.png',
          mimeType: 'image/png',
          sizes: ['512x512'],
        },
      ],
    },
    { instructions: INSTRUCTIONS },
  )

  // Tool texts say what a tool does and where it stops, never what it costs:
  // ChatGPT's app directory rejects descriptions that mention prices or plans.
  server.registerTool(
    'validate_invoice',
    {
      title: 'Validate an e-invoice',
      description:
        'Check an e-invoice — XRechnung, Peppol BIS or any EN 16931 invoice as UBL or CII XML, or a ZUGFeRD/Factur-X PDF — against the official rules (KoSIT’s, or OpenPeppol’s for a Peppol BIS document), or with rules "france" against the French rules (FNFE-MPE) instead. Returns the verdict, the rule set version, and every finding; each business-rule finding comes with a plain-language meaning, cause and fix. Send the XML as text in `xml`, the PDF base64-encoded in `pdfBase64`, or an uploaded file in `file` — exactly one. No account needed; 5 MB at most.',
      inputSchema: z.object({
        xml: z
          .string()
          .max(MAX_DOCUMENT_BYTES)
          .exactOptional()
          .describe('The invoice XML as text'),
        pdfBase64: z
          .string()
          .max(Math.ceil((MAX_DOCUMENT_BYTES * 4) / 3) + 4)
          .exactOptional()
          .describe('A ZUGFeRD or Factur-X PDF, base64-encoded'),
        file: linkedFileSchema.exactOptional(),
        fileName: z
          .string()
          .max(200)
          .exactOptional()
          .describe('The file name, echoed into the report only'),
        rules: z
          .enum(['france', 'peppol'])
          .exactOptional()
          .describe(
            'france judges the invoice by the French rules (FNFE-MPE schematron) instead of the German KoSIT rules, and for a Factur-X PDF also checks the PDF itself (PDF/A-3). For an invoice from a seller established in France; a German invoice fails them at once. peppol judges it by OpenPeppol’s rules for Peppol BIS Billing 3.0; a Peppol BIS document gets them without asking, and any other document is not checked by them. Left out: the rules the document declares, KoSIT’s or, for Peppol BIS, OpenPeppol’s',
          ),
        language,
      }),
      outputSchema: validationOutput,
      annotations: {
        title: 'Validate an e-invoice',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { securitySchemes: ANONYMOUS, 'openai/fileParams': ['file'] },
    },
    async ({ xml, pdfBase64, file, fileName, rules, language }, ctx) => {
      const document = await documentOrUpload(xml, pdfBase64, file, fetchFile)
      if (typeof document === 'string' && document.startsWith('refused:')) {
        return failure(document.slice('refused:'.length))
      }
      const name = fileName ?? file?.file_name
      try {
        const result = await clientFor(
          settings.connection(callLanguage(language, ctx.mcpReq._meta)),
        ).validate(document, {
          ...(name === undefined ? {} : { documentName: name }),
          ...(rules === undefined ? {} : { rules }),
        })
        const output = validationView(result)
        return {
          content: [{ type: 'text', text: describeValidation(output) }],
          structuredContent: output,
        }
      } catch (error) {
        return failure(describeError(error, 'validate'))
      }
    },
  )

  server.registerTool(
    'parse_invoice',
    {
      title: 'Read an e-invoice into data',
      description:
        'Read a received e-invoice — XRechnung, Peppol BIS or any EN 16931 invoice as UBL or CII XML, or a ZUGFeRD/Factur-X PDF — into structured data. `invoice` is in exactly the shape generate_invoice takes (fields the document lacks are left out); `stated` has the totals, the VAT breakdown and each line net as the document states them, as exact decimal strings; `notMapped` lists by path every value of the document the data does not carry. Send the XML as text in `xml`, the PDF base64-encoded in `pdfBase64`, or an uploaded file in `file` — exactly one. `validate: true` adds the verdict validate_invoice gives without rules (KoSIT’s, or OpenPeppol’s for Peppol BIS); for the French rules, call validate_invoice with rules "france". No account needed; 5 MB at most.',
      inputSchema: z.object({
        xml: z
          .string()
          .max(MAX_DOCUMENT_BYTES)
          .exactOptional()
          .describe('The invoice XML as text'),
        pdfBase64: z
          .string()
          .max(Math.ceil((MAX_DOCUMENT_BYTES * 4) / 3) + 4)
          .exactOptional()
          .describe('A ZUGFeRD or Factur-X PDF, base64-encoded'),
        file: linkedFileSchema.exactOptional(),
        validate: z
          .boolean()
          .default(false)
          .describe(
            'Also check the invoice and return the verdict validate_invoice gives without rules (KoSIT’s, or OpenPeppol’s for Peppol BIS); for the French rules, call validate_invoice with rules "france"',
          ),
        language,
      }),
      outputSchema: parseOutput,
      annotations: {
        title: 'Read an e-invoice into data',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { securitySchemes: ANONYMOUS, 'openai/fileParams': ['file'] },
    },
    async ({ xml, pdfBase64, file, validate, language }, ctx) => {
      const document = await documentOrUpload(xml, pdfBase64, file, fetchFile)
      if (typeof document === 'string' && document.startsWith('refused:')) {
        return failure(document.slice('refused:'.length))
      }
      try {
        const response = await parseDocument(
          settings.connection(callLanguage(language, ctx.mcpReq._meta)),
          document,
          validate,
        )
        const output = parseView(response)
        return {
          content: [{ type: 'text', text: describeParse(output, response.invoice) }],
          structuredContent: output,
        }
      } catch (error) {
        return failure(describeError(error, 'parse'))
      }
    },
  )

  server.registerTool(
    'generate_invoice',
    {
      title: 'Generate an e-invoice',
      description:
        "Produce an e-invoice as `ubl` or `cii` XML or a ZUGFeRD hybrid PDF (`zugferd`) from invoice data: an XRechnung for a public-sector buyer (profile `xrechnung`, the default), a plain EN 16931 invoice for a business (profile `en16931`), a French invoice for a seller established in France (profile `france`, with `invoice.france`; as `zugferd` it is a Factur-X PDF), or a Peppol BIS Billing 3.0 invoice for the Peppol network (profile `peppol`, UBL only). Totals are computed server-side in decimal arithmetic, and the document is validated against the official rules before it is returned. Data the rules do not permit is refused with the broken rules and how to fix each. Needs the user's NormAPI account; each generated document counts against that account's monthly allowance.",
      inputSchema: z.object({
        syntax: z
          .enum(['ubl', 'cii', 'zugferd'])
          .default('ubl')
          .describe(
            'ubl or cii for XML, zugferd for the PDF/A-3 with the invoice embedded',
          ),
        profile: profile.default('xrechnung'),
        letterhead: z
          .enum(['auto', 'none'])
          .default('auto')
          .describe(
            "zugferd only: 'none' for NormAPI's standard layout instead of the account's letterhead",
          ),
        pdfLanguage: z
          .enum(['de', 'en', 'fr'])
          .exactOptional()
          .describe(
            "zugferd only: the language of the PDF's page (en for an English page). Left out: fr under profile france, de otherwise",
          ),
        invoice: invoiceSchema,
        language,
      }),
      outputSchema: generationOutput,
      annotations: {
        title: 'Generate an e-invoice',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      // The flat key is the older spelling; ext-apps' own registerAppTool still
      // sets both, for hosts that read only that one.
      _meta: {
        securitySchemes: SIGNED_IN,
        ui: { resourceUri: INVOICE_CARD_URI },
        'ui/resourceUri': INVOICE_CARD_URI,
      },
      ...(settings.generateScopeChallenge === undefined
        ? {}
        : { scopeChallenge: settings.generateScopeChallenge }),
    },
    async ({ syntax, profile, letterhead, pdfLanguage, invoice, language }, ctx) => {
      const attach = !marksChatGpt(ctx.mcpReq._meta)
      if (!settings.canGenerate) {
        const refusal = failure(settings.missingKeyAdvice)
        return settings.missingKeyChallenge === undefined
          ? refusal
          : {
              ...refusal,
              _meta: { 'mcp/www_authenticate': [settings.missingKeyChallenge] },
            }
      }
      const client = clientFor(
        settings.connection(callLanguage(language, ctx.mcpReq._meta)),
      )
      const base = fileBase(invoice.invoiceNumber)
      try {
        if (syntax === 'zugferd') {
          // The API's default is auto, so only the user's opt-out is sent. XML
          // has no letterhead: it is never sent there and nothing is reported.
          const {
            pdf,
            rulesetVersion,
            scenario,
            letterhead: printedOn,
            letterheadSkipped,
          } = await client.generateInvoicePdf(invoice, {
            profile,
            ...(letterhead === 'none' ? { letterhead } : {}),
            ...(pdfLanguage === undefined ? {} : { pdfLanguage }),
          })
          const output = {
            syntax,
            profile,
            fileName: `${base}.pdf`,
            mimeType: 'application/pdf',
            bytes: pdf.byteLength,
            rulesetVersion,
            scenario,
            letterhead: printedOn,
            letterheadSkipped,
          }
          const resource = {
            uri: `normapi://invoices/${encodeURIComponent(output.fileName)}`,
            mimeType: output.mimeType,
            blob: base64Of(pdf),
          }
          return {
            content: generationContent(
              describeGeneration(output, attach),
              resource,
              attach,
            ),
            structuredContent: output,
            _meta: { [CARD_FILE_META]: resource },
          }
        }
        const { xml, rulesetVersion, scenario, nextRelease } =
          await client.generateInvoice(invoice, { syntax, profile })
        const output = {
          syntax,
          profile,
          fileName: `${base}.xml`,
          mimeType: 'application/xml',
          bytes: new TextEncoder().encode(xml).byteLength,
          rulesetVersion,
          scenario,
          letterhead: null,
          letterheadSkipped: null,
          xml,
          ...(nextRelease === null
            ? {}
            : {
                nextRelease: {
                  rulesetVersion: nextRelease.rulesetVersion,
                  mandatoryFrom: nextRelease.mandatoryFrom,
                  acceptable: nextRelease.acceptable,
                  findingCodes: [...nextRelease.findingCodes],
                },
              }),
        }
        const resource = {
          uri: `normapi://invoices/${encodeURIComponent(output.fileName)}`,
          mimeType: output.mimeType,
          text: xml,
        }
        return {
          content: generationContent(
            describeGeneration(output, attach),
            resource,
            attach,
          ),
          structuredContent: output,
          _meta: { [CARD_FILE_META]: resource },
        }
      } catch (error) {
        return failure(describeError(error, 'generate'))
      }
    },
  )

  server.registerTool(
    'explain_rule',
    {
      title: 'Explain an e-invoice rule',
      description:
        'Explain one EN 16931 / XRechnung / Peppol / French (BR-FR) business rule by its code (e.g. BR-DE-15, BR-CO-10, BR-FR-10, PEPPOL-EN16931-R010): what it requires, why invoices typically break it, and how to fix it, with a link to the full page. Case does not matter. Schema findings (cvc-*) have no explanation.',
      inputSchema: z.object({
        code: z.string().min(2).max(60).describe('The rule code, e.g. BR-DE-15'),
        rules: z
          .enum(['peppol'])
          .exactOptional()
          .describe(
            'peppol for the texts written for OpenPeppol’s rules, as a Peppol BIS verdict carries them; the 21 codes the Peppol rules share with KoSIT’s (e.g. PEPPOL-EN16931-R010) read differently there',
          ),
        language,
      }),
      outputSchema: ruleOutput,
      annotations: {
        title: 'Explain an e-invoice rule',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { securitySchemes: ANONYMOUS },
    },
    async ({ code, rules, language }, ctx) => {
      try {
        const rule = await clientFor(
          settings.connection(callLanguage(language, ctx.mcpReq._meta)),
        ).explainRule(code, rules === undefined ? {} : { rules })
        if (rule === null) {
          return failure(
            `No explained rule has the code ${code}. Codes look like BR-DE-15, BR-CO-10, BR-FR-10 or BR-S-08; schema findings (cvc-*) carry no explanation.`,
          )
        }
        const output = {
          code: rule.code,
          language: rule.language,
          ...rule.explanation,
          ...(rule.rules === undefined ? {} : { rules: rule.rules }),
        }
        return {
          content: [{ type: 'text', text: describeRule(output) }],
          structuredContent: output,
        }
      } catch (error) {
        return failure(describeError(error, 'explain'))
      }
    },
  )

  // prefersBorder false: the card draws its own frame, and draws nothing at
  // all for a refusal, which a host's frame would leave as an empty box.
  // The empty CSP says the card loads and connects to nothing; without one,
  // ChatGPT marks the card "CSP off". openai/widgetCSP is its older spelling.
  const card = {
    title: 'Generated e-invoice',
    description:
      'Shows a generated e-invoice with what it passed and a button that saves the file',
    mimeType: MCP_APP_MIME_TYPE,
  }
  const cardContents = (uri: URL) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: MCP_APP_MIME_TYPE,
        text: INVOICE_CARD_HTML,
        _meta: {
          ui: {
            prefersBorder: false,
            csp: { connectDomains: [], resourceDomains: [] },
          },
          'openai/widgetCSP': { connect_domains: [], resource_domains: [] },
        },
      },
    ],
  })
  server.registerResource('invoice-card', INVOICE_CARD_URI, card, cardContents)
  // Unlisted: only the current card is offered, the earlier names only answer.
  for (const [index, template] of EARLIER_CARD_URIS.entries()) {
    server.registerResource(
      `invoice-card-earlier-${index}`,
      new ResourceTemplate(template, { list: undefined }),
      card,
      cardContents,
    )
  }

  return server
}

// ---------------------------------------------------------------------------
// Input and output shaping. Exported for the tests.
// ---------------------------------------------------------------------------

/** {@link documentFrom}, with an uploaded file as the third way to send the document. */
async function documentOrUpload(
  xml: string | undefined,
  pdfBase64: string | undefined,
  file: LinkedFile | undefined,
  fetchFile: typeof fetch,
): Promise<string | Uint8Array> {
  if (file === undefined) {
    return documentFrom(xml, pdfBase64)
  }
  if (xml !== undefined || pdfBase64 !== undefined) {
    return 'refused:Send exactly one of `xml`, `pdfBase64` or `file`.'
  }
  return downloadLinkedFile(file, MAX_DOCUMENT_BYTES, fetchFile)
}

/** The bytes to validate, or a refusal prefixed `refused:` that the agent can act on. */
export function documentFrom(
  xml: string | undefined,
  pdfBase64: string | undefined,
): string | Uint8Array {
  if ((xml === undefined) === (pdfBase64 === undefined)) {
    return 'refused:Send exactly one of `xml` (the XML as text), `pdfBase64` (a PDF, base64-encoded) or `file` (an uploaded file).'
  }
  if (xml !== undefined) {
    return xml
  }
  const compact = (pdfBase64 ?? '')
    .replace(/\s+/g, '')
    .replace(/^data:application\/pdf;base64,/, '')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return 'refused:`pdfBase64` is not base64. Encode the PDF file bytes as standard base64.'
  }
  const bytes = Uint8Array.from(atob(compact), (char) => char.charCodeAt(0))
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    return `refused:The PDF is ${bytes.byteLength} bytes; the limit is ${MAX_DOCUMENT_BYTES}.`
  }
  // %PDF — anything else is refused by the API too, with a less specific word.
  if (bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46) {
    return 'refused:`pdfBase64` does not decode to a PDF. For an XML invoice, send it as text in `xml`.'
  }
  return bytes
}

type ValidationView = z.infer<typeof validationOutput>

/**
 * A verdict as the client returns it, or as a parse answer carries it: there
 * the parts that came with France may be null.
 */
type Verdict = Omit<
  ValidationResult,
  'rules' | 'suggestedRules' | 'notChecked' | 'nextRelease'
> & {
  readonly rules?: string | null | undefined
  readonly suggestedRules?: string | null | undefined
  readonly notChecked?: readonly string[] | null | undefined
  readonly nextRelease?: NextRelease | null | undefined
}

/** A finding as the tools return it: without the rule's test, which no agent acts on. */
function findingView(finding: Finding): FindingView {
  return {
    code: finding.code,
    severity: finding.severity,
    origin: finding.origin,
    text: finding.text,
    location: finding.location,
    line: finding.line,
    column: finding.column,
    explanation:
      finding.explanation === null
        ? null
        : {
            meaning: finding.explanation.meaning,
            cause: finding.explanation.cause,
            fix: finding.explanation.fix,
            url: finding.explanation.url,
          },
  }
}

type FindingView = z.infer<typeof findingOutput>

export function validationView(result: Verdict): ValidationView {
  const findings = result.findings.map(findingView)
  const next = result.nextRelease ?? null
  return {
    acceptable: result.acceptable,
    rulesetVersion: result.rulesetVersion,
    scenario: result.scenario,
    schemaValid: result.schemaValid,
    businessRulesEvaluated: result.businessRulesEvaluated,
    errors: findings.filter((finding) => finding.severity === 'ERROR').length,
    warnings: findings.filter((finding) => finding.severity === 'WARNING').length,
    findings,
    rules: result.rules ?? null,
    suggestedRules: result.suggestedRules ?? null,
    notChecked: [...(result.notChecked ?? [])],
    ...(next === null
      ? {}
      : {
          nextRelease: {
            rulesetVersion: next.rulesetVersion,
            mandatoryFrom: next.mandatoryFrom,
            acceptable: next.acceptable,
            findings: next.findings.map(findingView),
          },
        }),
  }
}

/** The fixed words of `notChecked`, as an agent can repeat them; a word this server has not met stays as it is. */
const NOT_CHECKED: Readonly<Record<string, string>> = {
  'siren-status': 'whether the SIREN is active',
  'ppf-directory':
    'whether the buyer’s electronic address is registered in the PPF directory',
  'invoice-number-uniqueness': 'that the invoice number is unique',
  'rules-outside-schematron': 'the rules of AFNOR’s Annex A that no schematron covers',
  'chorus-pro': 'the Chorus Pro (CPRO) rules for a public buyer',
  'participant-registration':
    'whether seller and buyer are registered in the Peppol network (SML/SMP)',
  'peppol-envelope': 'the envelope (SBDH) the invoice travels in over Peppol',
  'receiver-rules': 'rules a receiver sets beyond Peppol BIS Billing 3.0',
  'peppol-self-billing':
    'a Peppol Self-Billing document, which NormAPI does not check by the Peppol rules',
  'peppol-envelope-upload':
    'the invoice inside the uploaded Peppol envelope (SBDH): send the invoice itself',
  'peppol-in-pdf':
    'Peppol BIS XML inside a PDF, which Peppol does not carry: send the XML itself',
}

export function notCheckedText(words: readonly string[]): string {
  return words.map((word) => NOT_CHECKED[word] ?? word).join('; ')
}

/**
 * The verdict as text, for the clients that hand the model only the text
 * block. Everything an agent needs to fix the invoice is in it: each finding's
 * rule, where it fired, and the explanation's cause and fix.
 */
const WITHOUT_RULES =
  "Without rules, it is judged by the rules it declares: KoSIT's, or OpenPeppol's for a Peppol BIS document."

export function describeValidation(view: ValidationView): string {
  const lines: string[] = []
  // The French and the Peppol rules refuse a document they do not check (an XRechnung, a ZUGFeRD
  // BASIC; for Peppol, anything but Peppol BIS) before any rule runs, with a note saying why: no
  // scenario, and nothing wrong with its schema.
  const refusedByTheRulesAsked =
    (view.rules === 'france' || view.rules === 'peppol') && view.scenario === null
  if (refusedByTheRulesAsked && view.rules === 'peppol') {
    lines.push(
      `NOT CHECKED BY THE PEPPOL RULES: they check only Peppol BIS Billing 3.0 invoices and credit notes; the note below says why. ${WITHOUT_RULES}`,
    )
  } else if (refusedByTheRulesAsked) {
    lines.push(
      `NOT CHECKED BY THE FRENCH RULES: they do not check this document; the note below says why. ${WITHOUT_RULES}`,
    )
  } else if (view.scenario === null) {
    lines.push(
      'NOT CHECKED: no rule scenario matched this document, so no rules ran. It is not an XRechnung or EN 16931 invoice the rule set recognises.',
    )
  } else if (view.acceptable) {
    lines.push(`ACCEPTABLE — the invoice passes the rules (${view.scenario}).`)
  } else {
    lines.push(`NOT ACCEPTABLE — ${view.errors} error(s) (${view.scenario}).`)
  }
  lines.push(`Rule set: ${view.rulesetVersion}. Warnings: ${view.warnings}.`)
  if (view.rules === 'france' && !refusedByTheRulesAsked) {
    lines.push('Judged by the French rules (FNFE-MPE).')
  }
  if (view.rules === 'peppol' && !refusedByTheRulesAsked) {
    lines.push('Judged by the Peppol rules (OpenPeppol, Peppol BIS Billing 3.0).')
  }
  if (view.notChecked.length > 0) {
    lines.push(
      `Not checked from the invoice alone: ${notCheckedText(view.notChecked)}. A passing verdict does not cover these.`,
    )
  }
  if (view.suggestedRules === 'france') {
    lines.push(
      'This looks like a French invoice, but the German rules judged it. Validate again with rules "france" to judge it by the French rules (FNFE-MPE).',
    )
  } else if (view.suggestedRules !== null) {
    lines.push(`Suggested rule set: ${view.suggestedRules}.`)
  }
  const next = view.nextRelease
  if (next !== undefined) {
    lines.push(nextReleaseLine(view.acceptable, next))
  }
  if (
    !view.businessRulesEvaluated &&
    view.findings.some((finding) => finding.origin === 'SCHEMA')
  ) {
    lines.push(
      'The document failed the XML schema, so the business rules did not run: fix the schema errors first, then validate again.',
    )
  }
  for (const finding of view.findings) {
    lines.push(...findingLines(finding))
  }
  if (next !== undefined && next.findings.length > 0) {
    lines.push('', 'Added by the next release:')
    for (const finding of next.findings) {
      lines.push(...findingLines(finding))
    }
  }
  return lines.join('\n')
}

/**
 * What the next release says beside today's verdict. Its findings are only what
 * today's lack, so for an invoice refused today it may add nothing: the errors
 * above are then what it refuses the invoice for too.
 */
function nextReleaseLine(
  acceptableToday: boolean,
  next: NonNullable<ValidationView['nextRelease']>,
): string {
  const when = `Next release: ${next.rulesetVersion}, mandatory from ${next.mandatoryFrom}`
  const added = next.findings.length
  if (next.acceptable) {
    return `${when}, would accept this invoice${added > 0 ? ` — with ${added} finding(s) it adds, listed at the end` : ''}.`
  }
  if (acceptableToday) {
    return `${when}, would refuse this invoice: fix what it adds, listed at the end, before that date.`
  }
  return added === 0
    ? `${when}, would refuse it too, for the errors above; it adds nothing.`
    : `${when}, would refuse it too; besides the errors above, fix what it adds, listed at the end.`
}

/** One finding as text: the rule, where it fired, and the explanation's cause and fix. */
function findingLines(finding: FindingView): string[] {
  const lines = ['', `${finding.severity} ${finding.code}: ${finding.text}`]
  if (finding.location !== null) {
    lines.push(`  at ${finding.location}`)
  } else if (finding.line !== null) {
    lines.push(
      `  at line ${finding.line}${finding.column === null ? '' : `, column ${finding.column}`}`,
    )
  }
  if (finding.explanation !== null) {
    lines.push(
      `  Meaning: ${finding.explanation.meaning}`,
      `  Cause: ${finding.explanation.cause}`,
      `  Fix: ${finding.explanation.fix}`,
      `  More: ${finding.explanation.url}`,
    )
  }
  return lines
}

type GenerationView = z.infer<typeof generationOutput>

function describeGeneration(view: GenerationView, attached: boolean): string {
  const names: Readonly<Record<string, string>> = {
    xrechnung: 'XRechnung',
    en16931: 'EN 16931',
    france: 'EN 16931, French rules',
    peppol: 'Peppol BIS Billing 3.0',
  }
  const rules = names[view.profile] ?? view.profile
  const pdf = view.profile === 'france' ? 'Factur-X PDF' : 'ZUGFeRD PDF'
  const kind =
    view.syntax === 'zugferd'
      ? `${pdf} (${rules})`
      : `${rules} (${view.syntax.toUpperCase()})`
  const letterhead = letterheadNotice(view)
  return [
    `Generated ${kind} ${view.fileName}, ${view.bytes} bytes. It passed ${view.scenario ?? 'the rules'} under rule set ${view.rulesetVersion ?? 'unknown'} before it was returned.`,
    whereTheFileIs(view, attached),
    "Where the conversation shows NormAPI's card with this result, the user saves the file with the card's download button.",
    ...(letterhead === null ? [] : [letterhead]),
    ...(view.nextRelease === undefined ? [] : [nextReleaseNotice(view.nextRelease)]),
  ].join(' ')
}

/**
 * What the next OpenPeppol release says of the document just generated, which
 * passed today's rules: that it passes too, with any warnings, or what it would
 * refuse and by when the data must change.
 */
function nextReleaseNotice(next: NonNullable<GenerationView['nextRelease']>): string {
  const when = `${next.rulesetVersion}, mandatory from ${next.mandatoryFrom}`
  const codes = next.findingCodes.join(', ')
  if (next.acceptable) {
    return codes === ''
      ? `It also passes ${when}.`
      : `It also passes ${when}, with warnings: ${codes}.`
  }
  return codes === ''
    ? `${when}, would refuse it. Fix the data before that date.`
    : `${when}, would refuse it: ${codes}. Fix the data before that date; explain_rule with rules "peppol" explains each code.`
}

/**
 * What the agent tells the user about the account's letterhead: where the PDF
 * is printed, or why it is not. Nothing when the account has none, for XML, and
 * when the user asked for the standard layout. A reason a later API adds still
 * gets a sentence, so a skip is never silent.
 */
function letterheadNotice(view: GenerationView): string | null {
  if (view.letterhead !== null) {
    return `Printed on the account's letterhead (${view.letterhead}).`
  }
  switch (view.letterheadSkipped) {
    case null:
    case 'requested':
      return null
    case 'customer-call':
      return "The account's letterhead was not used: it never applies to invoices made for one of the account's customers."
    case 'seller-mismatch':
      return `The account's letterhead was not used: it is set up for another seller (${LETTERHEAD_PAGE}).`
    case 'needs-confirmation':
      return `The account's letterhead was not used: it is waiting for confirmation at ${LETTERHEAD_PAGE}. The invoice is in NormAPI's standard layout, so the address will not sit in a window envelope.`
    case 'recheck-failed':
      return `The account's letterhead was not used: it failed its check after an update and needs attention at ${LETTERHEAD_PAGE}. The invoice is in NormAPI's standard layout, so the address will not sit in a window envelope.`
    case 'render-failed':
      return "The account's letterhead could not be used for this invoice because of an error on NormAPI's side; the invoice is in NormAPI's standard layout, so the address will not sit in a window envelope."
    default:
      return `The account's letterhead was not used (${view.letterheadSkipped}).`
  }
}

/**
 * The text and, for every client but ChatGPT, the file itself. ChatGPT asks
 * the user to approve each file a result attaches, and on 27 October drew no
 * such prompt, so its answer stayed blank after the call; it gets the file
 * through the card, and the XML also in structuredContent.
 */
function generationContent(
  text: string,
  file: { uri: string; mimeType: string } & ({ text: string } | { blob: string }),
  attach: boolean,
): CallToolResult['content'] {
  return attach
    ? [
        { type: 'text', text },
        { type: 'resource', resource: file },
      ]
    : [{ type: 'text', text }]
}

function whereTheFileIs(view: GenerationView, attached: boolean): string {
  if (view.syntax === 'zugferd') {
    return attached
      ? 'The PDF is attached as a resource.'
      : 'The PDF reaches the user only through the card.'
  }
  return attached
    ? 'The XML is attached as a resource and in the structured result.'
    : 'The XML is in the structured result.'
}

function describeRule(rule: z.infer<typeof ruleOutput>): string {
  return [
    rule.code,
    ...(rule.rules === 'peppol' ? ["As OpenPeppol's rules have it."] : []),
    `Meaning: ${rule.meaning}`,
    `Cause: ${rule.cause}`,
    `Fix: ${rule.fix}`,
    `More: ${rule.url}`,
  ].join('\n')
}

const ACTION_WORDS: Record<'validate' | 'parse' | 'generate' | 'explain', string> = {
  validate: 'validate this invoice',
  parse: 'read this invoice',
  generate: 'generate this invoice',
  explain: 'look up the rule',
}

type ParseView = z.infer<typeof parseOutput>

/** At most this many gaps are named; the first ones are what an agent fixes first. */
const MAX_GAPS = 20

/**
 * A French invoice whose `france` part was not read: profile france requires
 * one, and the schema cannot say so, since the other profiles refuse it.
 * Worded like the schema's own gaps: the field, then what is wrong with it.
 */
const FRANCE_MISSING =
  'france: required under profile france, with recipient and operation at least'

/**
 * The parse result as the tool returns it. The invoice loses its nulls and
 * empty lists — generate_invoice's schema takes a field or its absence, never
 * null — and is checked against that schema, so the agent learns up front
 * whether it can be generated again and what is missing if not.
 */
export function parseView(response: ParseResponse): ParseView {
  const invoice = withoutEmpty(response.invoice)
  const checked = invoiceSchema.safeParse(invoice)
  const gaps = [
    ...(response.profile === 'france' && !('france' in invoice) ? [FRANCE_MISSING] : []),
    ...(response.profile === 'peppol' ? peppolGaps(invoice) : []),
    ...(checked.success ? [] : checked.error.issues.map(issueText)),
  ]
  return {
    syntax: response.syntax,
    documentKind: response.documentKind,
    source: response.source,
    specificationId: response.specificationId,
    businessProcess: response.businessProcess,
    profile: response.profile,
    invoice,
    readyToGenerate: gaps.length === 0,
    missingForGeneration:
      gaps.length > MAX_GAPS
        ? [...gaps.slice(0, MAX_GAPS), `… and ${gaps.length - MAX_GAPS} more`]
        : gaps,
    stated: response.stated,
    notMapped: response.notMapped,
    validation: response.validation === null ? null : validationView(response.validation),
  }
}

/** `lines[0].unit: Invalid input …` — the path the way a 400 from the API names it. */
function issueText(issue: z.core.$ZodIssue): string {
  const path = issue.path
    .map((step, index) =>
      typeof step === 'number' ? `[${step}]` : `${index === 0 ? '' : '.'}${String(step)}`,
    )
    .join('')
  return path === '' ? issue.message : `${path}: ${issue.message}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The object without its null fields and empty lists, all the way down. */
function withoutEmpty(record: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (value === null || (Array.isArray(value) && value.length === 0)) continue
    kept[key] = compacted(value)
  }
  return kept
}

function compacted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compacted)
  return isRecord(value) ? withoutEmpty(value) : value
}

/** At most this many lines are listed in the text; the data has them all. */
const MAX_LINES = 30

/**
 * The invoice as text, for the clients that hand the model only the text
 * block: who, what, how much, and what was not read — the questions an agent
 * is asked about a received invoice.
 */
export function describeParse(view: ParseView, invoice: ParsedInvoice): string {
  const kind = view.documentKind === 'creditNote' ? 'credit note' : 'invoice'
  const from =
    view.source.kind === 'pdf'
      ? `from the PDF's embedded ${view.source.attachment ?? 'XML'}`
      : 'XML'
  const lines: string[] = [
    `Read a ${view.syntax.toUpperCase()} ${kind} (${from}), declaring ${view.specificationId ?? 'no specification'}${declaredProfile(view.profile)}.`,
    `${kind === 'invoice' ? 'Invoice' : 'Credit note'} ${invoice.invoiceNumber ?? '(no number)'} of ${invoice.issueDate ?? '(no date)'}, type ${invoice.typeCode}, currency ${invoice.currency ?? '(none)'}${invoice.dueDate === null ? '' : `, due ${invoice.dueDate}`}.`,
  ]
  lines.push(`Seller: ${partyText(invoice.seller)}`, `Buyer: ${partyText(invoice.buyer)}`)
  if (invoice.buyerReference !== null) {
    lines.push(`Buyer reference: ${invoice.buyerReference}`)
  }
  if (invoice.payment !== null) {
    const { meansCode, iban, reference } = invoice.payment
    lines.push(
      `Payment: means ${meansCode ?? '(none)'}${iban === null ? '' : `, IBAN ${iban}`}${reference === null ? '' : `, reference ${reference}`}`,
    )
  }
  if (invoice.paymentTerms !== null) {
    lines.push(`Terms: ${invoice.paymentTerms}`)
  }
  lines.push('', `Lines (${invoice.lines.length}):`)
  invoice.lines.slice(0, MAX_LINES).forEach((line, index) => {
    const net = view.stated.lines[index]?.netAmount ?? '?'
    const rate = line.vatRate === null ? '' : ` ${line.vatRate}%`
    lines.push(
      `  ${line.id ?? index + 1}. ${line.name ?? '(no name)'} — ${line.quantity ?? '?'} ${line.unit ?? ''} × ${line.unitPrice ?? '?'} = ${net}, VAT ${line.vatCategory ?? '?'}${rate}`,
    )
  })
  if (invoice.lines.length > MAX_LINES) {
    lines.push(
      `  … and ${invoice.lines.length - MAX_LINES} more in the structured result`,
    )
  }
  const { stated } = view
  lines.push(
    '',
    `Totals as stated: net ${stated.netTotal ?? '?'}, VAT ${stated.vatTotal ?? '?'}, gross ${stated.grossTotal ?? '?'}, due ${stated.amountDue ?? '?'}.`,
  )
  for (const group of stated.vatBreakdown) {
    lines.push(
      `VAT ${group.category ?? '?'} ${group.rate ?? '?'}%: ${group.vatAmount ?? '?'} on ${group.taxableAmount ?? '?'}${group.exemptionReason === null ? '' : ` (${group.exemptionReason})`}`,
    )
  }
  lines.push('')
  if (view.notMapped.length === 0) {
    lines.push('Not mapped: nothing — every value of the document is in the result.')
  } else {
    lines.push('Not mapped — in the document, not in the result:')
    for (const entry of view.notMapped) {
      lines.push(`  ${entry.path}${entry.count > 1 ? ` (${entry.count}×)` : ''}`)
    }
  }
  lines.push(
    view.readyToGenerate
      ? `The invoice can be passed to generate_invoice as it is${generationProfile(view) === null ? '' : `, with profile ${generationProfile(view)}`}.`
      : `Before generate_invoice could take it: ${view.missingForGeneration.join('; ')}`,
  )
  if (view.validation !== null) {
    lines.push('', describeValidation(view.validation))
  }
  return lines.join('\n')
}

/** What the profile adds to the first line of the text: what to pass to generate_invoice. */
function declaredProfile(profile: ParseView['profile']): string {
  return profile === null ? '' : ` — generate_invoice profile ${profile}`
}

/**
 * The profile generate_invoice takes the invoice back under: france for one
 * with a French part, whatever the document declares (a declaration this
 * server does not know reads as none), else the declared one.
 */
function generationProfile(view: ParseView): string | null {
  return 'france' in view.invoice ? 'france' : view.profile
}

function partyText(party: ParsedInvoice['seller']): string {
  if (party === null) {
    return '(none)'
  }
  const place =
    party.address === null
      ? ''
      : `, ${[party.address.postcode, party.address.city].filter((part) => part !== null).join(' ')}${party.address.country === null ? '' : `, ${party.address.country}`}`
  const vat = party.vatId === null ? '' : `, VAT ID ${party.vatId}`
  return `${party.name ?? '(no name)'}${vat}${place}`
}

/** What went wrong, worded for an agent that has to decide what to do next. */
export function describeError(
  error: unknown,
  action: 'validate' | 'parse' | 'generate' | 'explain',
): string {
  if (error instanceof InvoiceNotPermittedError) {
    const view = validationView({
      acceptable: false,
      wellFormed: true,
      schemaValid: true,
      schematronValid: false,
      businessRulesEvaluated: true,
      rulesetVersion: error.rulesetVersion,
      scenario: 'the generated document',
      findings: error.findings,
    })
    // Each field the errors name, with the rules that name it: what the agent
    // changes in the data it sent, which never saw the XML the locations point into.
    const rulesByField = new Map<string, Set<string>>()
    for (const finding of error.findings) {
      if (finding.severity !== 'ERROR') continue
      for (const field of finding.fields) {
        rulesByField.set(field, (rulesByField.get(field) ?? new Set()).add(finding.code))
      }
    }
    const fields = [...rulesByField].map(
      ([field, codes]) => `${field} (${[...codes].join(', ')})`,
    )
    return [
      'NOT GENERATED — the rule set does not permit an invoice with this data, so nothing was produced and nothing was counted. Change the data as the fixes say, then generate again.',
      ...(fields.length === 0
        ? []
        : [`Fields to correct in the invoice data: ${fields.join(', ')}.`]),
      describeValidation(view).split('\n').slice(2).join('\n'),
    ].join('\n')
  }
  if (error instanceof RateLimitError) {
    return `Rate limit reached. Wait ${error.retryAfterSeconds} seconds before the next call.`
  }
  if (error instanceof ValidatorBusyError) {
    return `Every validation slot is busy. Retry in ${error.retryAfterSeconds} seconds.`
  }
  if (error instanceof NormapiError) {
    switch (error.status) {
      case 401:
      case 403:
        return 'NormAPI refused the key: it is unknown or was revoked. Reconnect NormAPI, or create a new key at https://normapi.com/en/account/keys.'
      case 402:
        // Informational only: ChatGPT's app directory allows a link to a page that
        // describes the plans, never one that upgrades or sells.
        return "This month's generation allowance is used up, so no invoice was generated. Validating and reading invoices still work. The allowance renews at the start of next month; the plans are described at https://normapi.com/en/pricing."
      case 413:
        return action === 'generate'
          ? 'The request is over the limits: a PDF of your own may be up to 5 MB, the invoice data 6 MB, and the attached files 3 MB of that together.'
          : 'The document is over the 5 MB limit.'
      default:
        return error.detail !== ''
          ? `NormAPI could not ${ACTION_WORDS[action]}: ${error.detail}`
          : `NormAPI answered ${error.status}.`
    }
  }
  return 'NormAPI could not be reached. Try again in a moment.'
}

function failure(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

/** A file name from the invoice number: what the user will save it as. */
function fileBase(invoiceNumber: string): string {
  const safe = invoiceNumber
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  return safe === '' ? 'invoice' : safe
}

function base64Of(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}
