import {
  buildPdfViewerUrl,
  isNoSuchPdf,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  postJson,
  redirectToLogin,
  setUpLogoutButton,
  toDownloadFilename,
} from "./common.js";
import { createTagInput } from "./tag-input.js";

const EMPTY_MESSAGE = "登録されているPDFはまだありません。";

const ATTRIBUTE_LABELS = {
  category: "カテゴリ",
  tags: "タグ",
  description: "説明",
  publishedDate: "公開日",
};

/** Fetches manifest.json and returns its raw items array (any status) - callers filter as needed. */
async function fetchManifestItems() {
  const response = await fetch("/manifest.json", { cache: "no-store" });
  if (response.status === 401) {
    // Reachable when the browser shows its cached copy of this page.
    redirectToLogin();
  }
  if (!response.ok) {
    throw new Error(`manifest.json fetch failed: ${response.status}`);
  }
  const manifest = await response.json();
  if (!Array.isArray(manifest.items)) {
    throw new Error("manifest.json has no items array");
  }
  return manifest.items;
}

async function main() {
  setUpLogoutButton();

  const list = document.getElementById("list");
  const status = document.getElementById("status");

  let items;
  try {
    items = (await fetchManifestItems()).filter(
      (item) => item.status === "confirmed",
    );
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

function renderItem(
  item,
  onRemoved,
  { bustThumbnail = false, awaitingReload = false } = {},
) {
  const li = document.createElement("li");
  li.className = "item";

  // Always present (unlike the original decision 7 of docs/pdf-thumbnail-
  // design.md, which only added this column when a thumbnail existed): the
  // generate/reload button (below) needs a place to live even for an entry
  // that has no thumbnail yet, per docs/thumbnail-regenerate-design.md
  // decision 6.
  const thumbnailColumn = document.createElement("div");
  thumbnailColumn.className = "item-thumbnail-column";
  const thumbnailSlot = document.createElement("div");
  thumbnailSlot.className = "item-thumbnail-slot";
  if (item.thumbnailKey) {
    thumbnailSlot.appendChild(
      renderThumbnail(item.thumbnailKey, { bust: bustThumbnail }),
    );
  }
  // Set by reloadThumbnail when a check found no thumbnailKey yet (only
  // detectable for a first-time generation - see reloadThumbnail for why a
  // regenerate of an existing one can't be detected the same way).
  if (awaitingReload) {
    markGenerating(thumbnailSlot);
  }
  thumbnailColumn.appendChild(thumbnailSlot);

  // Independent of editing/saving (see docs/thumbnail-regenerate-design.md
  // decision 6): a standalone action here, like delete, rather than living
  // inside the edit form - it fires immediately and isn't undone by
  // "キャンセル", which placing it next to save/cancel would have implied.
  // Placed under the thumbnail (not in .item-actions) so it reads as acting
  // on the image right above it, whether or not one exists yet.
  const regenerateButton = document.createElement("button");
  regenerateButton.type = "button";
  regenerateButton.className = "regenerate-thumbnail-btn";
  if (awaitingReload) {
    regenerateButton.textContent = "リロード";
    regenerateButton.dataset.mode = "reload";
  } else {
    regenerateButton.textContent = "生成";
  }
  thumbnailColumn.appendChild(regenerateButton);
  li.appendChild(thumbnailColumn);

  // Everything else lives in one wrapper: .item becomes a flex row of the
  // thumbnail column + body.
  const body = document.createElement("div");
  body.className = "item-body";
  li.appendChild(body);

  const title = document.createElement("h2");
  title.className = "item-title";
  title.textContent = item.title;
  body.appendChild(title);

  body.appendChild(renderAttributes(item));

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

  const editButton = document.createElement("button");
  editButton.type = "button";
  editButton.className = "item-edit";
  editButton.textContent = "編集";
  actions.appendChild(editButton);

  // Kept at the far end of the row (see .item-delete) so it isn't easy to hit
  // by accident next to the links.
  const deleteButton = document.createElement("button");
  deleteButton.type = "button";
  deleteButton.className = "item-delete";
  deleteButton.textContent = "削除";
  actions.appendChild(deleteButton);

  body.appendChild(actions);

  const deleteError = document.createElement("p");
  deleteError.className = "item-error";
  deleteError.hidden = true;
  body.appendChild(deleteError);

  const regenerateNotice = document.createElement("p");
  regenerateNotice.hidden = true;
  body.appendChild(regenerateNotice);

  editButton.addEventListener("click", () => {
    li.replaceWith(renderEditForm(item, onRemoved));
  });
  regenerateButton.addEventListener("click", () => {
    const args = {
      li,
      editButton,
      deleteButton,
      regenerateButton,
      regenerateNotice,
      thumbnailSlot,
      onRemoved,
    };
    if (regenerateButton.dataset.mode === "reload") {
      reloadThumbnail(item, args);
    } else {
      regenerateThumbnail(item, args);
    }
  });
  deleteButton.addEventListener("click", () => {
    deleteItem(item, {
      li,
      editButton,
      deleteButton,
      regenerateButton,
      deleteError,
      onRemoved,
    });
  });

  return li;
}

function renderThumbnail(thumbnailKey, { bust = false } = {}) {
  const img = document.createElement("img");
  img.className = "item-thumbnail";
  // A cache-busting query string only matters when checking after a
  // regenerate (see reloadThumbnail): the S3 key never changes, so without
  // this the browser's own HTTP cache can keep showing the old image even
  // after CloudFront's invalidation has taken effect.
  img.src = bust ? `/${thumbnailKey}?t=${Date.now()}` : `/${thumbnailKey}`;
  img.loading = "lazy";
  img.alt = "";
  // A thumbnailKey can point at an object that's missing or corrupt (see
  // "画像の読み込み失敗時" in decision 7 of docs/pdf-thumbnail-design.md) -
  // without this, a failed load would show the browser's broken-image icon.
  // Removing the element falls back to the same layout as no thumbnail.
  img.addEventListener("error", () => img.remove());
  return img;
}

async function deleteItem(
  item,
  { li, editButton, deleteButton, regenerateButton, deleteError, onRemoved },
) {
  const confirmed = window.confirm(
    `「${item.title}」を削除します。この操作は取り消せません。よろしいですか？`,
  );
  if (!confirmed) return;

  // Editing or regenerating meanwhile would swap/leave this row in a state
  // this request doesn't expect, leaving it to update a detached node (a
  // success wouldn't remove the visible row, and a failure's message would
  // be invisible).
  editButton.disabled = true;
  deleteButton.disabled = true;
  regenerateButton.disabled = true;
  deleteButton.textContent = "削除中…";
  deleteError.hidden = true;
  try {
    const { ok, status, body } = await postJson("/api/delete-pdf", {
      id: item.id,
    });
    // "no such pdf" means it's already gone (e.g. an earlier attempt finished
    // after its response was lost), which is the state we wanted anyway.
    if (!ok && !isNoSuchPdf(status, body)) {
      throw new Error(body.message || `HTTP ${status}`);
    }
    li.remove();
    onRemoved();
  } catch (error) {
    console.error(error);
    deleteError.textContent = `削除に失敗しました(${error.message})。もう一度お試しください。`;
    deleteError.hidden = false;
    editButton.disabled = false;
    deleteButton.disabled = false;
    regenerateButton.disabled = false;
    deleteButton.textContent = "削除";
  }
}

// Independent of editing/saving/deleting (see docs/thumbnail-regenerate-
// design.md decision 6): fires immediately, doesn't touch title/tags/
// description, and generation itself is asynchronous, so this only reports
// whether the request was accepted.
async function regenerateThumbnail(
  item,
  {
    li,
    editButton,
    deleteButton,
    regenerateButton,
    regenerateNotice,
    thumbnailSlot,
    onRemoved,
  },
) {
  // Editing or deleting meanwhile would swap/remove this row, leaving this
  // request to update a detached node - same class of bug deleteItem's own
  // disabling above guards against.
  editButton.disabled = true;
  deleteButton.disabled = true;
  regenerateButton.disabled = true;
  regenerateButton.textContent = "リクエスト中…";
  regenerateNotice.hidden = true;
  try {
    const { ok, status, body } = await postJson("/api/update-metadata", {
      id: item.id,
      regenerateThumbnail: true,
    });
    if (isNoSuchPdf(status, body)) {
      li.remove();
      onRemoved();
      return;
    }
    if (!ok) {
      throw new Error(body.message || `HTTP ${status}`);
    }
    regenerateNotice.className = "item-notice";
    regenerateNotice.textContent =
      "リクエストしました。数秒〜数十秒後に「リロード」で確認できます。";
    regenerateNotice.hidden = false;
    // Visually marks the thumbnail as being (re)generated, until the next
    // reload click looks again - see markGenerating below.
    markGenerating(thumbnailSlot);
    // Swap into "reload" mode (see reloadThumbnail below) instead of
    // resetting back to this same label - a further click should check
    // whether it's done, not ask again.
    regenerateButton.textContent = "リロード";
    regenerateButton.dataset.mode = "reload";
    editButton.disabled = false;
    deleteButton.disabled = false;
    regenerateButton.disabled = false;
    return;
  } catch (error) {
    console.error(error);
    regenerateNotice.className = "item-error";
    regenerateNotice.textContent = `生成のリクエストに失敗しました(${error.message})。もう一度お試しください。`;
    regenerateNotice.hidden = false;
  }
  editButton.disabled = false;
  deleteButton.disabled = false;
  regenerateButton.disabled = false;
  regenerateButton.textContent = "生成";
}

// Dims the current thumbnail (or, if there isn't one yet, the empty slot)
// and overlays a "生成中…" label, so a click on "生成" gives some visible
// feedback beyond the button's own label change. Purely a "you asked and
// haven't checked yet" indicator, not a report of actual backend progress
// (which this UI has no way to observe) - it's cleared by re-rendering the
// row (reloadThumbnail), not by a timer or a completion signal.
function markGenerating(thumbnailSlot) {
  thumbnailSlot.classList.add("generating");
  const label = document.createElement("div");
  label.className = "item-thumbnail-generating-label";
  label.textContent = "生成中…";
  thumbnailSlot.appendChild(label);
}

// Re-fetches just this entry (not the whole page) after a regenerate request
// and re-renders its row from the fresh data, so a visitor can check without
// losing their scroll position or re-fetching every other PDF's thumbnail.
//
// Whether to go back to "生成" or stay at "リロード" is decided from
// `thumbnailKey`'s presence: reliable for a first-time generation (it starts
// unset and is only written once generate-thumbnail succeeds), but NOT for
// regenerating an entry that already had one - the key never changes (docs/
// thumbnail-regenerate-design.md decision 4), so `thumbnailKey` is already
// present before the new image is actually ready, and there's no version/
// timestamp in manifest.json to tell old from new. For that case this will
// switch back to "生成" right away even if generation is still in progress;
// pressing "生成" again is still harmless (just re-requests it).
async function reloadThumbnail(
  item,
  {
    li,
    editButton,
    deleteButton,
    regenerateButton,
    regenerateNotice,
    onRemoved,
  },
) {
  editButton.disabled = true;
  deleteButton.disabled = true;
  regenerateButton.disabled = true;
  regenerateButton.textContent = "確認中…";
  regenerateNotice.hidden = true;
  try {
    const items = await fetchManifestItems();
    const fresh = items.find(
      (candidate) =>
        candidate.id === item.id && candidate.status === "confirmed",
    );
    if (!fresh) {
      // Deleted elsewhere in the meantime.
      li.remove();
      onRemoved();
      return;
    }
    li.replaceWith(
      renderItem(fresh, onRemoved, {
        bustThumbnail: true,
        awaitingReload: !fresh.thumbnailKey,
      }),
    );
  } catch (error) {
    console.error(error);
    regenerateNotice.className = "item-error";
    regenerateNotice.textContent = `確認に失敗しました(${error.message})。もう一度お試しください。`;
    regenerateNotice.hidden = false;
    editButton.disabled = false;
    deleteButton.disabled = false;
    regenerateButton.disabled = false;
    regenerateButton.textContent = "リロード";
  }
}

function tagsOf(item) {
  const tags = item.attributes?.tags;
  return Array.isArray(tags)
    ? tags.filter((tag) => typeof tag === "string")
    : [];
}

function descriptionOf(item) {
  const description = item.attributes?.description;
  return typeof description === "string" ? description : "";
}

function sameTags(a, b) {
  return a.length === b.length && a.every((tag, i) => tag === b[i]);
}

// The item with the values update-metadata reports as stored. Only the keys it
// manages change; every other attribute (category, publishedDate, ...) stays.
function withUpdatedMetadata(item, result) {
  const attributes = { ...(item.attributes ?? {}) };
  if (result.tags.length > 0) {
    attributes.tags = result.tags;
  } else {
    delete attributes.tags;
  }
  if (result.description !== "") {
    attributes.description = result.description;
  } else {
    delete attributes.description;
  }
  return { ...item, title: result.title, attributes };
}

function createField(
  labelText,
  control,
  { required = false, forId = control.id } = {},
) {
  const field = document.createElement("div");
  field.className = "field";
  const label = document.createElement("label");
  label.textContent = labelText;
  if (required) label.className = "required";
  label.htmlFor = forId;
  field.appendChild(label);
  field.appendChild(control);
  return field;
}

// Replaces the item's row with an inline form for its title, tags and
// description. Only fields that were actually changed are sent, so an entry
// whose other fields are (say) over the current limits can still have just its
// title fixed. On success the whole row is re-rendered from the updated item,
// so everything derived from the title (heading, download file name, delete
// confirmation) is refreshed too.
function renderEditForm(item, onRemoved) {
  const current = {
    title: item.title,
    tags: tagsOf(item),
    description: descriptionOf(item),
  };
  const li = document.createElement("li");
  li.className = "item item-editing";
  const form = document.createElement("form");
  form.className = "edit-form";
  li.appendChild(form);

  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.id = `edit-title-${item.id}`;
  titleInput.maxLength = MAX_TITLE_LENGTH;
  titleInput.value = current.title;
  form.appendChild(createField("タイトル", titleInput, { required: true }));

  const tagBox = document.createElement("div");
  tagBox.className = "tag-input";
  const tagField = document.createElement("input");
  tagField.type = "text";
  tagField.id = `edit-tags-${item.id}`;
  tagField.placeholder = "タグを入力してEnter";
  tagBox.appendChild(tagField);
  form.appendChild(createField("タグ", tagBox, { forId: tagField.id }));
  const tagInput = createTagInput(tagField, current.tags);

  const descriptionInput = document.createElement("textarea");
  descriptionInput.id = `edit-description-${item.id}`;
  descriptionInput.maxLength = MAX_DESCRIPTION_LENGTH;
  descriptionInput.value = current.description;
  form.appendChild(createField("説明", descriptionInput));

  const actions = document.createElement("div");
  actions.className = "form-actions";
  const saveButton = document.createElement("button");
  saveButton.type = "submit";
  saveButton.className = "submit-btn";
  saveButton.textContent = "保存";
  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.className = "cancel-btn";
  cancelButton.textContent = "キャンセル";
  actions.append(saveButton, cancelButton);
  form.appendChild(actions);

  const error = document.createElement("p");
  error.className = "item-error";
  error.hidden = true;
  form.appendChild(error);

  const showError = (message) => {
    error.textContent = message;
    error.hidden = false;
  };
  const setBusy = (busy) => {
    titleInput.disabled = busy;
    descriptionInput.disabled = busy;
    tagInput.setDisabled(busy);
    saveButton.disabled = busy;
    cancelButton.disabled = busy;
    saveButton.textContent = busy ? "保存中…" : "保存";
  };

  cancelButton.addEventListener("click", () => {
    li.replaceWith(renderItem(item, onRemoved));
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.hidden = true;

    const title = titleInput.value.trim();
    if (title === "") {
      showError("タイトルは必須です。");
      return;
    }
    // A tag typed but not yet confirmed with Enter would otherwise be dropped
    // silently; if it can't be added (the tag limit), the hint is shown instead.
    if (!tagInput.commitPending()) return;
    const tags = tagInput.getTags();
    const description = descriptionInput.value.trim();

    const changes = {};
    if (title !== current.title) changes.title = title;
    if (!sameTags(tags, current.tags)) changes.tags = tags;
    if (description !== current.description) changes.description = description;
    if (Object.keys(changes).length === 0) {
      li.replaceWith(renderItem(item, onRemoved));
      return;
    }

    setBusy(true);
    try {
      const { ok, status, body } = await postJson("/api/update-metadata", {
        id: item.id,
        ...changes,
      });
      if (isNoSuchPdf(status, body)) {
        // Deleted elsewhere in the meantime.
        li.remove();
        onRemoved();
        return;
      }
      if (!ok) {
        throw new Error(body.message || `HTTP ${status}`);
      }
      li.replaceWith(renderItem(withUpdatedMetadata(item, body), onRemoved));
    } catch (caught) {
      console.error(caught);
      showError(
        `保存に失敗しました(${caught.message})。もう一度お試しください。`,
      );
      setBusy(false);
    }
  });

  return li;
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
