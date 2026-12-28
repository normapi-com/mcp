# @normapi/mcp

[![NormAPI MCP connector](https://glama.ai/mcp/connectors/com.normapi/mcp/badges/score.svg)](https://glama.ai/mcp/connectors/com.normapi/mcp)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-normapi-com-mcp-f20151d1/badge.svg)](https://www.tensorblock.co/mcp/servers/github-normapi-com-mcp-f20151d1)


MCP server for German and French e-invoices. Validate, generate and read **XRechnung**
(UBL, CII), **ZUGFeRD / Factur-X**, French **EN 16931** and **Peppol BIS Billing 3.0**
invoices against the official rules — KoSIT's for Germany, FNFE-MPE's for France,
OpenPeppol's for Peppol BIS — from Claude, Cursor, VS Code or any MCP client. Every
business-rule finding carries a plain-language explanation in English, German or French:
what the rule requires, why it typically fires, and how to fix it.

The same server runs hosted at **https://normapi.com/mcp** (Streamable HTTP, OAuth or
API key). This package serves it over stdio, for clients that start servers as a local
process.

## Use

```json
{
  "mcpServers": {
    "normapi": {
      "command": "npx",
      "args": ["-y", "@normapi/mcp"],
      "env": { "NORMAPI_API_KEY": "nk_live_…" }
    }
  }
}
```

`NORMAPI_API_KEY` is needed only to generate invoices. Create a key for free at
<https://normapi.com/en/account/keys>; 50 generated invoices a month are included.

## Tools

| Tool | What it does | Key |
|---|---|---|
| `validate_invoice` | Checks XRechnung, Peppol BIS or any EN 16931 XML (text) or a ZUGFeRD/Factur-X PDF (base64) against the KoSIT rules, with `rules: "france"` against the French rules (FNFE-MPE), or with `rules: "peppol"` or by itself for a Peppol BIS document against OpenPeppol's rules, with `nextRelease` while a new release is pending: verdict, rule set version, every finding with its explanation, and for the French and Peppol rules what they cannot check from the invoice alone | no |
| `parse_invoice` | Reads a received invoice — XRechnung, Peppol BIS or any EN 16931 XML (text) or a ZUGFeRD PDF (base64) — into data: the invoice in the shape `generate_invoice` takes, the totals as the document states them, and every value it did not carry, by path; `validate: true` adds the verdict `validate_invoice` gives without rules (KoSIT's, or OpenPeppol's for Peppol BIS) | no |
| `generate_invoice` | Builds XRechnung UBL/CII or a ZUGFeRD PDF from invoice data, validated before it is returned; `profile: "en16931"` makes an EN 16931 invoice for a business, without Leitweg-ID, contact person and electronic addresses; `profile: "france"` makes a French invoice for a seller established in France, with what only France asks in `invoice.france` (as a PDF, a Factur-X); `profile: "peppol"` makes a Peppol BIS Billing 3.0 invoice for the Peppol network, UBL only, with both electronic addresses on Peppol's scheme list; `pdfLanguage` picks the language of a PDF's page: `de`, `en` or `fr`; a ZUGFeRD PDF is printed on the account's letterhead automatically when it has one (uploaded at normapi.com/konto/briefkopf), and `letterhead: "none"` gives NormAPI's standard layout; `attachments` carries a timesheet or other documents inside the invoice | yes |
| `explain_rule` | Explains a rule code such as BR-DE-15 or BR-FR-10; `rules: "peppol"` for the texts a Peppol BIS verdict carries | no |

Every tool takes `language` (`en`, `de` or `fr`) for its explanations. Left out, ChatGPT's
chat language is used where ChatGPT sends it, otherwise English.

Invoices are processed in memory and never stored. Technical validation, not tax or
legal advice. Documentation: <https://normapi.com/en/docs/mcp>.

## Source

<https://github.com/normapi-com/mcp> carries the source of each released version:
`src/server.ts` defines the four tools, `src/api.ts` the calls they make, `src/stdio.ts`
serves them over stdio. The tools
are developed together with the hosted endpoint, so both always offer the same set.
Issues and pull requests are welcome there.

```sh
pnpm install
pnpm test    # builds dist/stdio.js, then runs the stdio and tool tests
```

## License

MIT
