import { z } from 'zod'

// Relative imports only, and none from the app: the stdio package in
// packages/mcp bundles this directory as it is.

/**
 * The body of POST /v1/invoices, as an agent fills it in.
 *
 * Mirrors the backend's InvoiceRequest record field for field, with its size
 * and pattern constraints, because the description is all an agent reads
 * before it writes the JSON: a field missing here is a field no agent will
 * ever send. invoice-schema.test.ts compares the names against the record.
 * Whether a combination is permitted stays the rule set's verdict — those
 * come back as findings, not as schema errors.
 */

const date = z.iso.date().describe('YYYY-MM-DD')

/** Strings are accepted beside numbers so an amount never has to pass through a float. */
const decimal = (description: string) =>
  z.union([z.number(), z.string().regex(/^-?\d+(\.\d+)?$/)]).describe(description)

const vatCategory = z
  .enum(['S', 'Z', 'E', 'AE', 'K', 'G', 'O', 'L', 'M'])
  .describe(
    'UNTDID 5305: S standard, Z zero-rated, E exempt, AE reverse charge, K intra-community supply, G export, O outside scope, L Canary Islands, M Ceuta/Melilla',
  )

const address = z
  .object({
    street: z.string().max(200).exactOptional().describe('BT-35 / BT-50 / BT-64 / BT-75'),
    city: z
      .string()
      .max(100)
      .exactOptional()
      .describe(
        'BT-37 / BT-52 / BT-66 / BT-77. XRechnung requires it on the seller and the buyer (BR-DE-3, BR-DE-8)',
      ),
    postcode: z
      .string()
      .max(20)
      .exactOptional()
      .describe(
        'BT-38 / BT-53 / BT-67 / BT-78. XRechnung requires it on the seller and the buyer (BR-DE-4, BR-DE-9)',
      ),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .describe('BT-40 / BT-55 / BT-69 / BT-80, ISO 3166-1 alpha-2, e.g. DE'),
    line2: z
      .string()
      .max(200)
      .exactOptional()
      .describe(
        'BT-36 / BT-51 / BT-65 / BT-76, a second address line: a building, a floor',
      ),
    line3: z
      .string()
      .max(200)
      .exactOptional()
      .describe('BT-162 / BT-163 / BT-164 / BT-165, a third address line'),
    countrySubdivision: z
      .string()
      .max(100)
      .exactOptional()
      .describe('BT-39 / BT-54 / BT-68 / BT-79, a region or state, e.g. Bayern'),
  })
  .describe('BG-5 / BG-8 / BG-12 / BG-15. EN 16931 requires only the country.')

const deliverTo = z
  .object({
    name: z
      .string()
      .max(200)
      .exactOptional()
      .describe('BT-70, who received the goods: a branch, a warehouse, a site'),
    locationId: z
      .string()
      .max(100)
      .exactOptional()
      .describe('BT-71, an identifier of the place, e.g. its GLN'),
    locationIdScheme: z
      .string()
      .regex(/^[0-9]{4}$/)
      .exactOptional()
      .describe(
        "BT-71-1, ISO 6523 ICD of locationId: 0088 for a GLN; absent means the seller's own",
      ),
    address: address.exactOptional().describe('BG-15, the delivery address'),
  })
  .describe(
    'BG-13: where the supply went, when not simply to the buyer. Required for VAT category K: the country the goods went to (BR-IC-12).',
  )

const period = z
  .object({
    startDate: date.exactOptional().describe('BT-73 / BT-134, YYYY-MM-DD'),
    endDate: date.exactOptional().describe('BT-74 / BT-135, YYYY-MM-DD'),
  })
  .describe(
    'A period: either end may stand alone (BR-CO-19, BR-CO-20); the end not before the start (BR-29, BR-30)',
  )

