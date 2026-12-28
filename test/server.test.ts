import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import {
  RESOURCE_MIME_TYPE,
  RESOURCE_URI_META_KEY,
} from '@modelcontextprotocol/ext-apps/server'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { INVOICE_CARD_HTML } from '../src/card/invoice-card.generated'
import { cardFile } from '../src/card/model'
import {
  callLanguage,
  createNormapiServer,
  documentFrom,
  INVOICE_CARD_URI,
  LETTERHEAD_PAGE,
  MCP_APP_MIME_TYPE,
  notCheckedText,
  type Language,
} from '../src/server'

/**
 * The tools as an agent meets them: a real MCP client over an in-memory
 * transport, the real @normapi/client, and only the network replaced. What
 * the fake fetch records is exactly what would have gone to api.normapi.de.
 */

const explanation = {
  meaning: 'Every XRechnung needs a buyer reference in BT-10.',
  cause: 'It is usually missing because the buyer never sent one.',
  fix: 'Enter the Leitweg-ID or the reference the buyer gave you.',
  url: 'https://normapi.com/en/errors#BR-DE-15',
}

const finding = {
  code: 'BR-DE-15',
  severity: 'ERROR',
  text: '[BR-DE-15] Das Element "Buyer reference" (BT-10) muss übermittelt werden.',
  origin: 'SCHEMATRON',
  location: '/Q{urn:oasis:names:specification:ubl:schema:xsd:Invoice-2}Invoice[1]',
  line: null,
  column: null,
  test: 'cbc:BuyerReference',
  explanation,
}

const rejected = {
  acceptable: false,
  wellFormed: true,
  schemaValid: true,
  schematronValid: false,
  businessRulesEvaluated: true,
  rulesetVersion: 'v2026-01-31',
  scenario: 'EN16931 XRechnung (UBL Invoice)',
  findings: [finding],
}

/** A check that stopped part-way: NormAPI's own note, which no rule explains. */
const incomplete = {
  ...rejected,
  scenario: 'EN16931 XRechnung (CII)',
  findings: [
    {
      code: 'NORMAPI-INCOMPLETE',
      severity: 'ERROR',
      text: 'The rules could not be applied in full: a stylesheet of the official rule set stopped with an error on this invoice, so some rules never ran.',
      origin: 'NORMAPI',
      location: null,
      line: null,
      column: null,
      test: null,
      explanation: null,
    },
  ],
}

interface Call {
  readonly url: string
  readonly init: RequestInit | undefined
}

type Answer = (url: string, init: RequestInit | undefined) => Response

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

async function connect(
  answer: Answer,
  options: { canGenerate?: boolean; missingKeyChallenge?: string } = {},
) {
  const calls: Call[] = []
  const fetchImpl = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString()
    calls.push({ url, init })
    return Promise.resolve(answer(url, init))
  }
  const server = createNormapiServer({
    version: '0.0.0-test',
    connection: (language: Language) => ({
      baseUrl: 'https://api.normapi.de',
      apiKey: 'nk_live_test',
      language,
      fetch: fetchImpl,
    }),
    canGenerate: options.canGenerate ?? true,
    missingKeyAdvice: 'Set NORMAPI_API_KEY.',
    ...(options.missingKeyChallenge === undefined
      ? {}
      : { missingKeyChallenge: options.missingKeyChallenge }),
    // Downloads of uploaded files go through the same recorder as the API.
    fetchFile: fetchImpl,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(clientTransport)
  return { client, calls }
}

function textOf(result: unknown): string {
  const parsed = toolResult(result)
  return parsed.content
    .flatMap((block) =>
      block.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
    )
    .join('\n')
}

interface ToolResultView {
  readonly isError: boolean
  readonly content: readonly {
    readonly type: string
    readonly text?: unknown
    readonly resource?: unknown
  }[]
  readonly structuredContent: unknown
}

function toolResult(result: unknown): ToolResultView {
  if (
    typeof result !== 'object' ||
    result === null ||
    !('content' in result) ||
    !Array.isArray(result.content)
  ) {
    throw new Error('not a tool result')
  }
  const content: ToolResultView['content'] = result.content.map((block: unknown) => {
    if (
      typeof block !== 'object' ||
      block === null ||
      !('type' in block) ||
      typeof block.type !== 'string'
    ) {
      throw new Error('not a content block')
    }
    return {
      type: block.type,
      ...('text' in block ? { text: block.text } : {}),
      ...('resource' in block ? { resource: block.resource } : {}),
    }
  })
  return {
    isError: 'isError' in result && result.isError === true,
    content,
    structuredContent:
      'structuredContent' in result ? result.structuredContent : undefined,
  }
}

/**
 * The result as claude.ai hands it to the card: every resource in `content`
 * replaced by a sentence saying its type is not supported, the rest as it came.
 */
function asClaudeShowsIt(result: unknown): unknown {
  if (
    typeof result !== 'object' ||
    result === null ||
    !('content' in result) ||
    !Array.isArray(result.content)
  ) {
    throw new Error('not a tool result')
  }
  return {
    ...result,
    content: result.content.map((block: unknown) =>
      typeof block === 'object' && block !== null && 'resource' in block
        ? { type: 'text', text: 'Resources of type this are not currently supported.' }
        : block,
    ),
  }
}

const invoice = {
  invoiceNumber: 'RE 2026/0815',
  issueDate: '2026-08-13',
  currency: 'EUR',
  buyerReference: '04011000-12345-03',
  seller: {
    name: 'Muster Software GmbH',
    vatId: 'DE123456789',
    address: { city: 'Berlin', postcode: '10115', country: 'DE' },
    contact: { name: 'Maria Muster', phone: '+49 30 1234567', email: 'maria@muster.de' },
  },
  buyer: {
    name: 'Beispiel Handel AG',
    address: { city: 'Hamburg', postcode: '20095', country: 'DE' },
  },
  payment: { meansCode: '58', iban: 'DE02120300000000202051' },
  lines: [
    {
      name: 'Lizenz',
      quantity: '3',
      unit: 'C62',
      unitPrice: '199.00',
      vatCategory: 'S',
      vatRate: 19,
    },
  ],
}

describe('tool list', () => {
  it('offers the four tools, read-only where they are', async () => {
    const { client } = await connect(() => json(500, {}))
    const { tools } = await client.listTools()

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'explain_rule',
      'generate_invoice',
      'parse_invoice',
      'validate_invoice',
    ])
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    expect(byName.get('validate_invoice')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('explain_rule')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('parse_invoice')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('parse_invoice')?.outputSchema).toBeDefined()
    expect(byName.get('generate_invoice')?.annotations?.readOnlyHint).toBe(false)
    expect(byName.get('generate_invoice')?.outputSchema).toBeDefined()
  })

  /** Anthropic's directory reads the title from the annotations, not the tool. */
  it('repeats each title in the annotations', async () => {
    const { client } = await connect(() => json(500, {}))
    const { tools } = await client.listTools()

    for (const tool of tools) {
      expect(tool.title).toBeDefined()
      expect(tool.annotations?.title).toBe(tool.title)
    }
  })

  /** ChatGPT's review reads who may call each tool, and which inputs are files, from `_meta`. */
  it('declares the sign-in each tool needs and the inputs that take files', async () => {
    const { client } = await connect(() => json(500, {}))
    const { tools } = await client.listTools()
    const byName = new Map(tools.map((tool) => [tool.name, tool]))

    for (const name of ['validate_invoice', 'parse_invoice', 'explain_rule']) {
      expect(byName.get(name)?._meta?.['securitySchemes']).toEqual([{ type: 'noauth' }])
    }
    expect(byName.get('generate_invoice')?._meta?.['securitySchemes']).toEqual([
      { type: 'oauth2', scopes: ['invoices:write'] },
    ])
    for (const name of ['validate_invoice', 'parse_invoice']) {
      const tool = byName.get(name)
      expect(tool?._meta?.['openai/fileParams']).toEqual(['file'])
      // The review rejects a file schema that does not declare all four.
      expect(Object.keys(tool?.inputSchema.properties?.['file'] ?? {})).toContain(
        'properties',
      )
      expect(JSON.stringify(tool?.inputSchema.properties?.['file'])).toMatch(
        /download_url.*file_id.*mime_type.*file_name/,
      )
    }
  })

  /** Claude and ChatGPT show the card from this key; without it the PDF never leaves the chat. */
  it('shows generated invoices in the download card, and nothing else', async () => {
    const { client } = await connect(() => json(500, {}))
    const { tools } = await client.listTools()

    for (const tool of tools) {
      const card = tool.name === 'generate_invoice' ? INVOICE_CARD_URI : undefined
      expect(tool._meta?.['ui']).toEqual(
        card === undefined ? undefined : { resourceUri: card },
      )
      expect(tool._meta?.[RESOURCE_URI_META_KEY]).toBe(card)
    }
    expect(MCP_APP_MIME_TYPE).toBe(RESOURCE_MIME_TYPE)
  })

  /** A host that keeps a card by its URI fetches each new card, since the URI changes with it. */
  it('namesTheCardByItsContent', () => {
    const hash = createHash('sha256').update(INVOICE_CARD_HTML).digest('hex').slice(0, 12)
    expect(INVOICE_CARD_URI).toBe(`ui://normapi/invoice-card-${hash}.html`)
  })

  /** Chats from before a change, and a host still holding an earlier tool list, ask by the old name. */
  it.each([
    'ui://normapi/invoice-card.html',
    'ui://normapi/invoice-card-0123456789ab.html',
  ])('servesTheCardUnderEveryEarlierName: %s', async (uri) => {
    const { client } = await connect(() => json(500, {}))
    const { contents } = await client.readResource({ uri })
    expect(contents).toEqual([
      expect.objectContaining({
        uri,
        mimeType: RESOURCE_MIME_TYPE,
        text: INVOICE_CARD_HTML,
      }),
    ])
    const { resources } = await client.listResources()
    expect(resources.map((resource) => resource.uri)).toEqual([INVOICE_CARD_URI])
  })

  it('serves the card as an MCP App that loads nothing from outside', async () => {
    const { client } = await connect(() => json(500, {}))

    const { resources } = await client.listResources()
    expect(resources).toEqual([
      expect.objectContaining({ uri: INVOICE_CARD_URI, mimeType: RESOURCE_MIME_TYPE }),
    ])
    const { contents } = await client.readResource({ uri: INVOICE_CARD_URI })
    expect(contents).toHaveLength(1)
    const [card] = contents
    expect(card).toMatchObject({
      uri: INVOICE_CARD_URI,
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
          csp: { connectDomains: [], resourceDomains: [] },
        },
        'openai/widgetCSP': { connect_domains: [], resource_domains: [] },
      },
    })
    const html = card !== undefined && 'text' in card ? card.text : ''
    expect(html).toMatch(/^<!doctype html>/)
    expect(html).not.toContain('__CARD_SCRIPT__')
    expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=/)
    // One inline script: anything ending it early would break the card.
    expect(html.match(/<\/script/g)).toHaveLength(1)
  })

  /** The description is all an agent reads; fields missing there are never sent. */
  it('describes the invoice down to the BT numbers', async () => {
    const { client } = await connect(() => json(500, {}))
    const { tools } = await client.listTools()
    const schema = JSON.stringify(
      tools.find((tool) => tool.name === 'generate_invoice')?.inputSchema,
    )

    expect(schema).toContain('buyerReference')
    expect(schema).toContain('BR-DE-15')
    expect(schema).toContain('taxNumber')
    expect(schema).toContain('directDebit')
  })
})

