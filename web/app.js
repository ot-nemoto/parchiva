import { buildPdfViewerUrl, postJson, toDownloadFilename } from "./common.js";

const EMPTY_MESSAGE = "登録されているPDFはまだありません。";

const ATTRIBUTE_LABELS = {
  category: "カテゴリ",
  tags: "タグ",
  description: "説明",
  publishedDate: "公開日",
};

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
    showStatus(status, EMPTY_MESSAGE);
    return;
  }

  const onItemRemoved = () => {
    if (list.children.length === 0) {
      showStatus(status, EMPTY_MESSAGE);
    }
  };
  for (const item of items.sort(byCreatedAtDesc)) {
    list.appendChild(renderItem(item, onItemRemoved));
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

function renderItem(item, onRemoved) {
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

  // Kept at the far end of the row (see .item-delete) so it isn't easy to hit
  // by accident next to the links.
  const deleteButton = document.createElement("button");
  deleteButton.type = "button";
  deleteButton.className = "item-delete";
  deleteButton.textContent = "削除";
  actions.appendChild(deleteButton);

  li.appendChild(actions);

  const deleteError = document.createElement("p");
  deleteError.className = "item-error";
  deleteError.hidden = true;
  li.appendChild(deleteError);

  deleteButton.addEventListener("click", () => {
    deleteItem(item, { li, deleteButton, deleteError, onRemoved });
  });

  return li;
}

async function deleteItem(item, { li, deleteButton, deleteError, onRemoved }) {
  const confirmed = window.confirm(
    `「${item.title}」を削除します。この操作は取り消せません。よろしいですか？`,
  );
  if (!confirmed) return;

  deleteButton.disabled = true;
  deleteButton.textContent = "削除中…";
  deleteError.hidden = true;
  try {
    const { ok, status, body } = await postJson("/api/delete-pdf", {
      id: item.id,
    });
    // "no such pdf" (delete-pdf's 404) means it's already gone (e.g. an
    // earlier attempt finished after its response was lost), which is the state
    // we wanted anyway. Any other 404 (a misrouted or not-yet-deployed
    // /api/delete-pdf, an origin error) proves nothing about the PDF, so it
    // must not be shown as deleted.
    const alreadyDeleted = status === 404 && body.message === "no such pdf";
    if (!ok && !alreadyDeleted) {
      throw new Error(body.message || `HTTP ${status}`);
    }
    li.remove();
    onRemoved();
  } catch (error) {
    console.error(error);
    deleteError.textContent = `削除に失敗しました(${error.message})。もう一度お試しください。`;
    deleteError.hidden = false;
    deleteButton.disabled = false;
    deleteButton.textContent = "削除";
  }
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
