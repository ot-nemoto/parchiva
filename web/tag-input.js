import { MAX_TAG_COUNT, MAX_TAG_LENGTH } from "./common.js";

/**
 * Turns an existing text <input> into a chip-style tag input: Enter (or ",")
 * commits the typed text as a tag chip, Backspace on an empty input removes
 * the last chip, and each chip has an "x" button. The chips are inserted
 * before the input, inside its parent element (which the caller styles as
 * `.tag-input`). Shared by the upload form and the list's inline editor.
 *
 * Text typed but not yet confirmed with Enter isn't part of getTags(); call
 * commitPending() first (e.g. on submit) so it isn't silently dropped.
 */
export function createTagInput(input, initialTags = []) {
  const container = input.parentElement;
  let tags = [...initialTags];
  let disabled = false;
  input.maxLength = MAX_TAG_LENGTH;

  function render() {
    for (const chip of container.querySelectorAll(".tag-chip")) {
      chip.remove();
    }
    tags.forEach((tag, index) => {
      const chip = document.createElement("span");
      chip.className = "tag-chip";
      chip.textContent = tag;

      const remove = document.createElement("button");
      remove.type = "button";
      remove.setAttribute("aria-label", `${tag}を削除`);
      remove.textContent = "×";
      remove.disabled = disabled;
      remove.addEventListener("click", () => {
        tags.splice(index, 1);
        limitHint.hidden = true;
        render();
      });
      chip.appendChild(remove);

      container.insertBefore(chip, input);
    });
  }

  // Shown under the input when a tag can't be added because of the tag limit.
  const limitHint = document.createElement("p");
  limitHint.className = "tag-hint";
  limitHint.setAttribute("role", "status");
  limitHint.textContent = `タグは${MAX_TAG_COUNT}個までです。`;
  limitHint.hidden = true;
  function showLimitHint() {
    if (!limitHint.isConnected) {
      container.insertAdjacentElement("afterend", limitHint);
    }
    limitHint.hidden = false;
  }

  // Confirms the typed text as a tag. Returns false if it couldn't be added
  // because of the tag limit (the text is then kept and the hint shown, rather
  // than silently discarded).
  function commitPending() {
    const value = input.value.trim();
    if (value === "" || tags.includes(value)) {
      input.value = "";
      return true;
    }
    if (tags.length >= MAX_TAG_COUNT) {
      showLimitHint();
      return false;
    }
    tags.push(value);
    input.value = "";
    limitHint.hidden = true;
    render();
    return true;
  }

  input.addEventListener("input", () => {
    limitHint.hidden = true;
  });

  input.addEventListener("keydown", (e) => {
    // isComposing is true while an IME conversion (e.g. Japanese romaji->kanji)
    // is in progress; the Enter that confirms the conversion must not also
    // commit the tag, or IME input becomes unusable here.
    if (e.isComposing) return;
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      commitPending();
    } else if (e.key === "Backspace" && input.value === "" && tags.length) {
      tags.pop();
      limitHint.hidden = true;
      render();
    }
  });

  render();

  return {
    commitPending,
    getTags: () => [...tags],
    setTags(next) {
      tags = [...next];
      render();
    },
    setDisabled(value) {
      disabled = value;
      input.disabled = value;
      render();
    },
  };
}