describe('validate_invoice', () => {
  it('sends the XML and returns verdict, rule set and explained findings', async () => {
    const { client, calls } = await connect(() =>
      json(200, rejected, { 'X-Normapi-Ruleset': 'v2026-01-31' }),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', language: 'de', fileName: 'r.xml' },
    })

    expect(calls[0]?.url).toBe('https://api.normapi.de/v1/validate')
    const headers = new Headers(calls[0]?.init?.headers)
    expect(headers.get('Accept-Language')).toBe('de')
    expect(headers.get('X-Document-Name')).toBe('r.xml')
    expect(calls[0]?.init?.body).toBe('<Invoice/>')

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({
      acceptable: false,
      rulesetVersion: 'v2026-01-31',
      errors: 1,
      findings: [{ code: 'BR-DE-15', explanation }],
    })
    const text = textOf(result)
    expect(text).toContain('NOT ACCEPTABLE')
    expect(text).toContain(`Fix: ${explanation.fix}`)
    expect(text).toContain('v2026-01-31')
  })

  it('passes on a NormAPI note that no rule explains', async () => {
    const { client } = await connect(() => json(200, incomplete))

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({
      acceptable: false,
      errors: 1,
      findings: [{ code: 'NORMAPI-INCOMPLETE', origin: 'NORMAPI', explanation: null }],
    })
    expect(textOf(result)).toContain('some rules never ran')
  })

  it('decodes a base64 PDF and sends the bytes', async () => {
    const { client, calls } = await connect(() =>
      json(200, { ...rejected, acceptable: true, findings: [] }),
    )
    const pdf = btoa('%PDF-1.7 fake')

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { pdfBase64: pdf },
    })

    expect(toolResult(result).isError).toBe(false)
    const body = calls[0]?.init?.body
    expect(body).toBeInstanceOf(Uint8Array)
    expect(textOf(result)).toContain('ACCEPTABLE')
  })

  it('refuses both inputs at once without calling the API', async () => {
    const { client, calls } = await connect(() => json(200, rejected))

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', pdfBase64: btoa('%PDF') },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(textOf(result)).toContain('exactly one')
    expect(calls).toHaveLength(0)
  })

  it('passes the rate limit on as a wait the agent can respect', async () => {
    const { client } = await connect(() =>
      json(429, { detail: 'slow down' }, { 'Retry-After': '17' }),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(textOf(result)).toContain('17 seconds')
  })
})

/**
 * A file handed over by link, the way ChatGPT sends an upload. The download is
 * a request made on a stranger's behalf, so most of these are refusals.
 */
describe('uploaded files', () => {
  const FILE_HOST = 'https://files.oaiusercontent.com'
  const accepted = { ...rejected, acceptable: true, findings: [] }

  function linked(url: string) {
    return { download_url: url, file_id: 'file-123', file_name: 'rechnung.xml' }
  }

  it('downloads an XML upload and validates it as text', async () => {
    const { client, calls } = await connect((url) =>
      url.startsWith(FILE_HOST)
        ? new Response('﻿<?xml version="1.0"?><Invoice/>', {
            headers: { 'Content-Type': 'application/octet-stream' },
          })
        : json(200, accepted),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { file: linked(`${FILE_HOST}/file-123?sig=abc`) },
    })

    expect(toolResult(result).isError).toBe(false)
    expect(calls[0]?.url).toBe(`${FILE_HOST}/file-123?sig=abc`)
    expect(calls[0]?.init?.redirect).toBe('manual')
    expect(calls[1]?.url).toBe('https://api.normapi.de/v1/validate')
    // The decoder drops the byte-order mark; the XML is otherwise as uploaded.
    expect(calls[1]?.init?.body).toBe('<?xml version="1.0"?><Invoice/>')
    expect(new Headers(calls[1]?.init?.headers).get('X-Document-Name')).toBe(
      'rechnung.xml',
    )
  })

  it('sends a PDF upload to the parser as bytes', async () => {
    const { client, calls } = await connect((url) =>
      url.startsWith('https://sdmntprwestus.oaiusercontent.com')
        ? new Response(new TextEncoder().encode('%PDF-1.7 fake'))
        : json(200, parsedSample()),
    )

    await client.callTool({
      name: 'parse_invoice',
      arguments: { file: linked('https://sdmntprwestus.oaiusercontent.com/files/f') },
    })

    expect(calls[1]?.url).toBe('https://api.normapi.de/v1/parse')
    expect(calls[1]?.init?.body).toBeInstanceOf(Uint8Array)
  })

  // The link ChatGPT sent on 27 October.
  it("downloads from OpenAI's Azure storage account", async () => {
    const storage = 'https://oaisdmntprnortheu.blob.core.windows.net'
    const { client, calls } = await connect((url) =>
      url.startsWith(storage)
        ? new Response('<?xml version="1.0"?><Invoice/>')
        : json(200, accepted),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { file: linked(`${storage}/files/file-123/raw?se=2026&sig=abc`) },
    })

    expect(toolResult(result).isError).toBe(false)
    expect(calls[0]?.url).toBe(`${storage}/files/file-123/raw?se=2026&sig=abc`)
    expect(calls[1]?.url).toBe('https://api.normapi.de/v1/validate')
  })

  it.each([
    ['another host', 'https://example.com/invoice.xml'],
    ['an address inside the network', 'https://169.254.169.254/latest/meta-data'],
    ['plain HTTP', 'http://files.oaiusercontent.com/file-123'],
    ['another port', 'https://files.oaiusercontent.com:8443/file-123'],
    ['a look-alike host', 'https://files.oaiusercontent.com.evil.test/file-123'],
    ['another Azure storage account', 'https://evil.blob.core.windows.net/f'],
    [
      'a look-alike storage host',
      'https://oaisdmntprx.blob.core.windows.net.evil.test/f',
    ],
    [
      'an Azure name over 24 characters',
      'https://oaisdmntprabcdefghijklmno.blob.core.windows.net/f',
    ],
  ])('refuses %s without fetching anything', async (_, url) => {
    const { client, calls } = await connect(() => json(200, accepted))

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { file: linked(url) },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(textOf(result)).toContain('files.oaiusercontent.com')
    expect(calls).toHaveLength(0)
  })

  it('follows a redirect between file hosts but not out of them', async () => {
    const { client, calls } = await connect((url) => {
      if (url === `${FILE_HOST}/a`) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://sdmntpreastus.oaiusercontent.com/b' },
        })
      }
      if (url === 'https://sdmntpreastus.oaiusercontent.com/b') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://10.0.0.5/internal' },
        })
      }
      return json(200, accepted)
    })

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { file: linked(`${FILE_HOST}/a`) },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(calls.map((call) => call.url)).toEqual([
      `${FILE_HOST}/a`,
      'https://sdmntpreastus.oaiusercontent.com/b',
    ])
  })

  it('stops reading at the size limit', async () => {
    const { client, calls } = await connect((url) =>
      url.startsWith(FILE_HOST)
        ? new Response(new Uint8Array(5 * 1024 * 1024 + 1).fill(0x3c))
        : json(200, accepted),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { file: linked(`${FILE_HOST}/big`) },
    })

    expect(textOf(result)).toContain('5 MB limit')
    expect(calls).toHaveLength(1)
  })

  it('refuses a file that is neither XML nor a PDF', async () => {
    const { client, calls } = await connect((url) =>
      url.startsWith(FILE_HOST) ? new Response('Rechnung Nr. 1') : json(200, accepted),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { file: linked(`${FILE_HOST}/text`) },
    })

    expect(textOf(result)).toContain('neither XML nor a PDF')
    expect(calls).toHaveLength(1)
  })

  it('says when the link has expired', async () => {
    const { client } = await connect(() => new Response('gone', { status: 403 }))

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { file: linked(`${FILE_HOST}/old`) },
    })

    expect(textOf(result)).toContain('HTTP 403')
    expect(textOf(result)).toContain('Upload it again')
  })

  it('refuses a file together with inline XML', async () => {
    const { client, calls } = await connect(() => json(200, accepted))

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', file: linked(`${FILE_HOST}/a`) },
    })

    expect(textOf(result)).toContain('exactly one')
    expect(calls).toHaveLength(0)
  })
})

/** A real answer of POST /v1/parse: sample 01 of the library, its second line left out. */
function parsedSample() {
  return {
    syntax: 'ubl',
    documentKind: 'invoice',
    source: {
      kind: 'xml',
      attachment: null,
    },
    specificationId:
      'urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0',
    businessProcess: 'urn:fdc:peppol.eu:2017:poacc:billing:01:1.0',
    profile: 'xrechnung',
    invoice: {
      invoiceNumber: 'RE-2026-1001',
      issueDate: '2026-10-01',
      typeCode: '380',
      precedingInvoices: [],
      dueDate: '2026-10-31',
      deliveryDate: '2026-09-28',
      deliverTo: null,
      invoicePeriod: null,
      currency: 'EUR',
      buyerReference: '4500012345',
      orderReference: null,
      contractReference: null,
      projectReference: null,
      despatchAdviceReference: null,
      attachments: [],
      note: 'Fiktive Beispielrechnung von NormAPI, frei nutzbar (CC0). Namen, Nummern und Konten sind erfunden.',
      seller: {
        name: 'Muster Software GmbH',
        identifier: null,
        vatId: 'DE123456789',
        taxNumber: null,
        electronicAddress: 'rechnung@muster-software.example',
        electronicAddressScheme: 'EM',
        address: {
          street: 'Beispielstraße 12',
          city: 'Berlin',
          postcode: '10115',
          country: 'DE',
        },
        contact: {
          name: 'Maria Muster',
          phone: '+49 30 1234567',
          email: 'maria.muster@muster-software.example',
        },
        tradingName: null,
        registrationId: null,
        registrationIdScheme: null,
        legalInformation: null,
      },
      buyer: {
        name: 'Beispiel Handel AG',
        identifier: null,
        vatId: null,
        taxNumber: null,
        electronicAddress: 'einkauf@beispiel-handel.example',
        electronicAddressScheme: 'EM',
        address: {
          street: 'Handelsweg 3',
          city: 'Hamburg',
          postcode: '20095',
          country: 'DE',
        },
        contact: null,
        tradingName: null,
        registrationId: null,
        registrationIdScheme: null,
        legalInformation: null,
      },
      payment: {
        meansCode: '58',
        iban: 'DE17100500000123456789',
        reference: 'RE-2026-1001',
        meansText: null,
        accountName: 'Muster Software GmbH',
        bic: 'BELADEBEXXX',
        card: null,
        directDebit: null,
      },
      paymentTerms: 'Zahlbar innerhalb von 30 Tagen ohne Abzug.',
      allowances: [],
      charges: [],
      prepaidAmount: null,
      lines: [
        {
          id: '1',
          name: 'Softwareentwicklung ERP-Schnittstelle',
          description: 'Anbindung des Warenwirtschaftssystems, September 2026',
          quantity: 24,
          unit: 'HUR',
          unitPrice: 95.0,
          vatCategory: 'S',
          vatRate: 19,
          vatExemptionReason: null,
          allowances: [],
          charges: [],
          period: null,
          orderLineReference: null,
          note: null,
          sellerItemId: null,
          buyerItemId: null,
          standardItemId: null,
          standardItemIdScheme: null,
          listPrice: null,
          baseQuantity: null,
        },
      ],
    },
    stated: {
      lineTotal: '2940.00',
      allowanceTotal: null,
      chargeTotal: null,
      netTotal: '2940.00',
      vatTotal: '558.60',
      vatAccountingCurrency: null,
      vatTotalInAccountingCurrency: null,
      grossTotal: '3498.60',
      prepaidAmount: null,
      roundingAmount: null,
      amountDue: '3498.60',
      vatBreakdown: [
        {
          category: 'S',
          rate: '19.00',
          taxableAmount: '2940.00',
          vatAmount: '558.60',
          exemptionReason: null,
          exemptionReasonCode: null,
        },
      ],
      lines: [
        {
          netAmount: '2280.00',
          priceDiscount: null,
          allowances: [],
          charges: [],
        },
      ],
      allowances: [],
      charges: [],
    },
    notMapped: [],
    validation: null,
  }
}

