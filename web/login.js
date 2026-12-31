import { postJson } from "./common.js";

const emailForm = document.getElementById("emailForm");
const emailError = document.getElementById("emailError");
const codeForm = document.getElementById("codeForm");
const codeError = document.getElementById("codeError");
const codeInput = document.getElementById("code");

// Ties the emailed code to this login attempt; given back by /auth/start.
let session = "";

/** Where to go after logging in: ?next=, but only ever a page on this site. */
function nextUrl() {
  const next = new URLSearchParams(location.search).get("next") ?? "/";
  try {
    const url = new URL(next, location.origin);
    if (url.origin === location.origin) return url.href;
  } catch {
    // Not a URL at all: fall through to the top page.
  }
  return "/";
}

/** Runs one form's request, showing the reason next to the form if it fails. */
async function submit(form, errorElement, path, payload, onSuccess) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  errorElement.hidden = true;
  try {
    const { ok, status, body } = await postJson(path, payload);
    if (!ok) {
      console.error(`${path} failed: ${status}`);
      showError(errorElement, status < 500 ? body.message : undefined);
      return;
    }
    onSuccess(body);
  } catch (error) {
    console.error(error);
    showError(errorElement);
  } finally {
    button.disabled = false;
  }
}

function showError(element, message) {
  element.textContent =
    message || "通信に失敗しました。時間をおいてもう一度お試しください。";
  element.hidden = false;
}

emailForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const email = document.getElementById("email").value;
  submit(emailForm, emailError, "/auth/start", { email }, (body) => {
    session = body.session;
    emailForm.hidden = true;
    codeForm.hidden = false;
    codeInput.focus();
  });
});

codeForm.addEventListener("submit", (event) => {
  event.preventDefault();
  // Codes get pasted with spaces around or inside them.
  const code = codeInput.value.replace(/\s/g, "");
  submit(codeForm, codeError, "/auth/verify", { session, code }, () => {
    location.replace(nextUrl());
  });
});

document.getElementById("restartBtn").addEventListener("click", () => {
  session = "";
  codeInput.value = "";
  codeError.hidden = true;
  codeForm.hidden = true;
  emailForm.hidden = false;
  document.getElementById("email").focus();
});
