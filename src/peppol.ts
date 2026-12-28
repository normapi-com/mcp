/**
 * What profile=peppol would refuse in a parsed invoice, named before an agent
 * spends a generation on it (spec 2026-12-18 § 8.4), each worded like the
 * schema's own gaps: the field, then what is wrong with it.
 *
 * It holds the presence rules only: an electronic address and its scheme from
 * Peppol's list, a reference, one document note, and between two German parties
 * what Germany's DE-R rules ask to be present. The rules that check a value's
 * form or a payment means' group are warnings, or refused by generate_invoice's
 * 422 with the field named, as BR-DE's are under profile xrechnung.
 */

/**
 * Peppol's electronic address schemes (EAS), the 83 codes PEPPOL-EN16931-CL008
 * accepts, as PeppolRequestCheck.ELECTRONIC_ADDRESS_SCHEMES holds them;
 * peppol.test.ts reads that list from the Java source. Ten to a row, as there.
 */
// prettier-ignore
export const PEPPOL_ELECTRONIC_ADDRESS_SCHEMES: ReadonlySet<string> = new Set([
  '0002', '0007', '0009', '0060', '0088', '0096', '0097', '0106', '0130', '0135',
  '0142', '0151', '0158', '0183', '0184', '0188', '0190', '0191', '0192', '0195',
  '0196', '0198', '0199', '0200', '0201', '0204', '0208', '0209', '0210', '0211',
  '0216', '0218', '0221', '0225', '0230', '0235', '0240', '0242', '0244', '0245',
  '0246', '0248', '9910', '9913', '9914', '9915', '9918', '9919', '9920', '9922',
  '9923', '9924', '9925', '9926', '9927', '9928', '9929', '9930', '9931', '9932',
  '9933', '9934', '9935', '9936', '9937', '9938', '9939', '9940', '9941', '9942',
  '9943', '9944', '9945', '9946', '9947', '9948', '9949', '9950', '9951', '9952',
  '9953', '9957', '9959',
])

const EAS = "Peppol's list of electronic address schemes (EAS)"
const NOT_EMAIL = 'an e-mail address (EM) cannot be a Peppol address'
const BOTH_GERMAN = 'when seller and buyer are both in Germany'

