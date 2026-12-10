const ALLOWED_HOSTS = new Set([
  "nuwebkit.models.numerus.app",
  "my-xtndproxy.nuwebkit-xtnd.workers.dev"
]);
const SEARCH_SOURCES = [
  "https://nuwebkit.models.numerus.app/common/api/reference.md",
  "https://nuwebkit.models.numerus.app/common/doc/reference.md",
  "https://nuwebkit.models.numerus.app/common/models/reference.md"
];
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_DOCUMENT_CHARS = 24000;
const MAX_REDIRECTS = 3;
const STOP_WORDS = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "can", "does", "for", "from",
  "how", "in", "is", "it", "of", "on", "or", "the", "to", "what", "when", "where", "with"]);

class DocumentError extends Error {}

function isNetLogoModel(url) {
  return url.hostname === "www.netlogoweb.org"
    && url.pathname.startsWith("/assets/modelslib/")
    && url.pathname.toLowerCase().endsWith(".nlogox");
}

function allowedUrl(value, base) {
  let url;
  try {
    url = new URL(value, base);
  } catch {
    throw new DocumentError("Invalid documentation URL.");
  }
  if (url.protocol !== "https:" || !(ALLOWED_HOSTS.has(url.hostname) || isNetLogoModel(url)) || url.port
      || url.username || url.password) {
    throw new DocumentError("Documentation URL is not on an allowed HTTPS host.");
  }
  url.hash = "";
  return url;
}

async function loadDocument(value, fetchImpl) {
  let url = allowedUrl(value);
  const signal = AbortSignal.timeout(15000);
  for (let redirects = 0; ; redirects += 1) {
    let response;
    try {
      response = await fetchImpl(url.href, { method: "GET", redirect: "manual", signal });
    } catch (error) {
      throw new DocumentError(`Document request failed: ${error.message}`);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new DocumentError("Document redirect has no location.");
      if (redirects >= MAX_REDIRECTS) throw new DocumentError("Document redirect limit exceeded.");
      await response.body?.cancel();
      url = allowedUrl(location, url);
      continue;
    }
    if (!response.ok) throw new DocumentError(`Document request failed with HTTP ${response.status}.`);
    const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const netLogoOctetStream = isNetLogoModel(url) && type === "application/octet-stream";
    if (!netLogoOctetStream && !type.startsWith("text/") && !["application/json", "application/javascript", "application/xml"].includes(type)) {
      throw new DocumentError(`Unsupported document content type: ${type || "missing"}.`);
    }
    const length = response.headers.get("content-length");
    if (length && Number(length) > MAX_DOCUMENT_BYTES) throw new DocumentError("Document exceeds the size limit.");
    const reader = response.body?.getReader();
    if (!reader) {
      if (netLogoOctetStream) throw new DocumentError("NetLogo model is not valid XML text.");
      return { url: url.href, content: "" };
    }
    const decoder = new TextDecoder("utf-8", { fatal: netLogoOctetStream });
    let content = "";
    let bytes = 0;
    try {
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        bytes += chunk.byteLength;
        if (bytes > MAX_DOCUMENT_BYTES) {
          await reader.cancel();
          throw new DocumentError("Document exceeds the size limit.");
        }
        content += decoder.decode(chunk, { stream: true });
      }
      content += decoder.decode();
      if (netLogoOctetStream && (!/^\s*(?:<\?xml\s[^?]*\?>\s*)?<model(?:\s|>)/.test(content) || content.includes("\0"))) {
        throw new DocumentError("NetLogo model is not valid XML text.");
      }
    } catch (error) {
      if (error instanceof DocumentError) throw error;
      throw new DocumentError(`Document read failed: ${error.message}`);
    } finally {
      reader.releaseLock();
    }
    return { url: url.href, content };
  }
}

async function cachedDocument(url, fetchImpl, cache) {
  if (!cache.has(url)) {
    cache.set(url, loadDocument(url, fetchImpl).catch((error) => {
      if (error instanceof DocumentError) throw new DocumentError(`${error.message} (${url})`);
      throw error;
    }));
  }
  return cache.get(url);
}

async function fetchDocument(args, fetchImpl, cache) {
  const offset = args.offset === undefined ? 0 : args.offset;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new DocumentError("offset must be a non-negative integer.");
  }
  const document = await cachedDocument(args.url, fetchImpl, cache);
  if (offset > document.content.length) throw new DocumentError("offset is beyond the end of the document.");
  const content = document.content.slice(offset, offset + MAX_DOCUMENT_CHARS);
  const nextOffset = offset + content.length;
  const truncated = nextOffset < document.content.length;
  return { url: document.url, offset, content, truncated, nextOffset: truncated ? nextOffset : null };
}

async function searchDocs(query, fetchImpl, cache) {
  if (query.length > 512) throw new DocumentError("Search query exceeds 512 characters.");
  const terms = [...new Set((query.toLowerCase().match(/[a-z0-9_]+/g) || [])
    .filter((term) => !STOP_WORDS.has(term)))];
  if (!terms.length) throw new DocumentError("Search query must contain a searchable term.");
  const documents = await Promise.all(SEARCH_SOURCES.map((url) => cachedDocument(url, fetchImpl, cache)));
  const matches = [];
  for (const document of documents) {
    for (let start = 0; start < document.content.length; start += 1000) {
      const chunk = document.content.slice(start, start + 1200);
      const lower = chunk.toLowerCase();
      const positions = terms.map((term) => lower.indexOf(term)).filter((position) => position >= 0);
      if (!positions.length) continue;
      let best;
      for (const position of positions) {
        const offset = start + Math.max(0, position - 150);
        const excerpt = document.content.slice(offset, offset + 600);
        const excerptLower = excerpt.toLowerCase();
        const score = terms.filter((term) => excerptLower.includes(term)).length;
        if (!best || score > best.score) best = { url: document.url, offset, excerpt, score };
      }
      matches.push(best);
    }
  }
  matches.sort((a, b) => b.score - a.score);
  const selected = [];
  for (const match of matches) {
    if (selected.some((item) => item.url === match.url && Math.abs(item.offset - match.offset) < 500)) continue;
    selected.push(match);
    if (selected.length === 5) break;
  }
  return { query, matches: selected.map(({ score, ...match }) => match) };
}

async function executeDocumentTool(name, args, fetchImpl, cache) {
  const argument = name === "fetch_document" ? "url" : name === "search_docs" ? "query" : null;
  if (!argument) throw new Error(`Unknown tool requested: ${name}`);
  if (!args || typeof args !== "object" || Array.isArray(args)
      || typeof args[argument] !== "string" || !args[argument].trim()) {
    throw new Error(`Invalid arguments for ${name}: ${argument} must be a non-empty string.`);
  }
  try {
    return name === "fetch_document"
      ? await fetchDocument(args, fetchImpl, cache)
      : await searchDocs(args.query, fetchImpl, cache);
  } catch (error) {
    if (error instanceof DocumentError) return { error: error.message };
    throw error;
  }
}

export { executeDocumentTool };
