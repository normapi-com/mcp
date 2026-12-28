// The built package as a client starts it: `node dist/stdio.js`, JSON-RPC
// over stdin and stdout. Run with `pnpm test`, which builds first.
//
// No network: the calls made here are the ones that must answer without the
// API — the handshake, the tool list, and generation without a key — and one
// that reaches a stand-in for it on this machine, through NORMAPI_BASE_URL.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'

function start(env = {}) {
  const child = spawn(process.execPath, ['dist/stdio.js'], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buffer = ''
  const waiting = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.trim() === '') continue
      const message = JSON.parse(line)
      waiting.get(message.id)?.(message)
    }
  })
  let nextId = 1
  function request(method, params = {}) {
    const id = nextId++
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 10_000)
      waiting.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
    })
  }
  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
  return { child, request, notify }
}

async function initialized(env) {
  const server = start(env)
  const init = await server.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stdio-test', version: '1.0.0' },
  })
  server.notify('notifications/initialized')
  return { ...server, init }
}

describe('npx @normapi/mcp', () => {
  it('introduces itself as normapi, at the package version', async () => {
    const { child, init } = await initialized()
    try {
      const version = JSON.parse(readFileSync('package.json', 'utf8')).version
      assert.equal(init.result.serverInfo.name, 'normapi')
      assert.equal(init.result.serverInfo.version, version)
      assert.match(init.result.instructions, /never stored/)
    } finally {
      child.kill()
    }
  })

  it('lists the four tools', async () => {
    const { child, request } = await initialized()
    try {
      const listed = await request('tools/list')
      assert.deepEqual(
        listed.result.tools.map((tool) => tool.name).sort(),
        ['explain_rule', 'generate_invoice', 'parse_invoice', 'validate_invoice'],
      )
    } finally {
      child.kill()
    }
  })

  it('offers profile peppol and rules peppol', async () => {
    const { child, request, init } = await initialized()
    try {
      const listed = await request('tools/list')
      const tool = (name) => listed.result.tools.find((candidate) => candidate.name === name)
      assert.ok(tool('generate_invoice').inputSchema.properties.profile.enum.includes('peppol'))
      assert.deepEqual(tool('validate_invoice').inputSchema.properties.rules.enum, ['france', 'peppol'])
      assert.match(init.result.instructions, /OpenPeppol's for Peppol BIS/)
    } finally {
      child.kill()
    }
  })

  it('reads an invoice at NORMAPI_BASE_URL, naming itself to the API', async () => {
    const seen = []
    const api = createServer((incoming, outgoing) => {
      seen.push({ url: incoming.url, channel: incoming.headers['x-normapi-channel'], key: incoming.headers.authorization })
      outgoing.writeHead(422, { 'Content-Type': 'application/json' })
      outgoing.end(JSON.stringify({ status: 422, detail: 'The root element is project (no namespace).' }))
    })
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
    const { child, request } = await initialized({
      NORMAPI_BASE_URL: `http://127.0.0.1:${api.address().port}`,
      NORMAPI_API_KEY: 'nk_live_stdio',
    })
    try {
      const called = await request('tools/call', {
        name: 'parse_invoice',
        arguments: { xml: '<project/>', validate: true },
      })
      assert.equal(called.result.isError, true)
      assert.match(called.result.content[0].text, /could not read this invoice: The root element is project/)
      assert.deepEqual(seen, [{ url: '/v1/parse?validate=true', channel: 'mcp-stdio', key: 'Bearer nk_live_stdio' }])
    } finally {
      child.kill()
      api.close()
    }
  })

  it('keeps the French part of a parse answer, however the API words it', async () => {
    // The package brings its own zod, so the leniency of the parse schema is
    // checked here, in the bundle, and not only beside the frontend's.
    const party = (name) => ({
      name,
      identifier: null,
      identifierScheme: '0002',
      vatId: null,
      taxNumber: null,
      electronicAddress: null,
      electronicAddressScheme: null,
      address: null,
      contact: null,
      tradingName: null,
      registrationId: null,
      registrationIdScheme: null,
      legalInformation: null,
    })
    const answer = (profile, france) => ({
      syntax: 'cii',
      documentKind: 'invoice',
      source: { kind: 'xml', attachment: null },
      specificationId: 'urn:cen.eu:en16931:2017',
      businessProcess: 'S1',
      profile,
      invoice: {
        invoiceNumber: 'F2026-0002',
        issueDate: null,
        typeCode: '380',
        precedingInvoices: [],
        dueDate: null,
        deliveryDate: null,
        deliverTo: null,
        invoicePeriod: null,
        currency: 'USD',
        buyerReference: null,
        orderReference: null,
        contractReference: null,
        projectReference: null,
        despatchAdviceReference: null,
        attachments: [],
        note: null,
        seller: party('Atelier Exemple SAS'),
        buyer: party('Maison Exemple SARL'),
        payment: null,
        paymentTerms: null,
        allowances: [],
        charges: [],
        prepaidAmount: null,
        lines: [],
        taxCurrency: 'EUR',
        vatTotalInTaxCurrency: 70.4,
        france,
      },
      stated: {
        lineTotal: null,
        allowanceTotal: null,
        chargeTotal: null,
        netTotal: null,
        vatTotal: null,
        vatAccountingCurrency: null,
        vatTotalInAccountingCurrency: null,
        grossTotal: null,
        prepaidAmount: null,
        roundingAmount: null,
        amountDue: null,
        vatBreakdown: [],
        lines: [],
        allowances: [],
        charges: [],
      },
      notMapped: [],
      validation: null,
    })
    const unexpected = {
      recipient: 'a-recipient-of-a-later-version',
      operation: null,
      stage: 'standard',
      vatFranchise: 'oui',
      serviceCode: 'SERVICE-FIN',
      nextTerm: { code: 'X1' },
      singleTaxablePerson: { memberId: '123456782', name: null, extra: true },
      billingAddress: { postcode: '75001', region: 'IDF' },
    }
    let body = answer('france', unexpected)
    const api = createServer((incoming, outgoing) => {
      outgoing.writeHead(200, { 'Content-Type': 'application/json' })
      outgoing.end(JSON.stringify(body))
    })
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
    const { child, request } = await initialized({
      NORMAPI_BASE_URL: `http://127.0.0.1:${api.address().port}`,
    })
    try {
      const french = await request('tools/call', {
        name: 'parse_invoice',
        arguments: { xml: '<Invoice/>' },
      })
      assert.notEqual(french.result.isError, true)
      const view = french.result.structuredContent
      assert.equal(view.profile, 'france')
      // A recipient the schema does not know is named, field by field, like any other gap.
      assert.equal(view.readyToGenerate, false)
      assert.match(view.missingForGeneration.join('\n'), /^france\.recipient: /m)
      assert.equal(view.invoice.taxCurrency, 'EUR')
      assert.equal(view.invoice.vatTotalInTaxCurrency, 70.4)
      assert.equal(view.invoice.seller.identifierScheme, '0002')
      assert.deepEqual(view.invoice.france, {
        recipient: 'a-recipient-of-a-later-version',
        stage: 'standard',
        serviceCode: 'SERVICE-FIN',
        nextTerm: { code: 'X1' },
        singleTaxablePerson: { memberId: '123456782', extra: true },
        billingAddress: { postcode: '75001', region: 'IDF' },
      })

      body = answer('a-profile-of-a-later-version', null)
      const later = await request('tools/call', {
        name: 'parse_invoice',
        arguments: { xml: '<Invoice/>' },
      })
      assert.notEqual(later.result.isError, true)
      assert.equal(later.result.structuredContent.profile, null)
    } finally {
      child.kill()
      api.close()
    }
  })

  it('without a key, generation answers with where to get one', async () => {
    const { child, request } = await initialized()
    try {
      const called = await request('tools/call', {
        name: 'generate_invoice',
        arguments: {
          invoice: {
            invoiceNumber: 'RE-1',
            issueDate: '2026-10-09',
            currency: 'EUR',
            buyerReference: 'x',
            seller: { name: 'S', address: { city: 'Berlin', postcode: '10115', country: 'DE' } },
            buyer: { name: 'B', address: { city: 'Hamburg', postcode: '20095', country: 'DE' } },
            payment: { meansCode: '58' },
            lines: [{ name: 'L', quantity: 1, unit: 'C62', unitPrice: 1, vatCategory: 'S', vatRate: 19 }],
          },
        },
      })
      assert.equal(called.result.isError, true)
      assert.match(called.result.content[0].text, /NORMAPI_API_KEY/)
    } finally {
      child.kill()
    }
  })
})

describe('server.json, for the official MCP Registry', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const server = JSON.parse(readFileSync('server.json', 'utf8'))

  it('names the package the registry checks ownership of', () => {
    assert.equal(server.name, pkg.mcpName)
    assert.equal(server.packages[0].identifier, pkg.name)
  })

  it('carries the package version everywhere', () => {
    assert.equal(server.version, pkg.version)
    assert.equal(server.packages[0].version, pkg.version)
  })

  it('stays within the registry description limit', () => {
    assert.ok(server.description.length <= 100)
  })
})
