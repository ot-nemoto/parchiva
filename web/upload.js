import { buildPdfViewerUrl, toDownloadFilename } from "./common.js";

// Matches scripts/upload.sh's POLL_ATTEMPTS/POLL_INTERVAL_SECONDS (see
// docs/upload-script-design.md) so the browser and CLI give confirmed/pending
// roughly the same amount of time to show up before giving up on polling.
const POLL_ATTEMPTS = 30;
const POLL_INTERVAL_MS = 1000;

const fileInput = document.getElementById("file");
const fileDrop = document.getElementById("fileDrop");
const fileDropLabel = document.getElementById("filenameLabel");
const titleInput = document.getElementById("title");
const descriptionInput = document.getElementById("description");
const form = document.getElementById("uploadForm");
const submitBtn = document.getElementById("submitBtn");
const statusPanel = document.getElementById("statusPanel");
const resultArea = document.getElementById("resultArea");
const progressTrack = document.getElementById("progressTrack");
const progressFill = document.getElementById("progressFill");
const tagInputWrap = document.getElementById("tagInput");
const tagInputField = document.getElementById("tagInputField");

let tags = [];

// Called both while a submission is in flight and after a successful one
// (which leaves the form disabled - see the submit handler below): the
// upload already captured file/title/tags by value, so editing these
// wouldn't change what's being/was uploaded, only misleadingly suggest it
// would. resetForm() is what re-enables everything again.
function setFieldsDisabled(disabled) {
  for (const el of [fileInput, titleInput, tagInputField, descriptionInput]) {
    el.disabled = disabled;
  }
  fileDrop.classList.toggle("disabled", disabled);
  submitBtn.disabled = disabled;
}

fileInput.addEventListener("change", () => {
  const file = fileInput.files[0];
  fileDropLabel.textContent = file ? file.name : "PDFファイルを選択…";
  fileDropLabel.classList.toggle("chosen", Boolean(file));
});

function renderTags() {
  tagInputWrap.querySelectorAll(".tag-chip").forEach((el) => {
    el.remove();
  });
  tags.forEach((tag, i) => {
    const chip = document.createElement("span");
    chip.className = "tag-chip";
    chip.textContent = tag;

    const remove = document.createElement("button");
    remove.type = "button";
    remove.setAttribute("aria-label", `${tag}を削除`);
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      tags.splice(i, 1);
      renderTags();
    });
    chip.appendChild(remove);

    tagInputWrap.insertBefore(chip, tagInputField);
  });
}

tagInputField.addEventListener("keydown", (e) => {
  // isComposing is true while an IME conversion (e.g. Japanese romaji->kanji)
  // is in progress; the Enter that confirms the conversion must not also
  // commit the tag, or IME input becomes unusable here.
  if (e.isComposing) return;
  if (e.key === "Enter" || e.key === ",") {
    e.preventDefault();
    const value = tagInputField.value.trim();
    if (value && !tags.includes(value)) {
      tags.push(value);
      renderTags();
    }
    tagInputField.value = "";
  } else if (
    e.key === "Backspace" &&
    tagInputField.value === "" &&
    tags.length
  ) {
    tags.pop();
    renderTags();
  }
});

function setStep(name, state) {
  const el = document.querySelector(`.step[data-step="${name}"]`);
  el.classList.remove("active", "done", "error");
  if (state) el.classList.add(state);
}

function resetStatusPanel() {
  for (const el of document.querySelectorAll(".step")) {
    el.classList.remove("active", "done", "error");
  }
  progressTrack.hidden = true;
  progressFill.style.width = "0%";
  resultArea.innerHTML = "";
}

function buildAttributes() {
  const attributes = {};
  if (tags.length > 0) attributes.tags = tags;
  const description = descriptionInput.value.trim();
  if (description) attributes.description = description;
  return attributes;
}

// CloudFront's Origin Access Control signs this request with SigV4 before
// forwarding it to issue-upload-url's Function URL, and Lambda's AWS_IAM auth
// verifies that signature - which requires the payload hash to be signed
// (Lambda rejects UNSIGNED-PAYLOAD). CloudFront only signs the hash actually
// present in this header; it doesn't compute it from the body itself. See
// https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html
// ("If you use PUT or POST methods with your Lambda function URL...").
async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function issueUploadUrl(title, attributes) {
  const requestBody = JSON.stringify({ title, attributes });
  const response = await fetch("/api/upload-url", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-amz-content-sha256": await sha256Hex(requestBody),
    },
    body: requestBody,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      body.message ||
        `アップロードURLの発行に失敗しました(HTTP ${response.status})`,
    );
  }
  return body;
}

// How long to wait without any upload-progress event before treating the
// connection as stalled (e.g. Wi-Fi drop, a proxy silently holding the
// socket open). This resets on every progress event, so it does not limit
// the upload's total duration - only genuinely stuck transfers (which would
// otherwise leave neither "load" nor "error" firing, hanging the UI forever
// with no retry) get cut off.
const STALL_TIMEOUT_MS = 60_000;

