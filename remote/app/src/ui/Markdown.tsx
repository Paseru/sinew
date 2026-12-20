import DOMPurify from "dompurify";
import { marked } from "marked";
import { memo, useMemo, type MouseEvent } from "react";

marked.setOptions({ gfm: true, breaks: true });

const REMOTE_IMAGE = /^(https?:)?\/\//i;

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
  // Model output must not make the browser fetch remote images on its own (data exfiltration).
  const src = node.tagName === "IMG" ? node.getAttribute("src") : null;
  if (src && REMOTE_IMAGE.test(src)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "md-remote-image";
    button.dataset.src = src;
    button.dataset.alt = node.getAttribute("alt") ?? "";
    try {
      button.textContent = `Load remote image (${new URL(src, "https://placeholder.invalid").host})`;
    } catch {
      button.textContent = "Load remote image";
    }
    node.replaceWith(button);
  }
});

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false })), [text]);
  const loadImage = (event: MouseEvent<HTMLDivElement>) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button.md-remote-image");
    if (!button) return;
    const img = document.createElement("img");
    img.src = button.dataset.src ?? "";
    img.alt = button.dataset.alt ?? "";
    button.replaceWith(img);
  };
  return <div className="md" onClick={loadImage} dangerouslySetInnerHTML={{ __html: html }} />;
});