const contact = z
  .object({
    name: z.string().max(200).exactOptional().describe('BT-41'),
    phone: z.string().max(50).exactOptional().describe('BT-42'),
    email: z.string().max(254).exactOptional().describe('BT-43'),
  })
  .describe(
    'BG-6. XRechnung requires all three on the seller (BR-DE-2, BR-DE-5 to 7); EN 16931 none.',
  )

const identifier = z
  .object({
    id: z.string().min(1).max(100).describe('BT-29'),
    scheme: z
      .string()
      .regex(/^[0-9]{4}$/)
      .exactOptional()
      .describe('BT-29-1, ISO 6523 ICD: 0088 for a GLN'),
  })
  .describe("One more of the seller's identifiers")

const party = z.object({
  name: z.string().min(1).max(200).describe('BT-27 / BT-44, the legal name'),
  identifier: z
    .string()
    .max(100)
    .exactOptional()
    .describe(
      'BT-29 / BT-46. A seller without a VAT id repeats its tax number here: BT-32 alone satisfies BR-DE-16 but not BR-CO-26.',
    ),
  identifierScheme: z
    .string()
    .regex(/^[0-9]{4}$/)
    .exactOptional()
    .describe(
      'BT-29-1 / BT-46-1, ISO 6523 ICD of identifier: 0009 for a French SIRET, 0088 for a GLN. Only with an identifier; under profile france an identifier needs it (BR-FR-CO-10), except a public invoice’s SIRET, which gets 0009. Never 0231: france.singleTaxablePerson writes that one',
    ),
  vatId: z.string().max(30).exactOptional().describe('BT-31 / BT-48, e.g. DE123456789'),
  taxNumber: z
    .string()
    .max(30)
    .exactOptional()
    .describe('BT-32, the German Steuernummer'),
  electronicAddress: z
    .string()
    .max(254)
    .exactOptional()
    .describe(
      'BT-34 / BT-49, an email address unless a scheme says otherwise. XRechnung requires both (PEPPOL-EN16931-R020 seller, R010 buyer); EN 16931 neither. Profile france requires both (BR-FR-13 seller, BR-FR-12 buyer) and fills in a French business buyer’s from its SIREN (scheme 0225). Profile peppol requires both, each with a scheme from Peppol’s list (PEPPOL-EN16931-R020 seller, R010 buyer).',
    ),
  electronicAddressScheme: z
    .string()
    .regex(/^[0-9A-Z]{2,10}$/)
    .exactOptional()
    .describe(
      'EAS code for the electronic address; EM (email) when absent, except under profile peppol, which needs one from Peppol’s list, e.g. 0088 for a GLN or 9930 for a German VAT number',
    ),
  address,
  contact: contact.exactOptional(),
  tradingName: z
    .string()
    .max(200)
    .exactOptional()
    .describe('BT-28 / BT-45, the name the party trades under beside its legal name'),
  registrationId: z
    .string()
    .max(100)
    .exactOptional()
    .describe(
      'BT-30 / BT-47, the register entry, e.g. HRB 123456 for a GmbH; identifies a seller for BR-CO-26 like a VAT id does',
    ),
  registrationIdScheme: z
    .string()
    .regex(/^[0-9]{4}$/)
    .exactOptional()
    .describe(
      'BT-30-1 / BT-47-1, ISO 6523 ICD of registrationId: none for a German register number, 0002 for a French SIREN',
    ),
  legalInformation: z
    .string()
    .max(1000)
    .exactOptional()
    .describe(
      'BT-33, seller only: what company law wants on business letters beyond the name, e.g. "Sitz Berlin, Amtsgericht Charlottenburg · Geschäftsführer: Maria Muster" (§ 35a GmbHG)',
    ),
  additionalIdentifiers: z
    .array(identifier)
    .max(10)
    .exactOptional()
    .describe(
      "Seller only: the seller's further identifiers (BT-29 repeats), after identifier. A buyer has one (BT-46): refused on the buyer",
    ),
})