function putFile(uploadUrl, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl);
    xhr.setRequestHeader("Content-Type", "application/pdf");

    let stallTimer;
    const armStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => xhr.abort(), STALL_TIMEOUT_MS);
    };
    armStallTimer();

    xhr.upload.addEventListener("progress", (e) => {
      armStallTimer();
      if (e.lengthComputable && e.total > 0) {
        onProgress((e.loaded / e.total) * 100);
      }
    });
    xhr.addEventListener("load", () => {
      clearTimeout(stallTimer);
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(`アップロードに失敗しました(HTTP ${xhr.status})`));
      }
    });
    xhr.addEventListener("error", () => {
      clearTimeout(stallTimer);
      reject(new Error("アップロードに失敗しました(接続エラー)"));
    });
    xhr.addEventListener("abort", () => {
      clearTimeout(stallTimer);
      reject(
        new Error(
          "アップロードがタイムアウトしました(通信が停止した可能性があります)",
        ),
      );
    });
    xhr.send(file);
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollConfirmed(id) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    try {
      const response = await fetch("/manifest.json", { cache: "no-store" });
      if (response.ok) {
        const manifest = await response.json();
        const item = (manifest.items ?? []).find((i) => i.id === id);
        if (item && item.status === "confirmed") return true;
      }
    } catch {
      // Transient fetch failure while polling isn't fatal - the upload
      // itself already succeeded; keep retrying until POLL_ATTEMPTS runs out.
    }
    await wait(POLL_INTERVAL_MS);
  }
  return false;
}

function renderResult({ title, key, confirmed }) {
  const note = confirmed
    ? ""
    : "<p>反映待ちの可能性があります。しばらくしてから一覧をご確認ください。</p>";
  resultArea.innerHTML = `
    <div class="result-card success">
      <p class="result-title">アップロード完了</p>
      <p>「${escapeHtml(title)}」を登録しました</p>
      ${note}
      <div class="result-actions">
        <a href="/${key}" download="${escapeHtml(toDownloadFilename(title))}">ダウンロード</a>
        <a href="${buildPdfViewerUrl(key)}" target="_blank" rel="noopener noreferrer">別画面で開く</a>
        <button type="button" class="retry-btn" id="retryBtn">別のPDFをアップロード</button>
      </div>
    </div>`;
  document.getElementById("retryBtn").addEventListener("click", resetForm);
}

function renderError(step, message) {
  setStep(step, "error");
  resultArea.innerHTML = `
    <div class="result-card error">
      <p class="result-title">アップロードに失敗しました</p>
      <p>${escapeHtml(message)}</p>
      <div class="result-actions">
        <button type="button" class="retry-btn" id="retryBtn">やり直す</button>
      </div>
    </div>`;
  document.getElementById("retryBtn").addEventListener("click", resetForm);
}

function resetForm() {
  form.reset();
  fileDropLabel.textContent = "PDFファイルを選択…";
  fileDropLabel.classList.remove("chosen");
  tags = [];
  renderTags();
  statusPanel.hidden = true;
  setFieldsDisabled(false);
}

function escapeHtml(value) {
  const div = document.createElement("div");
  div.textContent = value;
  return div.innerHTML;
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const file = fileInput.files[0];
  const title = titleInput.value.trim();
  if (!file || !title) {
    window.alert("ファイルとタイトルは必須です。");
    return;
  }

  statusPanel.hidden = false;
  resetStatusPanel();
  setFieldsDisabled(true);

  try {
    setStep("issue", "active");
    const { id, key, uploadUrl } = await issueUploadUrl(
      title,
      buildAttributes(),
    );
    setStep("issue", "done");

    setStep("put", "active");
    progressTrack.hidden = false;
    await putFile(uploadUrl, file, (percent) => {
      progressFill.style.width = `${percent}%`;
    });
    setStep("put", "done");

    setStep("confirm", "active");
    const confirmed = await pollConfirmed(id);
    // Only show the step as done when it actually confirmed - marking it
    // done unconditionally would show a green checkmark right next to
    // renderResult()'s "反映待ちの可能性があります" note on a poll timeout,
    // contradicting itself. The upload itself already succeeded either way
    // (see docs/upload-ui-design.md decision 6), so this never becomes "error".
    setStep("confirm", confirmed ? "done" : null);

    renderResult({ title, key, confirmed });
    // Left disabled deliberately: the form still holds the just-uploaded
    // file/title/tags, so re-enabling here would let a stray extra click on
    // "アップロード" silently re-submit the exact same PDF as a duplicate
    // entry. Only "別のPDFをアップロード" (resetForm) re-enables it, since
    // that also clears the fields first.
  } catch (error) {
    console.error(error);
    const activeStep = document.querySelector(".step.active");
    renderError(activeStep ? activeStep.dataset.step : "issue", error.message);
    setFieldsDisabled(false);
  }
});