/**
 * What POST /v1/parse will answer for a French invoice once it reads them,
 * with every French part given: profile france, the `france` object and the
 * general terms that came with it. A fixture, as the API does not answer it
 * yet; the parse schema must not depend on the day it does.
 */
function parsedFrench() {
  const sample = parsedSample()
  const address = {
    street: '55 avenue de la République',
    city: 'Nantes',
    postcode: '44000',
    country: 'FR',
  }
  return {
    ...sample,
    businessProcess: 'S1',
    profile: 'france',
    invoice: {
      ...sample.invoice,
      invoiceNumber: 'F2026-0002',
      buyerReference: null,
      note: null,
      currency: 'USD',
      taxCurrency: 'EUR',
      vatTotalInTaxCurrency: 70.4,
      seller: {
        ...sample.invoice.seller,
        name: 'Atelier Exemple SAS',
        vatId: 'FR88100000009',
        identifierScheme: '0002',
        identifier: '10000000900015',
        address: {
          ...address,
          street: '12 rue des Tanneurs',
          city: 'Lyon',
          postcode: '69002',
        },
        contact: null,
      },
      buyer: {
        ...sample.invoice.buyer,
        name: 'Maison Exemple SARL',
        vatId: 'FR37200000008',
        identifierScheme: '0009',
        identifier: '20000000800015',
        address,
      },
      france: {
        recipient: 'public',
        operation: 'services',
        stage: 'final',
        vatOnDebits: true,
        vatFranchise: false,
        discountTerms: 'Escompte de 2 % pour tout paiement sous 8 jours.',
        latePenalty: 'Exemple',
        recoveryFee: 'Exemple',
        serviceCode: 'SERVICE-FIN',
        singleTaxablePerson: {
          memberId: '123456782',
          name: 'Groupe Exemple',
          vatId: 'FR12345678901',
          address: {
            ...address,
            street: '1 place du Marché',
            city: 'Paris',
            postcode: '75001',
          },
        },
        billingAddress: address,
      },
    },
    stated: {
      ...sample.stated,
      vatAccountingCurrency: 'EUR',
      vatTotalInAccountingCurrency: '70.40',
    },
  }
}

/** The `missingForGeneration` of a parse result's structured content. */
function gapsOf(result: unknown): unknown {
  const structured = toolResult(result).structuredContent
  return typeof structured === 'object' &&
    structured !== null &&
    'missingForGeneration' in structured
    ? structured.missingForGeneration
    : undefined
}

/** The `invoice.france` of a parse result's structured content; undefined when it has none. */
function frenchPartOf(result: unknown): unknown {
  const structured = toolResult(result).structuredContent
  const invoice =
    typeof structured === 'object' && structured !== null && 'invoice' in structured
      ? structured.invoice
      : null
  return typeof invoice === 'object' && invoice !== null && 'france' in invoice
    ? invoice.france
    : undefined
}