const card = z
  .object({
    number: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[^0-9]*([0-9][^0-9]*){0,10}$/)
      .describe(
        'BT-87, masked: at most the first 6 and the last 4 digits, never the full number. Send digits without mask characters.',
      ),
    holder: z.string().max(200).exactOptional().describe('BT-88'),
    network: z
      .string()
      .max(50)
      .exactOptional()
      .describe('VISA, MasterCard …; UBL writes NA when absent'),
  })
  .describe('BG-18, with payment means 48, 54 or 55')

const directDebit = z
  .object({
    mandateReference: z.string().max(35).exactOptional().describe('BT-89'),
    creditorId: z
      .string()
      .max(35)
      .exactOptional()
      .describe('BT-90, the SEPA creditor identifier'),
    debitedAccount: z
      .string()
      .max(34)
      .exactOptional()
      .describe('BT-91, the buyer IBAN debited'),
  })
  .describe('BG-19, with payment means 59. Leave out the payee IBAN (BR-DE-25-b).')

const payment = z
  .object({
    meansCode: z
      .string()
      .regex(/^([0-9]{1,3}|ZZZ)$/)
      .describe(
        'BT-81, UNTDID 4461: 58 SEPA credit transfer, 30 credit transfer, 59 SEPA direct debit, 48/54/55 card, 10 cash, ZZZ mutually defined',
      ),
    iban: z
      .string()
      .max(34)
      .exactOptional()
      .describe('BT-84, the payee account; required for transfers (BR-DE-23-a)'),
    reference: z
      .string()
      .max(140)
      .exactOptional()
      .describe('BT-83, what the payer should quote'),
    meansText: z
      .string()
      .max(200)
      .exactOptional()
      .describe('BT-82, the payment means in words'),
    accountName: z
      .string()
      .max(200)
      .exactOptional()
      .describe('BT-85, the payee account holder'),
    bic: z
      .string()
      .regex(/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/)
      .exactOptional()
      .describe('BT-86, the payee bank'),
    card: card.exactOptional(),
    directDebit: directDebit.exactOptional(),
    additionalAccounts: z
      .array(
        z
          .object({
            iban: z.string().min(1).max(34).describe('BT-84'),
            accountName: z.string().max(200).exactOptional().describe('BT-85'),
            bic: z
              .string()
              .regex(/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/)
              .exactOptional()
              .describe('BT-86'),
          })
          .describe('BG-17, one more account the payer may pay into'),
      )
      .max(10)
      .exactOptional()
      .describe('Further payee accounts, under the same meansCode'),
  })
  .describe(
    'BG-16 and the group its code calls for: BG-17 transfer, BG-18 card, BG-19 direct debit',
  )

const payee = z
  .object({
    name: z.string().min(1).max(200).describe('BT-59'),
    identifier: z.string().max(100).exactOptional().describe('BT-60'),
    identifierScheme: z
      .string()
      .regex(/^[0-9]{4}$/)
      .exactOptional()
      .describe('BT-60-1, ISO 6523 ICD of identifier: 0088 for a GLN'),
    registrationId: z
      .string()
      .max(100)
      .exactOptional()
      .describe('BT-61, the register entry'),
    registrationIdScheme: z
      .string()
      .regex(/^[0-9]{4}$/)
      .exactOptional()
      .describe('BT-61-1, ISO 6523 ICD of registrationId'),
  })
  .describe(
    'BG-10, who receives the payment when it is not the seller, e.g. a factoring company',
  )

const taxRepresentative = z
  .object({
    name: z.string().min(1).max(200).describe('BT-62'),
    vatId: z.string().min(1).max(30).describe('BT-63'),
    address: address.describe('BG-12'),
  })
  .describe(
    "BG-11, the seller's tax representative. Not with france.singleTaxablePerson, which takes the same place",
  )

