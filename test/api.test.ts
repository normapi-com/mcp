import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { parseResponseSchema, parsedInvoiceSchema } from '../src/api'
import { invoiceSchema } from '../src/invoice-schema'

/**
 * The parsed invoice against the invoice generate_invoice takes.
 * They are one shape — /v1/parse answers in the request of /v1/invoices — read
 * two ways: every field nullable and present on the one side, optional on the
 * other. invoice-schema.test.ts holds the generation schema to the backend's
 * record; this holds the parse schema to it, so a field the backend gains has
 * to reach both, or an agent is shown a field it can read and not send back.
 * France's fields too, since generate_invoice writes French invoices.
 */

/** Every object in the schema, by path, with its field names. */
function objects(schema: z.core.$ZodType, path = ''): Map<string, string[]> {
  const found = new Map<string, string[]>()
  const visit = (node: z.core.$ZodType, at: string): void => {
    if (
      node instanceof z.ZodOptional ||
      node instanceof z.ZodExactOptional ||
      node instanceof z.ZodNullable ||
      node instanceof z.ZodCatch
    ) {
      visit(node.unwrap(), at)
    } else if (node instanceof z.ZodDefault) {
      visit(node.unwrap(), at)
    } else if (node instanceof z.ZodArray) {
      visit(node.element, `${at}[]`)
    } else if (node instanceof z.ZodObject) {
      const shape: Record<string, z.core.$ZodType> = node.shape
      found.set(at, Object.keys(shape).sort())
      for (const [name, child] of Object.entries(shape)) {
        visit(child, `${at}.${name}`)
      }
    }
  }
  visit(schema, path)
  return found
}

describe('the parsed invoice against the invoice generate_invoice takes', () => {
  it('reads nested objects at all', () => {
    expect(objects(invoiceSchema).get('.france.billingAddress')).toContain('postcode')
    expect(objects(parsedInvoiceSchema).get('.france.billingAddress')).toContain(
      'postcode',
    )
  })

  it('has the same objects with the same fields, France included', () => {
    expect(Object.fromEntries(objects(parsedInvoiceSchema))).toEqual(
      Object.fromEntries(objects(invoiceSchema)),
    )
  })
})

describe('the verdict a parse answer carries', () => {
  const verdict = {
    acceptable: true,
    wellFormed: true,
    schemaValid: true,
    schematronValid: true,
    businessRulesEvaluated: true,
    rulesetVersion: 'v2026-08-31',
    scenario: 'EN16931 (CII)',
    findings: [],
  }
  const read = (value: unknown) => parseResponseSchema.shape.validation.parse(value)

  it('keeps the rules, the suggestion and what was not checked', () => {
    expect(
      read({
        ...verdict,
        rules: 'france',
        suggestedRules: 'france',
        notChecked: ['siren-status', 'ppf-directory'],
      }),
    ).toMatchObject({
      rules: 'france',
      suggestedRules: 'france',
      notChecked: ['siren-status', 'ppf-directory'],
    })
  })

  it('reads a verdict without them as before', () => {
    const plain = read(verdict)
    expect(plain).toMatchObject(verdict)
    expect(plain?.rules ?? null).toBeNull()
    expect(plain?.notChecked ?? null).toBeNull()
  })

  it('reads a part of the wrong type as absent, and keeps the verdict', () => {
    const odd = read({ ...verdict, rules: 7, notChecked: 'siren-status' })
    expect(odd).toMatchObject(verdict)
    expect(odd?.rules ?? null).toBeNull()
    expect(odd?.notChecked ?? null).toBeNull()
  })

  it('reads the nextRelease of a parse verdict, and drops a malformed one', () => {
    const nextRelease = {
      rulesetVersion: 'Peppol BIS Billing 3.1.0 (OpenPeppol, CEN 1.3.17)',
      mandatoryFrom: '2027-02-22',
      acceptable: false,
      findings: [
        {
          code: 'PEPPOL-EN16931-R010',
          severity: 'ERROR',
          text: 'Buyer electronic address MUST be provided',
          origin: 'SCHEMATRON',
          location: '/*:Invoice[1]',
          line: null,
          column: null,
          test: null,
          explanation: null,
        },
      ],
    }
    const peppol = { ...verdict, rules: 'peppol' }

    expect(read({ ...peppol, nextRelease })?.nextRelease).toEqual(nextRelease)
    const odd = read({ ...peppol, nextRelease: 'soon' })
    expect(odd).toMatchObject(peppol)
    expect(odd?.nextRelease ?? null).toBeNull()
  })
})