describe('parse_invoice', () => {
  it('reads the invoice into the shape generate_invoice takes', async () => {
    const { client, calls } = await connect(() => json(200, parsedSample()))

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(calls[0]?.url).toBe('https://api.normapi.de/v1/parse')
    expect(calls[0]?.init?.body).toBe('<Invoice/>')
    expect(new Headers(calls[0]?.init?.headers).get('Authorization')).toBe(
      'Bearer nk_live_test',
    )
    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({
      syntax: 'ubl',
      profile: 'xrechnung',
      readyToGenerate: true,
      missingForGeneration: [],
      validation: null,
      stated: { grossTotal: '3498.60', amountDue: '3498.60' },
    })
    // Nulls and empty lists are gone: generate_invoice takes a field or its absence.
    const structured = view.structuredContent
    const invoice = JSON.stringify(
      typeof structured === 'object' && structured !== null && 'invoice' in structured
        ? structured.invoice
        : null,
    )
    expect(invoice).toContain('"invoiceNumber":"RE-2026-1001"')
    expect(invoice).not.toContain('"deliverTo"')
    expect(invoice).not.toContain('"allowances"')
    expect(invoice).not.toContain('null')
    const text = textOf(result)
    expect(text).toContain('Invoice RE-2026-1001 of 2026-10-01')
    expect(text).toContain(
      'Seller: Muster Software GmbH, VAT ID DE123456789, 10115 Berlin, DE',
    )
    expect(text).toContain('24 HUR × 95 = 2280.00, VAT S 19%')
    expect(text).toContain('gross 3498.60')
    expect(text).toContain('Not mapped: nothing')
    expect(text).toContain(
      'can be passed to generate_invoice as it is, with profile xrechnung',
    )
  })

  it('hands what it read to generate_invoice, which takes it as it is', async () => {
    const { client } = await connect(() => json(200, parsedSample()))
    const parsed = toolResult(
      await client.callTool({ name: 'parse_invoice', arguments: { xml: '<Invoice/>' } }),
    ).structuredContent
    const invoice =
      typeof parsed === 'object' && parsed !== null && 'invoice' in parsed
        ? parsed.invoice
        : null
    const generating = await connect(() => new Response('<Invoice/>', { status: 200 }))

    const result = await generating.client.callTool({
      name: 'generate_invoice',
      arguments: { invoice },
    })

    expect(toolResult(result).isError).toBe(false)
    const sent = generating.calls[0]?.init?.body
    expect(typeof sent === 'string' ? JSON.parse(sent) : null).toMatchObject({
      invoiceNumber: 'RE-2026-1001',
      lines: [{ name: 'Softwareentwicklung ERP-Schnittstelle', unitPrice: 95 }],
    })
  })

  it('names what is missing and what was not read', async () => {
    const sample = parsedSample()
    const { client } = await connect(() =>
      json(200, {
        ...sample,
        invoice: {
          ...sample.invoice,
          invoiceNumber: null,
          seller: { ...sample.invoice.seller, address: null },
        },
        notMapped: [
          {
            path: '/Invoice/cac:InvoiceLine/cac:Item/cac:CommodityClassification/cbc:ItemClassificationCode',
            count: 3,
          },
        ],
      }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({ readyToGenerate: false })
    const text = textOf(result)
    expect(text).toContain('(no number)')
    expect(text).toContain('Before generate_invoice could take it: invoiceNumber')
    expect(text).toContain('seller.address')
    expect(text).toContain('cbc:ItemClassificationCode (3×)')
  })

  it('asks for the verdict on request and reports it', async () => {
    const { client, calls } = await connect(() =>
      json(200, { ...parsedSample(), validation: rejected }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>', validate: true, language: 'de' },
    })

    expect(calls[0]?.url).toBe('https://api.normapi.de/v1/parse?validate=true')
    expect(new Headers(calls[0]?.init?.headers).get('Accept-Language')).toBe('de')
    expect(toolResult(result).structuredContent).toMatchObject({
      validation: { acceptable: false, errors: 1 },
    })
    expect(textOf(result)).toContain(`Fix: ${explanation.fix}`)
  })

  it('reports a verdict that carries a NormAPI note', async () => {
    const { client } = await connect(() =>
      json(200, { ...parsedSample(), validation: incomplete }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>', validate: true },
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({
      validation: { acceptable: false, errors: 1 },
    })
    expect(textOf(result)).toContain('some rules never ran')
  })

  it('passes on why a document is no invoice', async () => {
    const { client } = await connect(() =>
      json(422, {
        detail:
          'The root element is project (no namespace). An e-invoice is a UBL Invoice, a UBL CreditNote or a CII CrossIndustryInvoice.',
      }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<project/>' },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(textOf(result)).toContain(
      'NormAPI could not read this invoice: The root element is project',
    )
  })

  it('refuses an answer of another shape rather than guess', async () => {
    const { client } = await connect(() => json(200, { ...parsedSample(), stated: null }))

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(textOf(result)).toContain('did not have the shape')
  })

  it('keeps the French fields', async () => {
    const answer = parsedFrench()
    const { client } = await connect(() => json(200, answer))

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({
      profile: 'france',
      businessProcess: 'S1',
      invoice: {
        taxCurrency: 'EUR',
        vatTotalInTaxCurrency: 70.4,
        seller: { identifierScheme: '0002', identifier: '10000000900015' },
        buyer: { identifierScheme: '0009' },
      },
      stated: { vatAccountingCurrency: 'EUR', vatTotalInAccountingCurrency: '70.40' },
    })
    // Every French part, as it came: none stripped, none changed.
    expect(frenchPartOf(result)).toEqual(answer.invoice.france)
  })

  it('callsAFrenchInvoiceReadyToGenerate', async () => {
    const { client } = await connect(() => json(200, parsedFrench()))

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({
      profile: 'france',
      readyToGenerate: true,
      missingForGeneration: [],
    })
    const text = textOf(result)
    expect(text).toContain('generate_invoice profile france')
    expect(text).toContain(
      'The invoice can be passed to generate_invoice as it is, with profile france.',
    )
    expect(text).not.toMatch(/certified|approved|agréé|\bPA\b|transmission/i)
  })

  it('keeps an unexpected French shape', async () => {
    const answer = parsedFrench()
    const { client } = await connect(() =>
      json(200, {
        ...answer,
        invoice: {
          ...answer.invoice,
          france: {
            recipient: 'private-individual',
            operation: null,
            stage: 'prepaid-in-part',
            discountTerms: null,
            serviceCode: 'SERVICE-FIN',
            nextTerm: { code: 'X1', amounts: [1, 2] },
            singleTaxablePerson: {
              memberId: '123456782',
              name: null,
              extra: true,
              address: { city: 'Paris', region: 'IDF' },
            },
            billingAddress: { postcode: '75001' },
          },
        },
      }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({ profile: 'france' })
    // Nulls go like any null of the invoice; an unknown value, an unknown key
    // and a missing boolean (no vatOnDebits, no vatFranchise) come through.
    expect(frenchPartOf(result)).toEqual({
      recipient: 'private-individual',
      stage: 'prepaid-in-part',
      serviceCode: 'SERVICE-FIN',
      nextTerm: { code: 'X1', amounts: [1, 2] },
      singleTaxablePerson: {
        memberId: '123456782',
        extra: true,
        address: { city: 'Paris', region: 'IDF' },
      },
      billingAddress: { postcode: '75001' },
    })
  })

  it('reads a French part of the wrong type as absent, as the client does', async () => {
    const answer = parsedFrench()
    const { client } = await connect(() =>
      json(200, {
        ...answer,
        invoice: {
          ...answer.invoice,
          taxCurrency: { code: 'EUR' },
          vatTotalInTaxCurrency: 'seventy',
          seller: { ...answer.invoice.seller, identifierScheme: 2 },
          france: {
            ...answer.invoice.france,
            vatOnDebits: 'yes',
            serviceCode: 7,
            singleTaxablePerson: 'Groupe Exemple',
            billingAddress: ['rue'],
          },
        },
      }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    const { france } = answer.invoice
    expect(frenchPartOf(result)).toEqual({
      recipient: france.recipient,
      operation: france.operation,
      stage: france.stage,
      vatFranchise: false,
      discountTerms: france.discountTerms,
      latePenalty: france.latePenalty,
      recoveryFee: france.recoveryFee,
    })
    const text = JSON.stringify(view.structuredContent)
    expect(text).not.toContain('seventy')
    expect(text).toContain('"identifier":"10000000900015"')
  })

  it('reads a French part that is no object as absent, and asks for it under profile france', async () => {
    const answer = parsedFrench()
    const { client } = await connect(() =>
      json(200, { ...answer, invoice: { ...answer.invoice, france: 'oui' } }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(frenchPartOf(result)).toBeUndefined()
    expect(view.structuredContent).toMatchObject({
      profile: 'france',
      readyToGenerate: false,
    })
    expect(gapsOf(result)).toEqual([
      'france: required under profile france, with recipient and operation at least',
    ])
  })

  it('reads a profile it does not know as none, as the client does', async () => {
    const { client } = await connect(() =>
      json(200, { ...parsedSample(), profile: 'peppol-bis-4' }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({ profile: null, readyToGenerate: true })
    expect(textOf(result)).toContain('can be passed to generate_invoice as it is.')
  })

  it('still refuses a profile that is no text', async () => {
    const { client } = await connect(() => json(200, { ...parsedSample(), profile: 7 }))

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(textOf(result)).toContain('did not have the shape')
  })

  it('generates an invoice with a French part under profile france, whatever its profile says', async () => {
    const answer = parsedFrench()
    const { client } = await connect(() =>
      json(200, { ...answer, profile: 'a-profile-of-a-later-version' }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(toolResult(result).structuredContent).toMatchObject({
      profile: null,
      readyToGenerate: true,
    })
    expect(frenchPartOf(result)).toEqual(answer.invoice.france)
    expect(textOf(result)).toContain(
      'The invoice can be passed to generate_invoice as it is, with profile france.',
    )
  })

  it('leaves a German parse as it was: ready, with no French part', async () => {
    const { client } = await connect(() => json(200, parsedSample()))

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(toolResult(result).structuredContent).toMatchObject({
      readyToGenerate: true,
      missingForGeneration: [],
    })
    expect(frenchPartOf(result)).toBeUndefined()
  })

  // What the API reads under every profile, and generate_invoice takes back:
  // a parse that carries one is ready, with the field in the invoice.
  type ParsedInvoiceFixture = ReturnType<typeof parsedSample>['invoice']
  const heldBack: readonly (readonly [
    string,
    (invoice: ParsedInvoiceFixture) => object,
  ])[] = [
    ['taxCurrency', (invoice) => ({ ...invoice, taxCurrency: 'EUR' })],
    ['vatTotalInTaxCurrency', (invoice) => ({ ...invoice, vatTotalInTaxCurrency: 70.4 })],
    [
      'seller.identifierScheme',
      (invoice) => ({
        ...invoice,
        seller: { ...invoice.seller, identifierScheme: '0088' },
      }),
    ],
    [
      'buyer.identifierScheme',
      (invoice) => ({
        ...invoice,
        buyer: { ...invoice.buyer, identifierScheme: '0088' },
      }),
    ],
  ]
  const germanProfiles = ['xrechnung', 'en16931']

  it.each(
    germanProfiles.flatMap((profile) =>
      heldBack.map(([path, patch]) => ({ profile, path, patch })),
    ),
  )(
    'a parse with BT-6, BT-111 or an identifier scheme is ready, and keeps it: $profile, $path',
    async ({ profile, path, patch }) => {
      const sample = parsedSample()
      const { client } = await connect(() =>
        json(200, { ...sample, profile, invoice: patch(sample.invoice) }),
      )

      const result = await client.callTool({
        name: 'parse_invoice',
        arguments: { xml: '<Invoice/>' },
      })

      const view = toolResult(result)
      expect(view.isError).toBe(false)
      expect(view.structuredContent).toMatchObject({ profile, readyToGenerate: true })
      expect(gapsOf(result)).toEqual([])
      expect(textOf(result)).toContain('can be passed to generate_invoice as it is')
      // The field itself stays in the result, for the agent to send back.
      expect(JSON.stringify(view.structuredContent)).toContain(
        path.split('.').at(-1) ?? 'unreachable',
      )
    },
  )

  it('stillNamesAFieldTheSchemaRefuses', async () => {
    const sample = parsedSample()
    const { client } = await connect(() =>
      json(200, {
        ...sample,
        invoice: { ...sample.invoice, invoiceNumber: null, taxCurrency: 'euro' },
      }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(toolResult(result).structuredContent).toMatchObject({ readyToGenerate: false })
    expect(gapsOf(result)).toEqual([
      expect.stringContaining('invoiceNumber'),
      expect.stringMatching(/^taxCurrency: /),
    ])
  })

  it('a German parse without those fields stays ready, whether they are absent or null', async () => {
    const sample = parsedSample()
    const nulls = {
      ...sample,
      invoice: {
        ...sample.invoice,
        taxCurrency: null,
        vatTotalInTaxCurrency: null,
        france: null,
        seller: { ...sample.invoice.seller, identifierScheme: null },
        buyer: { ...sample.invoice.buyer, identifierScheme: null },
      },
    }
    for (const answer of [sample, nulls]) {
      const { client } = await connect(() => json(200, answer))

      const result = await client.callTool({
        name: 'parse_invoice',
        arguments: { xml: '<Invoice/>' },
      })

      expect(toolResult(result).structuredContent).toMatchObject({
        profile: 'xrechnung',
        readyToGenerate: true,
        missingForGeneration: [],
      })
      expect(textOf(result)).toContain(
        'can be passed to generate_invoice as it is, with profile xrechnung',
      )
    }
  })
})

describe('documentFrom', () => {
  it('refuses base64 that is not a PDF', () => {
    expect(documentFrom(undefined, btoa('<Invoice/>'))).toMatch(
      /^refused:.*does not decode to a PDF/,
    )
  })

  it('refuses text that is not base64', () => {
    expect(documentFrom(undefined, 'not base64!')).toMatch(/^refused:.*not base64/)
  })

  it('accepts a data URL prefix and line breaks', () => {
    const encoded = btoa('%PDF-1.7 fake')
    const document = documentFrom(
      undefined,
      `data:application/pdf;base64,${encoded.slice(0, 4)}\n${encoded.slice(4)}`,
    )
    expect(document).toBeInstanceOf(Uint8Array)
  })
})

describe('generate_invoice', () => {
  it('returns the XML as a resource and in the structured result', async () => {
    const xml = '<Invoice>…</Invoice>'
    const { client, calls } = await connect(
      () =>
        new Response(xml, {
          status: 200,
          headers: {
            'Content-Type': 'application/xml',
            'X-Normapi-Ruleset': 'v2026-01-31',
            'X-Normapi-Scenario': 'EN16931 XRechnung (CII)',
          },
        }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'cii', invoice },
    })

    expect(calls[0]?.url).toBe(
      'https://api.normapi.de/v1/invoices?syntax=cii&profile=xrechnung',
    )
    expect(new Headers(calls[0]?.init?.headers).get('Authorization')).toBe(
      'Bearer nk_live_test',
    )
    const sent = calls[0]?.init?.body
    expect(typeof sent === 'string' ? JSON.parse(sent) : null).toMatchObject({
      invoiceNumber: 'RE 2026/0815',
    })

    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({
      syntax: 'cii',
      profile: 'xrechnung',
      fileName: 'RE-2026-0815.xml',
      rulesetVersion: 'v2026-01-31',
      xml,
    })
    expect(view.content[1]?.resource).toMatchObject({
      mimeType: 'application/xml',
      text: xml,
    })
    expect(cardFile(result)?.resource).toEqual({
      uri: 'normapi://invoices/RE-2026-0815.xml',
      mimeType: 'application/xml',
      text: xml,
    })
    expect(cardFile(asClaudeShowsIt(result))).toEqual(cardFile(result))
  })

  /**
   * ChatGPT asks the user to approve each attached file and drew no such
   * prompt on 27 October, leaving its answer blank; the card still has the file.
   */
  it('attaches no file for ChatGPT, whose card and structured result carry it', async () => {
    const xml = '<Invoice>…</Invoice>'
    const pdf = new TextEncoder().encode('%PDF-1.7 hybrid')
    const { client } = await connect((url) =>
      url.includes('syntax=zugferd')
        ? new Response(pdf, {
            status: 200,
            headers: { 'Content-Type': 'application/pdf' },
          })
        : new Response(xml, { status: 200 }),
    )
    const _meta = { 'openai/locale': 'de-DE', 'openai/subject': 'v1/abc' }

    const asXml = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'ubl', invoice },
      _meta,
    })
    const asPdf = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', invoice },
      _meta,
    })

    expect(toolResult(asXml).content.map((block) => block.type)).toEqual(['text'])
    expect(toolResult(asXml).structuredContent).toMatchObject({ xml })
    expect(textOf(asXml)).toContain('The XML is in the structured result.')
    expect(cardFile(asXml)?.resource).toMatchObject({ text: xml })
    expect(toolResult(asPdf).content.map((block) => block.type)).toEqual(['text'])
    expect(textOf(asPdf)).toContain('The PDF reaches the user only through the card.')
    expect(cardFile(asPdf)?.resource).toMatchObject({ blob: btoa('%PDF-1.7 hybrid') })
  })

  it('leaves the card empty when generation is refused', async () => {
    const { client } = await connect(() => json(500, {}), { canGenerate: false })

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', invoice },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(cardFile(result)).toBeNull()
  })

  /** A business needs none of what XRechnung adds, and the tool says which rules it met. */
  it('makes an EN 16931 invoice for a business without reference or contact', async () => {
    const { seller } = invoice
    const business = {
      ...Object.fromEntries(
        Object.entries(invoice).filter(([key]) => key !== 'buyerReference'),
      ),
      seller: { name: seller.name, vatId: seller.vatId, address: seller.address },
    }
    const { client, calls } = await connect(
      () =>
        new Response('<Invoice/>', {
          status: 200,
          headers: { 'X-Normapi-Scenario': 'EN16931 (UBL Invoice)' },
        }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'ubl', profile: 'en16931', invoice: business },
    })

    expect(calls[0]?.url).toBe(
      'https://api.normapi.de/v1/invoices?syntax=ubl&profile=en16931',
    )
    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.structuredContent).toMatchObject({ profile: 'en16931' })
    expect(textOf(result)).toContain('Generated EN 16931 (UBL)')
  })

  it('returns the ZUGFeRD PDF as a base64 resource', async () => {
    const bytes = new TextEncoder().encode('%PDF-1.7 hybrid')
    const { client, calls } = await connect(
      () =>
        new Response(bytes, {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', invoice },
    })

    expect(calls[0]?.url).toBe(
      'https://api.normapi.de/v1/invoices?syntax=zugferd&profile=xrechnung',
    )
    const view = toolResult(result)
    expect(view.isError).toBe(false)
    expect(view.content[1]?.resource).toMatchObject({
      mimeType: 'application/pdf',
      blob: btoa('%PDF-1.7 hybrid'),
    })
    expect(view.structuredContent).toMatchObject({
      fileName: 'RE-2026-0815.pdf',
      bytes: bytes.byteLength,
    })
    // The card saves exactly these bytes, read from the result as it arrives.
    expect(cardFile(result)).toMatchObject({
      fileName: 'RE-2026-0815.pdf',
      resource: {
        uri: 'normapi://invoices/RE-2026-0815.pdf',
        mimeType: 'application/pdf',
        blob: btoa('%PDF-1.7 hybrid'),
      },
    })
    // claude.ai drops the PDF from content; _meta still brings the card the same bytes.
    expect(cardFile(asClaudeShowsIt(result))).toEqual(cardFile(result))
  })

  it('turns a 422 into the broken rules with their fixes', async () => {
    const { client } = await connect(() =>
      json(422, {
        detail: 'The invoice is not permitted.',
        rulesetVersion: 'v2026-01-31',
        findings: [finding],
      }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { invoice },
    })

    expect(toolResult(result).isError).toBe(true)
    const text = textOf(result)
    expect(text).toContain('NOT GENERATED')
    expect(text).toContain('BR-DE-15')
    expect(text).toContain(`Fix: ${explanation.fix}`)
    expect(text).not.toContain('Fields to correct')
  })

  it('names the invoice fields the errors concern, each with its rules', async () => {
    const { client } = await connect(() =>
      json(422, {
        detail: 'The invoice is not permitted.',
        rulesetVersion: 'v2026-01-31',
        findings: [
          { ...finding, fields: ['buyerReference'] },
          { ...finding, code: 'BR-CO-09', fields: ['buyer.vatId', 'buyerReference'] },
          {
            ...finding,
            code: 'BR-CL-23',
            severity: 'WARNING',
            fields: ['lines[0].unit'],
          },
        ],
      }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { invoice },
    })

    const text = textOf(result)
    expect(text).toContain(
      'Fields to correct in the invoice data: buyerReference (BR-DE-15, BR-CO-09), buyer.vatId (BR-CO-09).',
    )
    expect(text).not.toContain('lines[0].unit (')
  })

  it('says the allowance is used up on a 402, and that validation still works', async () => {
    const { client } = await connect(() => json(402, { detail: 'quota' }))

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { invoice },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(textOf(result)).toContain('allowance is used up')
    expect(textOf(result)).toContain('Validating and reading invoices still work')
    // ChatGPT's directory allows an informational plan page, not the account's
    // plan switch, which upgrades.
    expect(textOf(result)).toContain('https://normapi.com/en/pricing')
    expect(textOf(result)).not.toContain('/account/plan')
  })

  it('names no price in any tool description', async () => {
    const { client } = await connect(() => json(200, {}))

    const { tools } = await client.listTools()

    for (const tool of tools) {
      expect(tool.description ?? '').not.toMatch(/\bfree\b|€|\bplan\b|pric/i)
    }
  })

  it('answers with the remedy and calls nothing when there is no key', async () => {
    const { client, calls } = await connect(() => json(200, {}), { canGenerate: false })

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { invoice },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(textOf(result)).toBe('Set NORMAPI_API_KEY.')
    expect(calls).toHaveLength(0)
  })

  /** ChatGPT offers sign-in only when the challenge comes inside the result. */
  it('carries the sign-in challenge in the result when it has one', async () => {
    const challenge =
      'Bearer resource_metadata="https://normapi.com/m", error="insufficient_scope"'
    const { client } = await connect(() => json(200, {}), {
      canGenerate: false,
      missingKeyChallenge: challenge,
    })

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { invoice },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(result._meta?.['mcp/www_authenticate']).toEqual([challenge])
  })

  it('rejects data that does not fit the schema before it reaches the API', async () => {
    const { client, calls } = await connect(() => json(200, {}))

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { invoice: { ...invoice, currency: 'euro' } },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(calls).toHaveLength(0)
  })

  /**
   * EN 16931 asks for no payment (an invoice already settled) and of an address only
   * its country, and the API (since 14 December 2026) and @normapi/client 0.13 take
   * it so: the connector sends such an invoice as it is. Whether XRechnung refuses it
   * (BR-DE-1, BR-DE-8/9) is the rule set's verdict, not the connector's.
   */
  it('sends an invoice without payment, whose buyer address is only a country', async () => {
    const { client, calls } = await connect(
      () => new Response('<Invoice>…</Invoice>', { status: 200 }),
    )
    const { payment: _payment, ...withoutPayment } = invoice
    const settled = {
      ...withoutPayment,
      buyer: { ...invoice.buyer, address: { country: 'AT' } },
    }

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'ubl', profile: 'en16931', invoice: settled },
    })

    expect(toolResult(result).isError).toBe(false)
    expect(calls[0]?.url).toBe(
      'https://api.normapi.de/v1/invoices?syntax=ubl&profile=en16931',
    )
    const sent = calls[0]?.init?.body
    const body: unknown = typeof sent === 'string' ? JSON.parse(sent) : null
    expect(body).not.toHaveProperty('payment')
    expect(body).toMatchObject({ buyer: { address: { country: 'AT' } } })
    expect(body).not.toHaveProperty('buyer.address.city')
  })
})

/** A ZUGFeRD answer of POST /v1/invoices, with the letterhead headers the API sent. */
function pdfAnswer(headers: Record<string, string> = {}): Response {
  return new Response(new TextEncoder().encode('%PDF-1.7 hybrid'), {
    status: 200,
    headers: { 'Content-Type': 'application/pdf', ...headers },
  })
}

describe('generate_invoice and the account letterhead', () => {
  it('says the PDF is printed on the letterhead and reports its id', async () => {
    const { client, calls } = await connect(() =>
      pdfAnswer({ 'X-Normapi-Letterhead': 'lh_7f3a9c21' }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', invoice },
    })

    // The API's own default is auto, so the call does not repeat it.
    expect(calls[0]?.url).toBe(
      'https://api.normapi.de/v1/invoices?syntax=zugferd&profile=xrechnung',
    )
    expect(toolResult(result).structuredContent).toMatchObject({
      letterhead: 'lh_7f3a9c21',
      letterheadSkipped: null,
    })
    expect(textOf(result)).toContain("Printed on the account's letterhead (lh_7f3a9c21).")
    expect(cardFile(result)?.letterhead).toBe('lh_7f3a9c21')
  })

  it('tells ChatGPT the same, which gets no attached file', async () => {
    const { client } = await connect(() =>
      pdfAnswer({ 'X-Normapi-Letterhead': 'lh_7f3a9c21' }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', invoice },
      _meta: { 'openai/locale': 'de-DE' },
    })

    expect(textOf(result)).toContain("Printed on the account's letterhead (lh_7f3a9c21).")
  })

  it.each([
    [
      'customer-call',
      "The account's letterhead was not used: it never applies to invoices made for one of the account's customers.",
    ],
    [
      'seller-mismatch',
      `The account's letterhead was not used: it is set up for another seller (${LETTERHEAD_PAGE}).`,
    ],
    [
      'needs-confirmation',
      `The account's letterhead was not used: it is waiting for confirmation at ${LETTERHEAD_PAGE}. The invoice is in NormAPI's standard layout, so the address will not sit in a window envelope.`,
    ],
    [
      'recheck-failed',
      `The account's letterhead was not used: it failed its check after an update and needs attention at ${LETTERHEAD_PAGE}. The invoice is in NormAPI's standard layout, so the address will not sit in a window envelope.`,
    ],
    [
      'render-failed',
      "The account's letterhead could not be used for this invoice because of an error on NormAPI's side; the invoice is in NormAPI's standard layout, so the address will not sit in a window envelope.",
    ],
  ])('says why the letterhead was left out: %s', async (reason, sentence) => {
    const { client } = await connect(() =>
      pdfAnswer({
        'X-Normapi-Letterhead': 'none',
        'X-Normapi-Letterhead-Skipped': reason,
      }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', invoice },
    })

    expect(toolResult(result).isError).toBe(false)
    expect(textOf(result)).toContain(sentence)
    expect(textOf(result)).not.toContain('Printed on')
    expect(toolResult(result).structuredContent).toMatchObject({
      letterhead: null,
      letterheadSkipped: reason,
    })
    expect(cardFile(result)?.letterhead).toBeNull()
  })

  it('names a reason it does not know in one general sentence', async () => {
    const { client } = await connect(() =>
      pdfAnswer({
        'X-Normapi-Letterhead': 'none',
        'X-Normapi-Letterhead-Skipped': 'font-missing',
      }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', invoice },
    })

    expect(textOf(result)).toContain(
      "The account's letterhead was not used (font-missing).",
    )
    expect(toolResult(result).structuredContent).toMatchObject({
      letterheadSkipped: 'font-missing',
    })
  })

  it("passes letterhead 'none' on and says nothing of a layout the user chose", async () => {
    const { client, calls } = await connect(() =>
      pdfAnswer({
        'X-Normapi-Letterhead': 'none',
        'X-Normapi-Letterhead-Skipped': 'requested',
      }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', letterhead: 'none', invoice },
    })

    expect(calls[0]?.url).toBe(
      'https://api.normapi.de/v1/invoices?syntax=zugferd&profile=xrechnung&letterhead=none',
    )
    expect(toolResult(result).structuredContent).toMatchObject({
      letterhead: null,
      letterheadSkipped: 'requested',
    })
    expect(textOf(result)).not.toMatch(/letterhead/i)
  })

  it('says nothing for an account without a letterhead, which the API sends no header for', async () => {
    const { client } = await connect(() => pdfAnswer())

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', invoice },
    })

    expect(toolResult(result).structuredContent).toMatchObject({
      letterhead: null,
      letterheadSkipped: null,
    })
    expect(textOf(result)).not.toMatch(/letterhead/i)
  })

  it.each(['ubl', 'cii'])('never sends letterhead for %s', async (syntax) => {
    const { client, calls } = await connect(
      () => new Response('<Invoice/>', { status: 200 }),
    )

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax, letterhead: 'none', invoice },
    })

    expect(calls[0]?.url).toBe(
      `https://api.normapi.de/v1/invoices?syntax=${syntax}&profile=xrechnung`,
    )
    expect(toolResult(result).structuredContent).toMatchObject({
      letterhead: null,
      letterheadSkipped: null,
    })
    expect(textOf(result)).not.toMatch(/letterhead/i)
  })

  it('offers the choice to the agent and says when the letterhead applies', async () => {
    const { client } = await connect(() => json(500, {}))
    const { tools } = await client.listTools()
    const tool = tools.find((candidate) => candidate.name === 'generate_invoice')

    expect(tool?.inputSchema.properties?.['letterhead']).toMatchObject({
      enum: ['auto', 'none'],
      default: 'auto',
      description:
        "zugferd only: 'none' for NormAPI's standard layout instead of the account's letterhead",
    })
    expect(tool?.outputSchema).toMatchObject({
      properties: { letterhead: {}, letterheadSkipped: {} },
    })
    expect(tool?.outputSchema?.['required']).toContain('letterhead')
    expect(tool?.outputSchema?.['required']).toContain('letterheadSkipped')
    expect(client.getInstructions()).toContain(
      `When the user's account has a letterhead (uploaded at ${LETTERHEAD_PAGE}), zugferd PDFs are printed on it automatically; pass letterhead "none" only when the user asks for NormAPI's standard layout.`,
    )
  })

  it('rejects a letterhead value the API does not know before it reaches the API', async () => {
    const { client, calls } = await connect(() => pdfAnswer())

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', letterhead: 'lh_7f3a9c21', invoice },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(calls).toHaveLength(0)
  })
})

describe('explain_rule', () => {
  it('returns the explanation for a code', async () => {
    const { client, calls } = await connect(() =>
      json(200, { code: 'BR-DE-15', language: 'en', explanation }),
    )

    const result = await client.callTool({
      name: 'explain_rule',
      arguments: { code: 'br-de-15' },
    })

    expect(calls[0]?.url).toBe('https://api.normapi.de/v1/rules/br-de-15')
    expect(toolResult(result).structuredContent).toEqual({
      code: 'BR-DE-15',
      language: 'en',
      ...explanation,
    })
    expect(textOf(result)).toContain(explanation.fix)
  })

  it('says what codes look like when there is no such rule', async () => {
    const { client } = await connect(() => json(404, { detail: 'unknown' }))

    const result = await client.callTool({
      name: 'explain_rule',
      arguments: { code: 'cvc-x' },
    })

    expect(toolResult(result).isError).toBe(true)
    expect(textOf(result)).toContain('Codes look like BR-DE-15')
  })
})

describe('the language of the explanations', () => {
  /** The Accept-Language the API received for one validate_invoice call. */
  async function languageSent(
    args: Record<string, unknown>,
    _meta?: Record<string, unknown>,
  ): Promise<string | null> {
    const { client, calls } = await connect(() => json(200, rejected))
    await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', ...args },
      ...(_meta === undefined ? {} : { _meta }),
    })
    return new Headers(calls[0]?.init?.headers).get('Accept-Language')
  }

  it('explainsInFrenchWhenAsked', async () => {
    expect(await languageSent({ language: 'fr' })).toBe('fr')
  })

  it('takesTheChatLocaleWhenNoLanguageIsGiven', async () => {
    expect(await languageSent({}, { 'openai/locale': 'fr-FR' })).toBe('fr')
    expect(await languageSent({}, { 'openai/locale': 'de-AT' })).toBe('de')
    expect(await languageSent({}, { 'openai/locale': 'es-ES' })).toBe('en')
  })

  it('anExplicitLanguageWins', async () => {
    expect(await languageSent({ language: 'en' }, { 'openai/locale': 'fr-FR' })).toBe(
      'en',
    )
  })

  it('defaultsToEnglishWithoutALocale', async () => {
    expect(await languageSent({})).toBe('en')
  })

  it.each([
    ['validate_invoice', { xml: '<Invoice/>' }],
    ['parse_invoice', { xml: '<Invoice/>' }],
    ['explain_rule', { code: 'BR-DE-15' }],
    ['generate_invoice', { syntax: 'ubl', invoice }],
  ])('%s takes the chat locale too', async (name, args) => {
    const { client, calls } = await connect(() => json(200, {}))
    await client.callTool({ name, arguments: args, _meta: { 'openai/locale': 'fr-FR' } })
    expect(calls).not.toHaveLength(0)
    expect(new Headers(calls[0]?.init?.headers).get('Accept-Language')).toBe('fr')
  })

  it('callLanguage reads only a locale it knows', () => {
    expect(callLanguage(undefined, { 'openai/locale': 'FR' })).toBe('fr')
    expect(callLanguage(undefined, { 'openai/locale': 42 })).toBe('en')
    expect(callLanguage(undefined, 'fr-FR')).toBe('en')
    expect(callLanguage('de', undefined)).toBe('de')
    expect(callLanguage('en', { 'openai/locale': 'de-DE' })).toBe('en')
  })
})