const adjustment = {
  amount: decimal('Two decimals. Give amount or percent, exactly one.').exactOptional(),
  percent: decimal('Give amount or percent, exactly one.').exactOptional(),
  baseAmount: decimal(
    'What the percentage is taken of. Only with percent (PEPPOL-EN16931-R042).',
  ).exactOptional(),
  reason: z.string().max(500).exactOptional().describe('This or reasonCode is required'),
  reasonCode: z
    .string()
    .regex(/^[0-9A-Z]{1,3}$/)
    .exactOptional()
    .describe(
      'UNTDID 5189 for an allowance (95 discount), UNTDID 7161 for a charge (FC freight)',
    ),
}

const allowanceCharge = z
  .object({
    ...adjustment,
    vatCategory,
    vatRate: decimal('Percent').exactOptional(),
    vatExemptionReason: z
      .string()
      .max(500)
      .exactOptional()
      .describe('BT-120, as on a line'),
  })
  .describe('A document-level allowance (BG-20) or charge (BG-21)')

const lineAllowanceCharge = z
  .object(adjustment)
  .describe(
    'A line allowance (BG-27) or charge (BG-28); it changes the line net, in the line VAT category',
  )

const attachment = z
  .object({
    id: z
      .string()
      .max(200)
      .exactOptional()
      .describe(
        "BT-122, the document's number or name; the filename when absent (BR-52)",
      ),
    description: z.string().max(500).exactOptional().describe('BT-123'),
    filename: z
      .string()
      .max(200)
      .exactOptional()
      .describe('BT-125-2, unique within the invoice (BR-DE-22)'),
    mimeCode: z
      .string()
      .max(100)
      .exactOptional()
      .describe(
        'BT-125-1, one of BR-CL-24: application/pdf, image/png, image/jpeg, text/csv, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/vnd.oasis.opendocument.spreadsheet',
      ),
    content: z
      .base64()
      .exactOptional()
      .describe(
        'BT-125, the file as base64, with filename and mimeCode; it must be of that type. At most 3 MB of files per invoice.',
      ),
    url: z
      .string()
      .max(2000)
      .regex(/^https?:\/\/\S+$/)
      .exactOptional()
      .describe('BT-124, where the buyer can fetch the document'),
  })
  .describe(
    'BG-24, a supporting document: a file inside the invoice (a timesheet, a delivery note), a link, or a reference alone',
  )

