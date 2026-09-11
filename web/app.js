const ATTRIBUTE_LABELS = {
  category: "カテゴリ",
  tags: "タグ",
  description: "説明",
  publishedDate: "公開日",
};

// pdf-viewer's ?pdf= loader fetches this URL directly from the browser, not
// from this page's origin, so it needs to be absolute (see
// https://github.com/ot-nemoto/pdf-viewer/pull/76).
const PDF_VIEWER_BASE_URL = "https://ot-nemoto.github.io/pdf-viewer/";

async function main() {
  const list = document.getElementById("list");
  const status = document.getElementById("status");

  let items;
  try {
    const response = await fetch("/manifest.json", { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`manifest.json fetch failed: ${response.status}`);
    }
    const manifest = await response.json();
    if (!Array.isArray(manifest.items)) {
      throw new Error("manifest.json has no items array");
    }
    items = manifest.items.filter((item) => item.status === "confirmed");
  } catch (error) {
    console.error(error);
    showStatus(
      status,
      "一覧の取得に失敗しました。時間をおいて再読み込みしてください。",
    );
    return;
  }

  if (items.length === 0) {
    showStatus(status, "登録されているPDFはまだありません。");
    return;
  }

  for (const item of items.sort(byCreatedAtDesc)) {
    list.appendChild(renderItem(item));
  }
}

function byCreatedAtDesc(a, b) {
  return parsedTimeOrOldest(b.createdAt) - parsedTimeOrOldest(a.createdAt);
}

function parsedTimeOrOldest(dateString) {
  // Date.parse returns NaN for a missing/malformed createdAt; treat that as
  // "oldest" instead of leaving it in an arbitrary sort position.
  const time = Date.parse(dateString);
  return Number.isNaN(time) ? -Infinity : time;
}

function renderItem(item) {
  const li = document.createElement("li");
  li.className = "item";

  const title = document.createElement("h2");
  title.className = "item-title";
  title.textContent = item.title;
  li.appendChild(title);

  li.appendChild(renderAttributes(item));

  const actions = document.createElement("div");
  actions.className = "item-actions";

  const link = document.createElement("a");
  link.className = "item-download";
  link.href = `/${item.key}`;
  link.textContent = "ダウンロード";
  // Without a filename, browsers save using the URL's random S3 key instead
  // of something the visitor can recognize later.
  link.setAttribute("download", toDownloadFilename(item.title));
  actions.appendChild(link);

  const viewerLink = document.createElement("a");
  viewerLink.className = "item-open-viewer";
  viewerLink.href = buildPdfViewerUrl(item.key);
  viewerLink.target = "_blank";
  viewerLink.rel = "noopener noreferrer";
  viewerLink.textContent = "別画面で開く";
  actions.appendChild(viewerLink);

  li.appendChild(actions);

  return li;
}

function buildPdfViewerUrl(key) {
  // `key` (e.g. "objects/abc....pdf") is relative to this page's own origin;
  // pdf-viewer runs on a different origin and needs the full URL to fetch it.
  // document.baseURI (not location.origin) as the resolution base: if this
  // page were ever loaded with an opaque origin (e.g. a sandboxed iframe
  // without allow-same-origin), location.origin serializes to the literal
  // string "null", which new URL() can't parse as a base and throws -
  // baseURI still resolves to a real URL in that case.
  const absolutePdfUrl = new URL(`/${key}`, document.baseURI).href;
  const viewerUrl = new URL(PDF_VIEWER_BASE_URL);
  viewerUrl.searchParams.set("pdf", absolutePdfUrl);
  return viewerUrl.href;
}

function toDownloadFilename(title) {
  // Strip characters that are unsafe (or reserved) in file names across
  // common OSes, and collapse the rest so a downloaded file always ends up
  // with a sane, recognizable name.
  const sanitized = title
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${sanitized || "document"}.pdf`;
}

function renderAttributes(item) {
  const dl = document.createElement("dl");
  dl.className = "item-attributes";

  // createdAt is set unconditionally by issue-upload-url (see
  // lambda/issue-upload-url/index.ts), unlike the optional attributes below,
  // so every item always shows a registration date regardless of what the
  // uploader specified.
  appendAttributeRow(dl, "登録日", formatDate(item.createdAt));

  const attributes = item.attributes ?? {};
  const entries = Object.entries(ATTRIBUTE_LABELS).filter(
    ([key]) =>
      attributes[key] !== undefined &&
      attributes[key] !== null &&
      attributes[key] !== "",
  );
  for (const [key, label] of entries) {
    appendAttributeRow(dl, label, formatAttributeValue(attributes[key]));
  }

  return dl;
}

function appendAttributeRow(dl, label, value) {
  const dt = document.createElement("dt");
  dt.textContent = label;
  dl.appendChild(dt);

  const dd = document.createElement("dd");
  dd.textContent = value;
  dl.appendChild(dd);
}

function formatDate(isoString) {
  // manifest.json is hand-editable (see README "登録済みのタイトル・属性を
  // 修正したい"), so createdAt isn't guaranteed well-formed here the way it
  // is right after issue-upload-url writes it - same reasoning as
  // parsedTimeOrOldest above and cleanup-pending's staleness check.
  if (Number.isNaN(Date.parse(isoString))) {
    return "不明";
  }
  // A valid ISO 8601 string's first 10 characters are always "YYYY-MM-DD" -
  // matching the plain date format publishedDate is entered in, and avoiding
  // a timezone-shifted calendar date near midnight that
  // toLocaleDateString() could introduce.
  return isoString.slice(0, 10);
}

function formatAttributeValue(value) {
  if (Array.isArray(value)) {
    return value.join(", ");
  }
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  // A non-primitive, non-array value (e.g. an unexpectedly nested object)
  // would otherwise render as the unhelpful literal "[object Object]".
  return JSON.stringify(value);
}

function showStatus(statusEl, message) {
  statusEl.textContent = message;
  statusEl.hidden = false;
}

main();