describe('validate_invoice and the French rules', () => {
  /** A verdict of the French rules, as /v1/validate?rules=france sends it. */
  const french = {
    ...rejected,
    rulesetVersion: 'France_RFE 1.4.0.04',
    scenario: 'EN16931 CIUS FR (CII)',
    rules: 'france',
    notChecked: ['siren-status', 'ppf-directory'],
  }

  it('sendsTheFrenchRulesWhenAsked', async () => {
    const { client, calls } = await connect(() => json(200, french))
    await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', rules: 'france' },
    })
    await client.callTool({ name: 'validate_invoice', arguments: { xml: '<Invoice/>' } })
    expect(new URL(calls[0]?.url ?? '').searchParams.get('rules')).toBe('france')
    expect(new URL(calls[1]?.url ?? '').searchParams.has('rules')).toBe(false)
  })

  it('refusesAnyOtherRuleSet', async () => {
    const { client, calls } = await connect(() => json(200, french))
    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', rules: 'italy' },
    })
    expect(toolResult(result).isError).toBe(true)
    expect(calls).toHaveLength(0)
  })

  it('namesTheFrenchRulesInTheVerdict', async () => {
    const { client } = await connect(() => json(200, french))
    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', rules: 'france' },
    })
    expect(toolResult(result).structuredContent).toMatchObject({
      rulesetVersion: 'France_RFE 1.4.0.04',
      rules: 'france',
      suggestedRules: null,
      notChecked: ['siren-status', 'ppf-directory'],
    })
    const text = textOf(result)
    expect(text).toContain('Judged by the French rules (FNFE-MPE).')
    expect(text).toContain(
      'Not checked from the invoice alone: whether the SIREN is active; whether the buyer’s electronic address is registered in the PPF directory.',
    )
  })

  /** The service's answer for a valid XRechnung under rules=france, as the local backend gave it on 1 Dec 2026. */
  it('saysTheFrenchRulesDoNotCheckAnXRechnung', async () => {
    const refusal: unknown = JSON.parse(
      readFileSync(
        join(
          import.meta.dirname,
          '__fixtures__',
          'validate-xrechnung-under-french-rules.json',
        ),
        'utf8',
      ),
    )
    const { client } = await connect(() => json(200, refusal))
    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', rules: 'france' },
    })
    const text = textOf(result)
    expect(text.split('\n')[0]).toBe(
      "NOT CHECKED BY THE FRENCH RULES: they do not check this document; the note below says why. Without rules, it is judged by the rules it declares: KoSIT's, or OpenPeppol's for a Peppol BIS document.",
    )
    expect(text).toContain('ERROR NORMAPI-FR-PROFILE: The French rules do not check')
    expect(text).not.toContain('It is not an XRechnung')
    expect(text).not.toContain('failed the XML schema')
    expect(text).not.toContain('Judged by the French rules')
  })

  it('stillSaysASchemaFailureFailedTheSchema', async () => {
    const { client } = await connect(() =>
      json(200, {
        ...rejected,
        scenario: null,
        schemaValid: false,
        businessRulesEvaluated: false,
        findings: [
          {
            code: 'cvc-complex-type.2.4.a',
            severity: 'ERROR',
            origin: 'SCHEMA',
            text: 'Invalid content was found starting with element cbc:Foo.',
            location: null,
            line: 3,
            column: 7,
            test: null,
            explanation: null,
          },
        ],
      }),
    )
    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })
    expect(textOf(result)).toContain(
      'The document failed the XML schema, so the business rules did not run',
    )
  })

  it('pointsAFrenchLookingInvoiceToTheFrenchRules', async () => {
    const { client } = await connect(() =>
      json(200, { ...rejected, suggestedRules: 'france' }),
    )
    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })
    expect(toolResult(result).structuredContent).toMatchObject({
      rules: null,
      suggestedRules: 'france',
      notChecked: [],
    })
    expect(textOf(result)).toContain(
      'This looks like a French invoice, but the German rules judged it. Validate again with rules "france" to judge it by the French rules (FNFE-MPE).',
    )
  })

  it('passesARuleSetItDoesNotKnow', async () => {
    const { client } = await connect(() =>
      json(200, { ...rejected, suggestedRules: 'spain' }),
    )
    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })
    expect(toolResult(result).isError).toBe(false)
    expect(toolResult(result).structuredContent).toMatchObject({
      suggestedRules: 'spain',
    })
    expect(textOf(result)).toContain('Suggested rule set: spain.')
  })

  it('says in words what the French rules could not check', () => {
    expect(
      notCheckedText([
        'siren-status',
        'ppf-directory',
        'invoice-number-uniqueness',
        'rules-outside-schematron',
        'chorus-pro',
        'something-new',
      ]),
    ).toBe(
      'whether the SIREN is active; whether the buyer’s electronic address is registered in the PPF directory; that the invoice number is unique; the rules of AFNOR’s Annex A that no schematron covers; the Chorus Pro (CPRO) rules for a public buyer; something-new',
    )
  })

  it('sendsAParsedFrenchInvoiceToTheFrenchRules', async () => {
    const { client } = await connect(() =>
      json(200, {
        ...parsedFrench(),
        validation: { ...rejected, suggestedRules: 'france' },
      }),
    )
    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>', validate: true },
    })
    expect(textOf(result)).toContain(
      'This looks like a French invoice, but the German rules judged it. Validate again with rules "france" to judge it by the French rules (FNFE-MPE).',
    )
  })

  it('saysWhenTheServiceChoseTheFrenchRulesItself', async () => {
    const { client } = await connect(() =>
      json(200, { ...parsedFrench(), validation: french }),
    )
    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>', validate: true },
    })
    const text = textOf(result)
    expect(text).toContain('Judged by the French rules (FNFE-MPE).')
    expect(text).not.toContain('German rules')
  })

  it('tellsTheAgentWhereTheFrenchRulesAre', async () => {
    const { client } = await connect(() => json(200, {}))
    const { tools } = await client.listTools()
    const byName = (name: string) => JSON.stringify(tools.find((t) => t.name === name))
    expect(byName('parse_invoice')).toContain(
      'for the French rules, call validate_invoice with rules \\"france\\"',
    )
    expect(byName('validate_invoice')).toContain(
      'or with rules \\"france\\" against the French rules (FNFE-MPE) instead.',
    )
  })
})

