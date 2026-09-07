const ATTRIBUTE_LABELS = {
  category: "カテゴリ",
  tags: "タグ",
  description: "説明",
  publishedDate: "公開日",
};

async function main() {
  const list = document.getElementById("list");
  const status = document.getElementById("status");

  let manifest;
  try {
    const response = await fetch("/manifest.json", { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`manifest.json fetch failed: ${response.status}`);
    }
    manifest = await response.json();
  } catch (error) {
    console.error(error);
    showStatus(
      status,
      "一覧の取得に失敗しました。時間をおいて再読み込みしてください。",
    );
    return;
  }

  const items = manifest.items.filter((item) => item.status === "confirmed");

  if (items.length === 0) {
    showStatus(status, "登録されているPDFはまだありません。");
    return;
  }

  for (const item of items.sort(byCreatedAtDesc)) {
    list.appendChild(renderItem(item));
  }
}

function byCreatedAtDesc(a, b) {
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

function renderItem(item) {
  const li = document.createElement("li");
  li.className = "item";

  const title = document.createElement("h2");
  title.className = "item-title";
  title.textContent = item.title;
  li.appendChild(title);

  const attributesList = renderAttributes(item.attributes ?? {});
  if (attributesList) {
    li.appendChild(attributesList);
  }

  const link = document.createElement("a");
  link.className = "item-download";
  link.href = `/${item.key}`;
  link.textContent = "ダウンロード";
  link.setAttribute("download", "");
  li.appendChild(link);

  return li;
}

function renderAttributes(attributes) {
  const entries = Object.entries(ATTRIBUTE_LABELS).filter(
    ([key]) =>
      attributes[key] !== undefined &&
      attributes[key] !== null &&
      attributes[key] !== "",
  );
  if (entries.length === 0) {
    return null;
  }

  const dl = document.createElement("dl");
  dl.className = "item-attributes";
  for (const [key, label] of entries) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    dl.appendChild(dt);

    const dd = document.createElement("dd");
    dd.textContent = formatAttributeValue(attributes[key]);
    dl.appendChild(dd);
  }
  return dl;
}

function formatAttributeValue(value) {
  if (Array.isArray(value)) {
    return value.join(", ");
  }
  return String(value);
}

function showStatus(statusEl, message) {
  statusEl.textContent = message;
  statusEl.hidden = false;
}

main();