const line = z.object({
  id: z.string().max(50).exactOptional().describe('BT-126; assigned 1..n when absent'),
  name: z.string().min(1).max(200).describe('BT-153'),
  description: z.string().max(1000).exactOptional().describe('BT-154'),
  quantity: decimal('BT-129, up to six decimals'),
  unit: z
    .string()
    .regex(/^[0-9A-Z]{1,8}$/)
    .describe('BT-130, UN/ECE Rec 20: C62 piece, HUR hour, DAY day, KGM kilogram …'),
  unitPrice: decimal(
    'BT-146, net, up to six decimals; per baseQuantity units when one is given',
  ),
  vatCategory,
  vatRate: decimal('BT-152, percent; required for category S').exactOptional(),
  vatExemptionReason: z
    .string()
    .max(500)
    .exactOptional()
    .describe('BT-120; the rule set wants it for the exempt-family categories'),
  allowances: z.array(lineAllowanceCharge).max(20).exactOptional(),
  charges: z.array(lineAllowanceCharge).max(20).exactOptional(),
  period: period.exactOptional().describe('BG-26, the period this line covers'),
  orderLineReference: z
    .string()
    .max(50)
    .exactOptional()
    .describe("BT-132, the line of the buyer's purchase order this one bills"),
  note: z.string().max(1000).exactOptional().describe('BT-127, free text on this line'),
  sellerItemId: z
    .string()
    .max(100)
    .exactOptional()
    .describe("BT-155, the seller's article number"),
  buyerItemId: z
    .string()
    .max(100)
    .exactOptional()
    .describe("BT-156, the buyer's own number for the article"),
  standardItemId: z
    .string()
    .max(100)
    .exactOptional()
    .describe('BT-157, e.g. the GTIN (EAN) on the packaging'),
  standardItemIdScheme: z
    .string()
    .regex(/^[0-9]{4}$/)
    .exactOptional()
    .describe('BT-157-1, ISO 6523 ICD of standardItemId; 0160 (GTIN) when absent'),
  listPrice: decimal(
    'BT-148, the price before the price discount, at least unitPrice, up to six decimals; the discount (BT-147) is listPrice − unitPrice',
  ).exactOptional(),
  baseQuantity: decimal(
    'BT-149, how many units unitPrice and listPrice are for, e.g. 100 for a price per hundred; 1 when absent',
  ).exactOptional(),
  attributes: z
    .array(
      z
        .object({
          name: z.string().min(1).max(200).describe('BT-160, e.g. Colour'),
          value: z.string().min(1).max(500).describe('BT-161, e.g. Blue'),
        })
        .describe('BG-32, one attribute of the item'),
    )
    .max(50)
    .exactOptional(),
  originCountry: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .exactOptional()
    .describe('BT-159, where the item comes from, ISO 3166-1 alpha-2'),
  classifications: z
    .array(
      z
        .object({
          code: z.string().min(1).max(100).describe('BT-158'),
          scheme: z
            .string()
            .regex(/^[A-Z0-9]{1,3}$/)
            .describe('BT-158-1, UNTDID 7143: TST UNSPSC, IB ISBN, HS customs tariff'),
          version: z
            .string()
            .max(35)
            .exactOptional()
            .describe("BT-158-2, the scheme's version"),
        })
        .describe('The item in one classification scheme'),
    )
    .max(10)
    .exactOptional(),
  netAmount: decimal(
    "BT-131 as the seller states it, two decimals at most, written in place of quantity × unitPrice ÷ baseQuantity less the line's allowances plus its charges, and summed into the totals. Only to keep another program's line net; XRechnung warns beyond 0.02 of difference from the line's own figures (PEPPOL-EN16931-R120) and refuses nothing for it",
  ).exactOptional(),
})

const statedVat = z
  .object({
    category: vatCategory.describe('BT-118 of the VAT group this states'),
    rate: decimal('BT-119 of the group, percent; 20 and 20.00 are one rate'),
    vatAmount: decimal(
      'BT-117, the VAT you charged on this group, two decimals at most. Within 1.00 of the computed amount and with its sign; 0 for Z, E, AE, K, G and O',
    ),
  })
  .describe('The VAT charged on one VAT category and rate')

/**
 * What only France asks: the backend's France record (France.java), described
 * from @normapi/client's FranceInput for an agent that writes one.
 */