describe('generate_invoice and French invoices', () => {
  const { buyerReference: _leitwegId, ...withoutLeitwegId } = invoice
  const frenchInvoice = {
    ...withoutLeitwegId,
    seller: {
      name: 'Atelier Exemple SAS',
      vatId: 'FR88100000009',
      identifier: '10000000900015',
      identifierScheme: '0009',
      registrationId: '100000009',
      registrationIdScheme: '0002',
      address: { city: 'Lyon', postcode: '69002', country: 'FR' },
    },
    buyer: {
      name: 'Maison Exemple SARL',
      vatId: 'FR37200000008',
      registrationId: '200000008',
      registrationIdScheme: '0002',
      address: { city: 'Nantes', postcode: '44000', country: 'FR' },
    },
    lines: [{ ...invoice.lines[0], vatRate: 20 }],
    france: { recipient: 'business', operation: 'services' },
  }

  const pdfAnswering = (url: string) =>
    url.includes('syntax=zugferd')
      ? new Response(new TextEncoder().encode('%PDF-1.7 hybrid'), {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            'X-Normapi-Ruleset': 'France_RFE 1.4.0.04',
            'X-Normapi-Scenario': 'EN16931 CIUS FR (CII)',
          },
        })
      : new Response('<Invoice/>', { status: 200 })

  it('sendsTheFranceProfileAndItsFields', async () => {
    const { client, calls } = await connect(pdfAnswering)

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'cii', profile: 'france', invoice: frenchInvoice },
    })

    expect(toolResult(result).isError).toBe(false)
    expect(new URL(calls[0]?.url ?? '').searchParams.get('profile')).toBe('france')
    const sent = calls[0]?.init?.body
    const body: unknown = typeof sent === 'string' ? JSON.parse(sent) : null
    expect(body).toMatchObject({
      france: { recipient: 'business', operation: 'services' },
      seller: { identifierScheme: '0009', registrationIdScheme: '0002' },
    })
    expect(toolResult(result).structuredContent).toMatchObject({ profile: 'france' })
  })

  it('sendsThePdfLanguageWhenGiven', async () => {
    const { client, calls } = await connect(pdfAnswering)

    await client.callTool({
      name: 'generate_invoice',
      arguments: {
        syntax: 'zugferd',
        profile: 'france',
        pdfLanguage: 'de',
        invoice: frenchInvoice,
      },
    })
    await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', profile: 'france', invoice: frenchInvoice },
    })
    await client.callTool({
      name: 'generate_invoice',
      arguments: {
        syntax: 'zugferd',
        profile: 'france',
        pdfLanguage: 'en',
        invoice: frenchInvoice,
      },
    })

    expect(new URL(calls[0]?.url ?? '').searchParams.get('pdfLanguage')).toBe('de')
    expect(new URL(calls[1]?.url ?? '').searchParams.has('pdfLanguage')).toBe(false)
    expect(new URL(calls[2]?.url ?? '').searchParams.get('pdfLanguage')).toBe('en')
  })

  it('offersEveryPdfLanguageTheApiTakes', async () => {
    const { client } = await connect(pdfAnswering)
    const { tools } = await client.listTools()
    const generate = tools.find((tool) => tool.name === 'generate_invoice')
    const schema: unknown = generate?.inputSchema.properties?.['pdfLanguage']

    expect(schema).toMatchObject({ enum: ['de', 'en', 'fr'] })
  })

  it('namesAFrenchPdfFacturX', async () => {
    const { client } = await connect(pdfAnswering)

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'zugferd', profile: 'france', invoice: frenchInvoice },
    })

    expect(textOf(result)).toMatch(/^Generated Factur-X PDF \(EN 16931, French rules\) /)
    expect(cardFile(result)?.profile).toBe('france')
  })

  it('regeneratesAParsedFrenchInvoiceAsItIs', async () => {
    const answer: unknown = JSON.parse(
      readFileSync(
        join(import.meta.dirname, '__fixtures__', 'parse-f02-services-cii.json'),
        'utf8',
      ),
    )
    const { client, calls } = await connect((url) =>
      url.includes('/v1/parse') ? json(200, answer) : pdfAnswering(url),
    )

    const parsed = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })
    const structured = toolResult(parsed).structuredContent
    const read =
      typeof structured === 'object' && structured !== null && 'invoice' in structured
        ? structured.invoice
        : null
    const generated = await client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'cii', profile: 'france', invoice: read },
    })

    expect(toolResult(generated).isError, textOf(generated)).toBe(false)
    const sent = calls[1]?.init?.body
    const body: unknown = typeof sent === 'string' ? JSON.parse(sent) : null
    expect(body).toEqual(read)
    expect(frenchPartOf(parsed)).toEqual(
      typeof body === 'object' && body !== null && 'france' in body ? body.france : null,
    )
  })
})