/** The VAT categories for which DE-R-016 asks the seller's VAT id. */
const TAXABLE_CATEGORIES: ReadonlySet<string> = new Set([
  'S',
  'Z',
  'E',
  'AE',
  'K',
  'G',
  'L',
  'M',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function part(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined
}

function given(value: unknown): boolean {
  return value !== undefined && value !== null
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** The gap in a party's electronic address, if any: PEPPOL-EN16931-R020 or R010, then CL008. */
function addressGap(
  invoice: Record<string, unknown>,
  party: 'seller' | 'buyer',
  rule: 'R020' | 'R010',
): string | null {
  const holder = part(invoice, party)
  if (!given(part(holder, 'electronicAddress'))) {
    return `${party}.electronicAddress: required under profile peppol (PEPPOL-EN16931-${rule}), with a scheme from ${EAS}`
  }
  const scheme = part(holder, 'electronicAddressScheme')
  if (!given(scheme)) {
    return `${party}.electronicAddressScheme: required under profile peppol, from ${EAS}, such as 0088 for a GLN or 9930 for a German VAT number; ${NOT_EMAIL}`
  }
  if (typeof scheme === 'string' && PEPPOL_ELECTRONIC_ADDRESS_SCHEMES.has(scheme)) {
    return null
  }
  const name = typeof scheme === 'string' ? scheme : JSON.stringify(scheme)
  return `${party}.electronicAddressScheme: '${name}' is not on ${EAS}; ${NOT_EMAIL}`
}

function inGermany(invoice: Record<string, unknown>, party: 'seller' | 'buyer'): boolean {
  return part(part(part(invoice, party), 'address'), 'country') === 'DE'
}

/** The DE-R rules' presence rules, in code order. */
function germanGaps(invoice: Record<string, unknown>): string[] {
  const gaps: string[] = []
  const ask = (holder: unknown, key: string, field: string, code: string) => {
    if (!given(part(holder, key))) {
      gaps.push(`${field}: required under profile peppol ${BOTH_GERMAN} (${code})`)
    }
  }
  const seller = part(invoice, 'seller')
  const contact = part(seller, 'contact')
  const sellerAddress = part(seller, 'address')
  const buyerAddress = part(part(invoice, 'buyer'), 'address')
  const deliveryAddress = part(part(invoice, 'deliverTo'), 'address')
  ask(invoice, 'payment', 'payment', 'DE-R-001')
  ask(seller, 'contact', 'seller.contact', 'DE-R-002')
  ask(sellerAddress, 'city', 'seller.address.city', 'DE-R-003')
  ask(sellerAddress, 'postcode', 'seller.address.postcode', 'DE-R-004')
  if (given(contact)) {
    ask(contact, 'name', 'seller.contact.name', 'DE-R-005')
    ask(contact, 'phone', 'seller.contact.phone', 'DE-R-006')
    ask(contact, 'email', 'seller.contact.email', 'DE-R-007')
  }
  ask(buyerAddress, 'city', 'buyer.address.city', 'DE-R-008')
  ask(buyerAddress, 'postcode', 'buyer.address.postcode', 'DE-R-009')
  if (given(deliveryAddress)) {
    ask(deliveryAddress, 'city', 'deliverTo.address.city', 'DE-R-010')
    ask(deliveryAddress, 'postcode', 'deliverTo.address.postcode', 'DE-R-011')
  }
  const taxable = ['lines', 'allowances', 'charges']
    .flatMap((key) => list(part(invoice, key)))
    .some((entry) => {
      const category = part(entry, 'vatCategory')
      return typeof category === 'string' && TAXABLE_CATEGORIES.has(category)
    })
  if (
    taxable &&
    !given(part(seller, 'vatId')) &&
    !given(part(seller, 'taxNumber')) &&
    !given(part(invoice, 'taxRepresentative'))
  ) {
    gaps.push(
      `seller.vatId: required under profile peppol ${BOTH_GERMAN} and a line, allowance or charge has VAT category S, Z, E, AE, K, G, L or M, unless seller.taxNumber or taxRepresentative is given (DE-R-016)`,
    )
  }
  return gaps
}

/**
 * What profile=peppol would refuse in this invoice, in the order the API refuses
 * it; empty when the presence rules are met.
 */
export function peppolGaps(invoice: Record<string, unknown>): string[] {
  const gaps = [
    addressGap(invoice, 'seller', 'R020'),
    addressGap(invoice, 'buyer', 'R010'),
  ].filter((gap): gap is string => gap !== null)
  const german = inGermany(invoice, 'seller') && inGermany(invoice, 'buyer')
  if (german) {
    if (!given(part(invoice, 'buyerReference'))) {
      gaps.push(
        `buyerReference: required under profile peppol ${BOTH_GERMAN}; an orderReference does not replace it (DE-R-015)`,
      )
    }
    return [...gaps, ...germanGaps(invoice)]
  }
  if (
    !given(part(invoice, 'buyerReference')) &&
    !given(part(invoice, 'orderReference'))
  ) {
    gaps.push(
      'buyerReference: required under profile peppol unless orderReference is given (PEPPOL-EN16931-R003)',
    )
  }
  const notes =
    (given(part(invoice, 'note')) ? 1 : 0) + list(part(invoice, 'notes')).length
  if (notes > 1) {
    gaps.push(
      `notes: Peppol allows one document note (note, or one entry of notes) unless seller and buyer are both in Germany; this invoice has ${notes} (PEPPOL-EN16931-R002)`,
    )
  }
  return gaps
}