const france = z
  .object({
    recipient: z
      .enum(['business', 'abroad', 'consumer', 'public'])
      .describe(
        "Who the invoice is for: business, a business in France (note BAR B2B; the buyer's SIREN is required); abroad, a business outside France (B2BINT; the only one for categories K and G); consumer, a private person (B2C); public, a French public buyer, whose invoices go through Chorus Pro (note ADN B2G; SIREN and SIRET required)",
      ),
    operation: z
      .enum(['goods', 'services', 'mixed'])
      .describe(
        'What is invoiced, the letter of BT-23: goods B, services S, mixed M (goods and services not incidental to one another)',
      ),
    stage: z
      .enum(['standard', 'paid', 'final'])
      .exactOptional()
      .describe(
        'The digit of BT-23: standard 1 (when absent); paid 2, already paid, with dueDate the payment date and prepaidAmount the whole total (BR-FR-CO-09); final 4, the invoice after a prepayment',
      ),
    vatOnDebits: z
      .boolean()
      .exactOptional()
      .describe(
        'The option to pay VAT on debits (BT-8), which concerns services: refused with operation goods. False when absent',
      ),
    vatFranchise: z
      .boolean()
      .exactOptional()
      .describe(
        'The seller charges no VAT (franchise en base, CGI 293 B): every line, allowance and charge in category E. False when absent',
      ),
    discountTerms: z
      .string()
      .max(500)
      .exactOptional()
      .describe(
        'The early-payment discount, or its absence, in words (note AAB). Absent: the note says there is none',
      ),
    latePenalty: z
      .string()
      .max(500)
      .exactOptional()
      .describe(
        'The late-payment penalty rate in words (note PMD). Absent: the legal rate',
      ),
    recoveryFee: z
      .string()
      .max(500)
      .exactOptional()
      .describe('The fixed recovery fee in words (note PMT). Absent: EUR 40 (D441-5)'),
    serviceCode: z
      .string()
      .max(100)
      .regex(/^[A-Za-z0-9._-]+$/)
      .exactOptional()
      .describe(
        "A public buyer's code service (BT-46, scheme 0224), which Chorus Pro may require. CII only: refused with ubl and zugferd",
      ),
    singleTaxablePerson: z
      .object({
        memberId: z
          .string()
          .min(1)
          .describe("The seller's identifier as a member, 9 digits (BT-29, scheme 0231)"),
        name: z.string().min(1).max(200).describe('BT-62'),
        vatId: z.string().min(1).describe('BT-63'),
        address: address.describe('BG-12'),
      })
      .exactOptional()
      .describe('The single taxable person (assujetti unique) the seller is a member of'),
    billingAddress: address
      .exactOptional()
      .describe(
        "Where the buyer is billed, when not at its own address (L441-9). On the PDF's page only: EN 16931 has no term for it",
      ),
  })
  .describe(
    "What only France asks: required with profile france, refused with any other. The rest is in the usual fields: the SIREN is registrationId with registrationIdScheme 0002, the SIRET identifier with identifierScheme 0009, a public buyer's engagement number orderReference.",
  )