/**
 * A client keeps the tools/list it read, and the MCP SDK checks every
 * structuredContent against that copy. A closed object (additionalProperties:
 * false) or an enum in it turns each field or value the server adds later into
 * a failed call for every client still holding the old copy, until it lists the
 * tools again. So the output schemas stay open, and a German result keeps the
 * keys @normapi/mcp 1.7.0 published.
 */
describe('output schemas a cached client can keep', () => {
  /** Every node of a JSON Schema, through the keywords that hold schemas. */
  function schemaNodes(node: unknown): unknown[] {
    if (typeof node !== 'object' || node === null) {
      return []
    }
    const children: unknown[] = []
    const record: Record<string, unknown> = { ...node }
    for (const key of ['properties', '$defs', 'definitions']) {
      const map = record[key]
      if (typeof map === 'object' && map !== null) {
        const values: unknown[] = Object.values(map)
        children.push(...values)
      }
    }
    for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
      const list = record[key]
      if (Array.isArray(list)) {
        const items: unknown[] = list
        children.push(...items)
      }
    }
    for (const key of ['items', 'additionalProperties', 'not']) {
      const child = record[key]
      if (typeof child === 'object' && child !== null) {
        children.push(child)
      }
    }
    return [node, ...children.flatMap(schemaNodes)]
  }

  function closed(node: unknown): boolean {
    return (
      typeof node === 'object' &&
      node !== null &&
      'additionalProperties' in node &&
      node.additionalProperties === false
    )
  }

  it('publishes no closed object, so a field added later fails no cached schema', async () => {
    const { client } = await connect(() => json(500, {}))
    const { tools } = await client.listTools()

    const withOutput = tools.filter((tool) => tool.outputSchema !== undefined)
    expect(withOutput.map((tool) => tool.name).sort()).toEqual([
      'explain_rule',
      'generate_invoice',
      'parse_invoice',
      'validate_invoice',
    ])
    for (const tool of withOutput) {
      const closedNodes = schemaNodes(tool.outputSchema).filter(closed)
      expect(closedNodes, tool.name).toEqual([])
    }
  })

  it('publishes profile as text, so a profile added later fails no cached schema', async () => {
    const { client } = await connect(() => json(500, {}))
    const { tools } = await client.listTools()
    const byName = new Map(tools.map((tool) => [tool.name, tool]))

    for (const name of ['generate_invoice', 'parse_invoice']) {
      const schema: unknown = byName.get(name)?.outputSchema
      const properties: unknown =
        typeof schema === 'object' && schema !== null && 'properties' in schema
          ? schema.properties
          : undefined
      const profile: unknown =
        typeof properties === 'object' && properties !== null && 'profile' in properties
          ? properties.profile
          : undefined
      expect(profile, name).toBeDefined()
      expect(JSON.stringify(profile), name).not.toContain('"enum"')
    }
  })

  it("a German result keeps 1.7.0's keys", async () => {
    const sorted = (keys: readonly string[]): string[] => [...keys].sort()
    const keysOf = (value: unknown): string[] =>
      typeof value === 'object' && value !== null ? sorted(Object.keys(value)) : []

    const validating = await connect(() => json(200, rejected))
    const validated = await validating.client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })
    expect(keysOf(toolResult(validated).structuredContent)).toEqual(
      sorted([
        'acceptable',
        'rulesetVersion',
        'scenario',
        'schemaValid',
        'businessRulesEvaluated',
        'errors',
        'warnings',
        'findings',
        'rules',
        'suggestedRules',
        'notChecked',
      ]),
    )

    const generating = await connect(
      () =>
        new Response('<Invoice/>', {
          status: 200,
          headers: {
            'Content-Type': 'application/xml',
            'X-Normapi-Ruleset': 'v2026-01-31',
            'X-Normapi-Scenario': 'EN16931 XRechnung (UBL Invoice)',
          },
        }),
    )
    const generated = await generating.client.callTool({
      name: 'generate_invoice',
      arguments: { syntax: 'ubl', invoice },
    })
    expect(keysOf(toolResult(generated).structuredContent)).toEqual(
      sorted([
        'syntax',
        'profile',
        'fileName',
        'mimeType',
        'bytes',
        'rulesetVersion',
        'scenario',
        'letterhead',
        'letterheadSkipped',
        'xml',
      ]),
    )

    const answer: unknown = JSON.parse(
      readFileSync(
        join(
          process.cwd(),
          'test', '__fixtures__',
          'parse-german-standardrechnung-ubl.json',
        ),
        'utf8',
      ),
    )
    const parsing = await connect(() => json(200, answer))
    const parsed = toolResult(
      await parsing.client.callTool({
        name: 'parse_invoice',
        arguments: { xml: '<Invoice/>' },
      }),
    ).structuredContent
    expect(keysOf(parsed)).toEqual(
      sorted([
        'syntax',
        'documentKind',
        'source',
        'specificationId',
        'businessProcess',
        'profile',
        'invoice',
        'readyToGenerate',
        'missingForGeneration',
        'stated',
        'notMapped',
        'validation',
      ]),
    )
    // Stated.java's fifteen components, which the reader and the record share.
    expect(
      keysOf(
        typeof parsed === 'object' && parsed !== null && 'stated' in parsed
          ? parsed.stated
          : null,
      ),
    ).toEqual(
      sorted([
        'lineTotal',
        'allowanceTotal',
        'chargeTotal',
        'netTotal',
        'vatTotal',
        'vatAccountingCurrency',
        'vatTotalInAccountingCurrency',
        'grossTotal',
        'prepaidAmount',
        'roundingAmount',
        'amountDue',
        'vatBreakdown',
        'lines',
        'allowances',
        'charges',
      ]),
    )
  })
})

describe('the Peppol rules in validate_invoice, parse_invoice and explain_rule', () => {
  const NEXT = 'Peppol BIS Billing 3.1.0 (OpenPeppol, CEN 1.3.17)'

  /** A finding of the Peppol rules: their rule files run on the server only, so no test. */
  const r010 = {
    code: 'PEPPOL-EN16931-R010',
    severity: 'ERROR',
    text: 'Buyer electronic address MUST be provided',
    origin: 'SCHEMATRON',
    location: '/*:Invoice[1]',
    line: null,
    column: null,
    test: null,
    explanation,
  }

  /** A passing verdict of the Peppol rules, as /v1/validate sends it for a Peppol BIS document. */
  const peppol = {
    acceptable: true,
    wellFormed: true,
    schemaValid: true,
    schematronValid: true,
    businessRulesEvaluated: true,
    rulesetVersion: 'Peppol BIS Billing 3.0.22 (OpenPeppol, CEN 1.3.16)',
    scenario: 'Peppol BIS Billing 3.0 (UBL Invoice)',
    findings: [],
    rules: 'peppol',
    notChecked: ['participant-registration', 'peppol-envelope', 'receiver-rules'],
  }

  it('sends rules peppol and says the Peppol rules judged it', async () => {
    const { client, calls } = await connect(() => json(200, peppol))

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', rules: 'peppol' },
    })

    expect(calls[0]?.url).toBe('https://api.normapi.de/v1/validate?rules=peppol')
    expect(toolResult(result).structuredContent).toMatchObject({ rules: 'peppol' })
    expect(textOf(result)).toContain(
      'Judged by the Peppol rules (OpenPeppol, Peppol BIS Billing 3.0).',
    )
  })

  it('says the Peppol rules did not check a document that is not Peppol BIS', async () => {
    const { client } = await connect(() =>
      json(200, {
        ...peppol,
        acceptable: false,
        schematronValid: false,
        scenario: null,
        notChecked: [],
        findings: [
          {
            code: 'NORMAPI-PEPPOL-PROFILE',
            severity: 'ERROR',
            text: "The Peppol rules check Peppol BIS Billing 3.0 invoices and credit notes only, whose specification identifier (BT-24) is urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0. This document's is urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0. This is a note from NormAPI, not a rule of the rule set.",
            origin: 'NORMAPI',
            location: null,
            line: null,
            column: null,
            test: null,
            explanation: null,
          },
        ],
      }),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', rules: 'peppol' },
    })

    const text = textOf(result)
    expect(text.split('\n')[0]).toBe(
      "NOT CHECKED BY THE PEPPOL RULES: they check only Peppol BIS Billing 3.0 invoices and credit notes; the note below says why. Without rules, it is judged by the rules it declares: KoSIT's, or OpenPeppol's for a Peppol BIS document.",
    )
    expect(text).toContain('ERROR NORMAPI-PEPPOL-PROFILE:')
    expect(text).not.toContain('Judged by the Peppol rules')
    expect(text).not.toContain('It is not an XRechnung')
  })

  it('names what the Peppol rules cannot check', async () => {
    const { client } = await connect(() =>
      json(200, {
        ...peppol,
        notChecked: [
          'participant-registration',
          'peppol-envelope',
          'receiver-rules',
          'peppol-self-billing',
          'peppol-envelope-upload',
          'peppol-in-pdf',
        ],
      }),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(textOf(result)).toContain(
      'Not checked from the invoice alone: whether seller and buyer are registered in the Peppol network (SML/SMP); the envelope (SBDH) the invoice travels in over Peppol; rules a receiver sets beyond Peppol BIS Billing 3.0; a Peppol Self-Billing document, which NormAPI does not check by the Peppol rules; the invoice inside the uploaded Peppol envelope (SBDH): send the invoice itself; Peppol BIS XML inside a PDF, which Peppol does not carry: send the XML itself. A passing verdict does not cover these.',
    )
  })

  it('shows the next release beside the verdict', async () => {
    const nextRelease = {
      rulesetVersion: NEXT,
      mandatoryFrom: '2027-02-22',
      acceptable: false,
      findings: [r010],
    }
    const { client } = await connect(() => json(200, { ...peppol, nextRelease }))

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.structuredContent).toMatchObject({ acceptable: true })
    const structured = view.structuredContent
    expect(
      typeof structured === 'object' && structured !== null && 'nextRelease' in structured
        ? structured.nextRelease
        : undefined,
    ).toEqual({
      rulesetVersion: NEXT,
      mandatoryFrom: '2027-02-22',
      acceptable: false,
      findings: [
        {
          code: 'PEPPOL-EN16931-R010',
          severity: 'ERROR',
          origin: 'SCHEMATRON',
          text: 'Buyer electronic address MUST be provided',
          location: '/*:Invoice[1]',
          line: null,
          column: null,
          explanation,
        },
      ],
    })
    const text = textOf(result)
    const said = text.indexOf(
      `Next release: ${NEXT}, mandatory from 2027-02-22, would refuse this invoice: fix what it adds, listed at the end, before that date.`,
    )
    const added = text.indexOf('Added by the next release:')
    const finding = text.indexOf('ERROR PEPPOL-EN16931-R010:')
    expect(said).toBeGreaterThan(-1)
    expect(added).toBeGreaterThan(said)
    expect(finding).toBeGreaterThan(added)
  })

  it('says nothing of a next release when there is none', async () => {
    const { client } = await connect(() => json(200, peppol))

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const structured = toolResult(result).structuredContent
    expect(
      typeof structured === 'object' &&
        structured !== null &&
        'nextRelease' in structured,
    ).toBe(false)
    expect(textOf(result)).not.toContain('Next release:')
  })

  /** Refused today and by the next release: what it adds is only what today's findings lack. */
  const refusedToday = {
    ...peppol,
    acceptable: false,
    schematronValid: false,
    findings: [r010],
  }

  it('says an invoice refused today is refused by the next release too, adding nothing', async () => {
    const { client } = await connect(() =>
      json(200, {
        ...refusedToday,
        nextRelease: {
          rulesetVersion: NEXT,
          mandatoryFrom: '2027-02-22',
          acceptable: false,
          findings: [],
        },
      }),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const text = textOf(result)
    expect(text).toContain(
      `Next release: ${NEXT}, mandatory from 2027-02-22, would refuse it too, for the errors above; it adds nothing.`,
    )
    expect(text).not.toContain('listed at the end')
    expect(text).not.toContain('Added by the next release:')
  })

  it('says what the next release adds to an invoice refused today', async () => {
    const added = {
      ...r010,
      code: 'PEPPOL-EN16931-R141',
      text: 'A rule the next release adds',
      explanation: null,
    }
    const { client } = await connect(() =>
      json(200, {
        ...refusedToday,
        nextRelease: {
          rulesetVersion: NEXT,
          mandatoryFrom: '2027-02-22',
          acceptable: false,
          findings: [added],
        },
      }),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const text = textOf(result)
    expect(text).toContain(
      `Next release: ${NEXT}, mandatory from 2027-02-22, would refuse it too; besides the errors above, fix what it adds, listed at the end.`,
    )
    expect(text.indexOf('ERROR PEPPOL-EN16931-R141:')).toBeGreaterThan(
      text.indexOf('Added by the next release:'),
    )
  })

  it('reads profile peppol from a parse answer', async () => {
    const { client } = await connect(() =>
      json(200, { ...parsedSample(), profile: 'peppol' }),
    )

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(toolResult(result).structuredContent).toMatchObject({ profile: 'peppol' })
    expect(textOf(result)).toContain('generate_invoice profile peppol')
  })

  it('says where the French rules send a Peppol BIS document', async () => {
    const { client } = await connect(() =>
      json(200, {
        ...rejected,
        rulesetVersion: 'France_RFE 1.4.0.04',
        scenario: null,
        rules: 'france',
        findings: [
          {
            code: 'NORMAPI-FR-PROFILE',
            severity: 'ERROR',
            text: "This is a Peppol BIS Billing 3.0 document (BT-24 urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0), which the French rules do not check. Leave out rules, or send rules=peppol, and OpenPeppol's rules check it. This is a note from NormAPI, not a rule of the rule set.",
            origin: 'NORMAPI',
            location: null,
            line: null,
            column: null,
            test: null,
            explanation: null,
          },
        ],
      }),
    )

    const result = await client.callTool({
      name: 'validate_invoice',
      arguments: { xml: '<Invoice/>', rules: 'france' },
    })

    const text = textOf(result)
    expect(text).not.toContain('judged by the German KoSIT rules')
    expect(text).toContain(
      "Without rules, it is judged by the rules it declares: KoSIT's, or OpenPeppol's for a Peppol BIS document.",
    )
  })

  it('explains a rule from the Peppol texts when asked', async () => {
    const { client, calls } = await connect(() =>
      json(200, {
        code: 'PEPPOL-EN16931-R010',
        language: 'en',
        explanation,
        rules: 'peppol',
      }),
    )

    const result = await client.callTool({
      name: 'explain_rule',
      arguments: { code: 'PEPPOL-EN16931-R010', rules: 'peppol' },
    })

    expect(calls[0]?.url).toBe(
      'https://api.normapi.de/v1/rules/PEPPOL-EN16931-R010?rules=peppol',
    )
    expect(toolResult(result).structuredContent).toMatchObject({ rules: 'peppol' })
    expect(textOf(result)).toContain("As OpenPeppol's rules have it.")

    const shared = await connect(() =>
      json(200, { code: 'PEPPOL-EN16931-R010', language: 'en', explanation }),
    )
    const plain = toolResult(
      await shared.client.callTool({
        name: 'explain_rule',
        arguments: { code: 'PEPPOL-EN16931-R010' },
      }),
    ).structuredContent
    expect(typeof plain === 'object' && plain !== null && 'rules' in plain).toBe(false)
  })
})

