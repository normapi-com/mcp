import { z } from 'zod'

/**
 * Files a client hands over by link instead of inline. ChatGPT cannot put the
 * bytes of an uploaded PDF into a tool call; for a field its tool descriptor
 * names in `_meta["openai/fileParams"]` it sends a short-lived download URL on
 * its own file host instead, and the tool fetches the file from there.
 *
 * Anyone can call the tools, so the URL is a request this server would make on
 * a stranger's behalf: it is fetched only from OpenAI's file hosts, over HTTPS
 * on the default port, every redirect checked the same way, within the size
 * limit and a time limit.
 */

/** ChatGPT's file object. Its review rejects a schema that does not declare all four properties. */
export const linkedFileSchema = z
  .object({
    download_url: z.string().max(4096).describe('Where the file can be downloaded'),
    file_id: z.string().max(200).describe("The client's id for the file"),
    mime_type: z.string().max(200).exactOptional(),
    file_name: z.string().max(200).exactOptional(),
  })
  .describe('An uploaded file, handed over as a download link')

export type LinkedFile = z.infer<typeof linkedFileSchema>

const MAX_REDIRECTS = 3
const DOWNLOAD_TIMEOUT_MS = 20_000

/**
 * files.oaiusercontent.com, the regional sdmntpr<region>.oaiusercontent.com
 * hosts, and the Azure storage accounts behind them, oaisdmntpr<region>.blob.core.windows.net:
 * on 27 October ChatGPT handed over an upload as a link on
 * oaisdmntprnortheu.blob.core.windows.net. An Azure account name is whatever
 * its creator picks, so that prefix does not prove the file is OpenAI's; it
 * keeps the request on Azure's public blob endpoint, which is what the check is
 * for. Account names are 3 to 24 lowercase letters and digits.
 */
export function isOpenAiFileUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    (url.hostname === 'files.oaiusercontent.com' ||
      /^sdmntpr[a-z0-9-]+\.oaiusercontent\.com$/.test(url.hostname) ||
      /^oaisdmntpr[a-z0-9]{1,14}\.blob\.core\.windows\.net$/.test(url.hostname))
  )
}

/**
 * The file's bytes as {@link documentFrom} would have them — XML as text, a
 * PDF as bytes — or a refusal prefixed `refused:` that the agent can act on.
 */
export async function downloadLinkedFile(
  file: LinkedFile,
  maxBytes: number,
  fetchImpl: typeof fetch,
): Promise<string | Uint8Array> {
  let url: URL
  try {
    url = new URL(file.download_url)
  } catch {
    return 'refused:`file.download_url` is not a URL.'
  }
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isOpenAiFileUrl(url)) {
      // The host only, never the signed query: enough to see a new file host appear.
      console.warn('mcp file link refused', url.hostname)
      return "refused:`file` is fetched only from the client's file hosts (files.oaiusercontent.com and OpenAI's storage). Send the XML as text in `xml` or the PDF base64-encoded in `pdfBase64` instead."
    }
    let response: Response
    try {
      response = await fetchImpl(url, { redirect: 'manual', signal })
    } catch {
      return 'refused:The uploaded file could not be downloaded. Upload it again, or send the XML as text in `xml`.'
    }
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location !== null) {
      await response.body?.cancel()
      try {
        url = new URL(location, url)
      } catch {
        return 'refused:The uploaded file could not be downloaded: its host redirected to an invalid address.'
      }
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      return `refused:The uploaded file could not be downloaded (HTTP ${response.status}); the link may have expired. Upload it again.`
    }
    const bytes = await readAtMost(response, maxBytes)
    if (bytes === null) {
      return `refused:The uploaded file is over the ${maxBytes / (1024 * 1024)} MB limit.`
    }
    return documentOf(bytes)
  }
  return 'refused:The uploaded file could not be downloaded: too many redirects.'
}

/** The body, or null once it passes the limit — counted as it arrives, not by its declared length. */
async function readAtMost(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > maxBytes) {
    await response.body?.cancel()
    return null
  }
  if (response.body === null) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/**
 * A PDF by its %PDF header, XML by its first character. File hosts often say
 * application/octet-stream for both, so the type the link names is not trusted.
 */
function documentOf(bytes: Uint8Array): string | Uint8Array {
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return bytes
  }
  // The decoder drops a byte-order mark.
  const text = new TextDecoder('utf-8').decode(bytes)
  if (text.trimStart().startsWith('<')) {
    return text
  }
  return 'refused:The uploaded file is neither XML nor a PDF. Upload the XRechnung XML or the ZUGFeRD/Factur-X PDF.'
}