export const invoiceSchema = z.object({
  invoiceNumber: z.string().min(1).max(100).describe('BT-1'),
  issueDate: date.describe('BT-2, YYYY-MM-DD'),
  typeCode: z
    .string()
    .regex(/^[0-9]{3}$/)
    .exactOptional()
    .describe(
      'BT-3, UNTDID 1001; 380 when absent. 381 credit note, 384 corrected invoice, 326 partial, 389 self-billed, 875/876/877 construction invoices.',
    ),
  precedingInvoices: z
    .array(
      z.object({
        number: z.string().min(1).max(100).describe('BT-25'),
        issueDate: date.exactOptional().describe('BT-26'),
      }),
    )
    .max(50)
    .exactOptional()
    .describe(
      'BG-3, the invoices this one corrects, credits or settles. CII and ZUGFeRD carry one.',
    ),
  dueDate: date
    .exactOptional()
    .describe('BT-9. XRechnung wants this or paymentTerms on a payable invoice.'),
  deliveryDate: date
    .exactOptional()
    .describe('BT-72. Omitting it and invoicePeriod draws an advisory.'),
  deliverTo: deliverTo.exactOptional(),
  invoicePeriod: period
    .exactOptional()
    .describe(
      'BG-14, the period a monthly or yearly invoice covers, instead of deliveryDate or beside it',
    ),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .describe('BT-5, ISO 4217, e.g. EUR'),
  taxCurrency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .exactOptional()
    .describe(
      'BT-6, ISO 4217: the currency the VAT is accounted in, when it differs from currency. Only with vatTotalInTaxCurrency (BR-53). Under profile france it must be EUR, and is filled in as EUR when left out for an invoice in another currency (BR-FR-CO-12)',
    ),
  buyerReference: z
    .string()
    .max(200)
    .exactOptional()
    .describe(
      'BT-10: the Leitweg-ID for public-sector buyers, else the buyer reference. Mandatory in XRechnung (BR-DE-15), optional in EN 16931.',
    ),
  orderReference: z
    .string()
    .max(100)
    .exactOptional()
    .describe("BT-13, the buyer's purchase order number"),
  salesOrderReference: z
    .string()
    .max(100)
    .exactOptional()
    .describe("BT-14, the seller's own order number, e.g. the order confirmation"),
  tenderReference: z
    .string()
    .max(100)
    .exactOptional()
    .describe('BT-17, the tender or lot the invoice belongs to'),
  invoicedObject: z
    .string()
    .max(100)
    .exactOptional()
    .describe('BT-18, what is billed by its number, e.g. a meter or a subscription'),
  invoicedObjectScheme: z
    .string()
    .regex(/^[A-Z0-9]{1,3}$/)
    .exactOptional()
    .describe('BT-18-1, UNTDID 1153 code of invoicedObject. Only with invoicedObject'),
  buyerAccountingReference: z
    .string()
    .max(100)
    .exactOptional()
    .describe('BT-19, where the buyer books the invoice, e.g. a cost centre'),
  contractReference: z.string().max(100).exactOptional().describe('BT-12'),
  projectReference: z.string().max(100).exactOptional().describe('BT-11'),
  despatchAdviceReference: z
    .string()
    .max(100)
    .exactOptional()
    .describe('BT-16, the delivery note (Lieferschein) number'),
  attachments: z.array(attachment).max(20).exactOptional().describe('BG-24'),
  note: z
    .string()
    .max(1000)
    .exactOptional()
    .describe(
      'BT-22, the first note, which has no subject code; a note with one goes in notes',
    ),
  notes: z
    .array(
      z
        .object({
          text: z.string().min(1).max(1000).describe('BT-22'),
          subjectCode: z
            .string()
            .regex(/^[A-Z]{3}$/)
            .exactOptional()
            .describe(
              'BT-21, UNTDID 4451: AAI general information, REG regulatory, ABL legal',
            ),
        })
        .describe('BG-1, one note'),
    )
    .max(50)
    .exactOptional()
    .describe(
      'Further notes after note, each with what it is about. Under profile france not with PMT, PMD, AAB, BAR, ADN or TXD: france writes those',
    ),
  seller: party.describe(
    'BG-4. Needs a VAT id or tax number (BR-DE-16); XRechnung also a contact (BR-DE-2).',
  ),
  buyer: party.describe('BG-7'),
  payee: payee.exactOptional(),
  taxRepresentative: taxRepresentative.exactOptional(),
  payment: payment
    .exactOptional()
    .describe(
      'BG-16 and the group its code calls for. Required under XRechnung (BR-DE-1); an EN 16931 invoice may leave it out',
    ),
  paymentTerms: z.string().max(1000).exactOptional().describe('BT-20'),
  allowances: z.array(allowanceCharge).max(100).exactOptional().describe('BG-20'),
  charges: z
    .array(allowanceCharge)
    .max(100)
    .exactOptional()
    .describe('BG-21: freight, packaging …'),
  prepaidAmount: decimal(
    'BT-113, already paid; the amount due is the total less this',
  ).exactOptional(),
  vatTotalInTaxCurrency: decimal(
    'BT-111, the VAT total in taxCurrency, two decimals. You state it from the day’s exchange rate; it is not computed. Under profile france, an invoice not in EUR needs it',
  ).exactOptional(),
  lines: z
    .array(line)
    .min(1)
    .max(500)
    .describe('BG-25. Totals are computed server-side in decimal arithmetic.'),
  france: france.exactOptional(),
  vatBreakdown: z
    .array(statedVat)
    .max(100)
    .exactOptional()
    .describe(
      'The VAT you charged per category and rate, in place of the computed round2(taxable × rate). For a shop whose prices include VAT and whose cents differ from that computation. Every entry needs a line, allowance or charge in its group; a group without an entry keeps the computed amount',
    ),
})

export type InvoiceData = z.infer<typeof invoiceSchema>