describe('parse_invoice and the Peppol profile', () => {
  /** parsedSample() read as Peppol BIS, with these electronic address schemes. */
  function parsedPeppol(sellerScheme: string, buyerScheme: string) {
    const sample = parsedSample()
    return {
      ...sample,
      specificationId:
        'urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0',
      profile: 'peppol',
      invoice: {
        ...sample.invoice,
        seller: { ...sample.invoice.seller, electronicAddressScheme: sellerScheme },
        buyer: { ...sample.invoice.buyer, electronicAddressScheme: buyerScheme },
      },
    }
  }

  it('a Peppol parse with EM addresses is not ready, naming both schemes', async () => {
    const { client } = await connect(() => json(200, parsedPeppol('EM', 'EM')))

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    const view = toolResult(result)
    expect(view.structuredContent).toMatchObject({ readyToGenerate: false })
    const structured = view.structuredContent
    const missing: unknown =
      typeof structured === 'object' &&
      structured !== null &&
      'missingForGeneration' in structured
        ? structured.missingForGeneration
        : undefined
    expect(missing).toEqual([
      "seller.electronicAddressScheme: 'EM' is not on Peppol's list of electronic address schemes (EAS); an e-mail address (EM) cannot be a Peppol address",
      "buyer.electronicAddressScheme: 'EM' is not on Peppol's list of electronic address schemes (EAS); an e-mail address (EM) cannot be a Peppol address",
    ])
    expect(textOf(result)).toContain('Before generate_invoice could take it:')
  })

  it('a complete Peppol parse is ready, with profile peppol', async () => {
    const { client } = await connect(() => json(200, parsedPeppol('0088', '9930')))

    const result = await client.callTool({
      name: 'parse_invoice',
      arguments: { xml: '<Invoice/>' },
    })

    expect(toolResult(result).structuredContent).toMatchObject({ readyToGenerate: true })
    expect(textOf(result)).toContain(
      'The invoice can be passed to generate_invoice as it is, with profile peppol.',
    )
  })
})

describe('generate_invoice and Peppol BIS', () => {
  const NEXT = 'Peppol BIS Billing 3.1.0 (OpenPeppol, CEN 1.3.17)'
  const xml = '<Invoice>…</Invoice>'

  /** The API's answer for profile=peppol, with these next-release headers. */
  const answeredWith =
    (next: Record<string, string> = {}) =>
    () =>
      new Response(xml, {
        status: 200,
        headers: {
          'Content-Type': 'application/xml',
          'X-Normapi-Ruleset': 'Peppol BIS Billing 3.0.22 (OpenPeppol, CEN 1.3.16)',
          'X-Normapi-Scenario': 'Peppol BIS Billing 3.0 (UBL Invoice)',
          ...next,
        },
      })

  const pending = {
    'X-Normapi-Next-Ruleset': NEXT,
    'X-Normapi-Next-Ruleset-From': '2027-02-22',
  }

  function nextReleaseOf(result: unknown): unknown {
    const structured = toolResult(result).structuredContent
    return typeof structured === 'object' &&
      structured !== null &&
      'nextRelease' in structured
      ? structured.nextRelease
      : undefined
  }

  it('generates Peppol BIS as UBL, sending no letterhead and no page language', async () => {
    const { client, calls } = await connect(answeredWith())

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { profile: 'peppol', invoice },
    })

    expect(calls[0]?.url).toBe(
      'https://api.normapi.de/v1/invoices?syntax=ubl&profile=peppol',
    )
    expect(toolResult(result).structuredContent).toMatchObject({ profile: 'peppol' })
    expect(textOf(result).startsWith('Generated Peppol BIS Billing 3.0 (UBL) ')).toBe(
      true,
    )
  })

  it('reports the next release from the generation headers', async () => {
    const cases = [
      {
        headers: { ...pending, 'X-Normapi-Next-Ruleset-Acceptable': 'true' },
        acceptable: true,
        findingCodes: [],
        sentence: `It also passes ${NEXT}, mandatory from 2027-02-22.`,
      },
      {
        headers: {
          ...pending,
          'X-Normapi-Next-Ruleset-Acceptable': 'true',
          'X-Normapi-Next-Ruleset-Findings': 'PEPPOL-COMMON-R062',
        },
        acceptable: true,
        findingCodes: ['PEPPOL-COMMON-R062'],
        sentence: `It also passes ${NEXT}, mandatory from 2027-02-22, with warnings: PEPPOL-COMMON-R062.`,
      },
      {
        headers: {
          ...pending,
          'X-Normapi-Next-Ruleset-Acceptable': 'false',
          'X-Normapi-Next-Ruleset-Findings': 'PEPPOL-EN16931-R010',
        },
        acceptable: false,
        findingCodes: ['PEPPOL-EN16931-R010'],
        sentence: `${NEXT}, mandatory from 2027-02-22, would refuse it: PEPPOL-EN16931-R010. Fix the data before that date; explain_rule with rules "peppol" explains each code.`,
      },
    ]
    for (const { headers, acceptable, findingCodes, sentence } of cases) {
      const { client } = await connect(answeredWith(headers))

      const result = await client.callTool({
        name: 'generate_invoice',
        arguments: { profile: 'peppol', invoice },
      })

      expect(nextReleaseOf(result), sentence).toEqual({
        rulesetVersion: NEXT,
        mandatoryFrom: '2027-02-22',
        acceptable,
        findingCodes,
      })
      expect(textOf(result)).toContain(sentence)
    }
  })

  it('leaves nextRelease out of a generation without the headers', async () => {
    const { client } = await connect(answeredWith())

    const result = await client.callTool({
      name: 'generate_invoice',
      arguments: { profile: 'peppol', invoice },
    })

    const structured = toolResult(result).structuredContent
    expect(
      typeof structured === 'object' &&
        structured !== null &&
        'nextRelease' in structured,
    ).toBe(false)
    expect(textOf(result)).not.toContain('mandatory from')
  })

  it('offers profile peppol and says it is UBL only', async () => {
    const { client } = await connect(() => json(200, {}))
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'generate_invoice')
    const profile: unknown = tool?.inputSchema.properties?.['profile']

    expect(
      typeof profile === 'object' && profile !== null && 'enum' in profile
        ? profile.enum
        : undefined,
    ).toEqual(['xrechnung', 'en16931', 'france', 'peppol'])
    expect(JSON.stringify(tool)).toContain(
      'peppol for an invoice sent over the Peppol network (Peppol BIS Billing 3.0): UBL only, never cii or zugferd',
    )
  })
})

describe('the instructions and Peppol BIS', () => {
  it('names Peppol BIS in the instructions', async () => {
    const { client } = await connect(() => json(200, {}))
    const instructions = client.getInstructions() ?? ''

    for (const sentence of [
      "NormAPI checks, produces and reads German and French e-invoices (XRechnung in UBL or CII, ZUGFeRD/Factur-X PDF, EN 16931) and Peppol BIS Billing 3.0 invoices against the official rules — KoSIT's for Germany, FNFE-MPE's for France, OpenPeppol's for Peppol BIS — and states the rule set version with every result.",
      'validate_invoice applies the French rules when you pass rules: "france", for an invoice from a seller established in France, and the Peppol rules to a Peppol BIS document by itself; generate_invoice applies them itself under profile france and profile peppol.',
      'For a Peppol BIS document, nextRelease says what the next OpenPeppol release, published but not yet mandatory, would add: tell the user what to fix before its date.',
      "Whatever the seller: peppol when the invoice is to go over the Peppol network (Peppol BIS Billing 3.0, UBL only): both electronic addresses need a scheme from Peppol's list (EAS) rather than an e-mail address, and the invoice a buyerReference or orderReference.",
      'explain_rule explains a rule code (e.g. BR-DE-15 or BR-FR-10) the user already has; pass rules "peppol" for a code from a Peppol BIS verdict.',
      "An XRechnung travels over Peppol too, so a German public-sector buyer still gets xrechnung; a French seller's invoice to a French business stays france.",
      'NormAPI sends no invoice anywhere — not to the recipient, a portal (Chorus Pro, OZG-RE, Peppol) or a French plateforme agréée',
    ]) {
      expect(instructions).toContain(sentence)
    }
  })
})
