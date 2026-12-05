export interface SafeFormTextBlock {
  kind: "heading" | "text" | "pre";
  text: string;
}

export type SafeFormTextInputType =
  | "text" | "email" | "url" | "search" | "tel" | "password"
  | "number" | "range" | "date" | "time" | "color" | "textarea";

export interface SafeFormTextField {
  kind: "text";
  name: string;
  id?: string;
  type: SafeFormTextInputType;
  multiline: boolean;
  label: string;
  value: string;
  placeholder: string;
  required: boolean;
  rows: number;
  min?: number;
  max?: number;
  step?: string;
}

export interface SafeFormChoiceOption {
  value: string;
  label: string;
  checked: boolean;
  disabled: boolean;
}

export interface SafeFormChoiceField {
  kind: "choice";
  name: string;
  id?: string;
  label: string;
  multi: boolean;
  select: boolean;
  required: boolean;
  options: SafeFormChoiceOption[];
}

export type SafeFormField = SafeFormTextField | SafeFormChoiceField;
export type SafeFormNode =
  | { kind: "block"; block: SafeFormTextBlock }
  | { kind: "field"; field: SafeFormField };

export interface ParsedSafeForm {
  nodes: SafeFormNode[];
  fields: SafeFormField[];
  hidden: Array<[name: string, value: string]>;
  sanitizedCount: number;
  truncated: boolean;
}

const MAX_FORM_HTML_BYTES = 256 * 1024;
const MAX_FORM_FIELDS = 100;
const SKIP_SUBTREE_TAGS = new Set([
  "script", "style", "iframe", "object", "embed", "svg", "noscript",
  "template", "head", "title", "meta", "link", "base", "applet", "math",
]);
const DANGEROUS_ACTIVE_TAGS = new Set(["script", "style", "iframe", "object", "embed", "svg", "applet"]);
const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);
const IGNORED_INPUT_TYPES = new Set(["button", "submit", "reset", "file", "image"]);
const ALLOWED_TEXT_INPUT_TYPES = new Set<SafeFormTextInputType>([
  "text", "email", "url", "search", "tel", "password", "number", "range", "date", "time", "color",
]);
const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "legend"]);
const TEXT_BLOCK_TAGS = new Set(["p", "li", "summary", "blockquote"]);
const DANGEROUS_URL_ATTRS = new Set(["href", "src", "xlink:href", "action", "formaction", "srcdoc"]);
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript):|^data\s*:\s*text\/html/i;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex, dec, named) => {
    if (hex || dec) {
      const cp = Number.parseInt(hex ?? dec, hex ? 16 : 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    return NAMED_ENTITIES[String(named).toLowerCase()] ?? full;
  });
}

function normalizeInlineText(raw: string): string {
  return decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
}

function isDangerousSchemeValue(raw: string): boolean {
  return DANGEROUS_SCHEME_RE.test(decodeHtmlEntities(raw).replace(/[\u0000-\u0020]+/g, ""));
}

interface ParsedTag {
  name: string;
  isClosing: boolean;
  selfClosing: boolean;
  attrs: Map<string, string>;
  sanitizedCount: number;
  nextIndex: number;
}

function parseTagAt(html: string, start: number): ParsedTag | null {
  const len = html.length;
  let pos = start + 1;
  const isClosing = pos < len && html[pos] === "/";
  if (isClosing) pos += 1;
  const nameStart = pos;
  while (pos < len && /[a-zA-Z0-9:-]/.test(html[pos]!)) pos += 1;
  const name = html.slice(nameStart, pos).toLowerCase();
  if (!name) return null;

  const attrs = new Map<string, string>();
  let sanitizedCount = 0;
  let selfClosing = false;

  while (pos < len) {
    while (pos < len && /\s/.test(html[pos]!)) pos += 1;
    if (pos >= len) break;
    if (html[pos] === ">") { pos += 1; break; }
    if (html[pos] === "/" && html[pos + 1] === ">") { selfClosing = true; pos += 2; break; }

    const attrStart = pos;
    while (pos < len && !/[\s=/>]/.test(html[pos]!)) pos += 1;
    const attrName = html.slice(attrStart, pos).toLowerCase();
    if (!attrName) { pos += 1; continue; }

    while (pos < len && /\s/.test(html[pos]!)) pos += 1;
    let attrVal = "";
    if (pos < len && html[pos] === "=") {
      pos += 1;
      while (pos < len && /\s/.test(html[pos]!)) pos += 1;
      if (pos < len && (html[pos] === '"' || html[pos] === "'")) {
        const quote = html[pos]!;
        pos += 1;
        const valStart = pos;
        while (pos < len && html[pos] !== quote) pos += 1;
        attrVal = html.slice(valStart, pos);
        if (pos < len && html[pos] === quote) pos += 1;
      } else {
        const valStart = pos;
        while (pos < len && !/[\s>]/.test(html[pos]!)) pos += 1;
        attrVal = html.slice(valStart, pos);
      }
    }

    if (/^on[a-z]/i.test(attrName) || attrName === "style" || attrName === "srcdoc") {
      sanitizedCount += 1;
      continue;
    }
    if (DANGEROUS_URL_ATTRS.has(attrName)) {
      if (isDangerousSchemeValue(attrVal)) sanitizedCount += 1;
      continue;
    }
    if (isDangerousSchemeValue(attrVal)) {
      sanitizedCount += 1;
      continue;
    }
    attrs.set(attrName, decodeHtmlEntities(attrVal));
  }

  return { name, isClosing, selfClosing, attrs, sanitizedCount, nextIndex: pos };
}

function findRawCloseIndex(html: string, tagName: string, from: number): number {
  const lower = html.toLowerCase();
  const needle = `</${tagName}`;
  let idx = lower.indexOf(needle, from);
  while (idx !== -1) {
    const closeGt = lower.indexOf(">", idx + needle.length);
    if (closeGt !== -1) return closeGt + 1;
    idx = lower.indexOf(needle, idx + needle.length);
  }
  return html.length;
}

function parseOptionalNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

export function parseSafeHtmlForm(rawHtml: string): ParsedSafeForm {
  const input = typeof rawHtml === "string" ? rawHtml : "";
  let truncated = input.length > MAX_FORM_HTML_BYTES;
  const html = truncated ? input.slice(0, MAX_FORM_HTML_BYTES) : input;

  const nodes: SafeFormNode[] = [];
  const fields: SafeFormField[] = [];
  const hidden: Array<[string, string]> = [];
  const choiceGroupsByName = new Map<string, SafeFormChoiceField>();
  const labelsByForId = new Map<string, string>();
  let sanitizedCount = 0;

  let activeBlockTag: { tag: string; kind: SafeFormTextBlock["kind"]; chunks: string[] } | null = null;
  let activeLabel: {
    forId?: string;
    chunks: string[];
    boundField?: SafeFormField;
    boundOption?: SafeFormChoiceOption;
  } | null = null;
  let activeTextarea: { field: SafeFormTextField; chunks: string[] } | null = null;
  let activeSelect: {
    field: SafeFormChoiceField;
    activeOption?: { value?: string; selected: boolean; disabled: boolean; chunks: string[] };
  } | null = null;
  let pendingTrailingOption: SafeFormChoiceOption | null = null;

  const flushTextBlock = (): void => {
    if (!activeBlockTag) return;
    const raw = activeBlockTag.chunks.join("");
    const text =
      activeBlockTag.kind === "pre"
        ? decodeHtmlEntities(raw).replace(/^\r?\n|\r?\n$/g, "")
        : normalizeInlineText(raw);
    if (text) nodes.push({ kind: "block", block: { kind: activeBlockTag.kind, text } });
    activeBlockTag = null;
  };

  const pushSelectOption = (): void => {
    const opt = activeSelect?.activeOption;
    if (!activeSelect || !opt) return;
    const optLabel = normalizeInlineText(opt.chunks.join(""));
    activeSelect.field.options.push({
      value: opt.value ?? optLabel,
      label: optLabel || opt.value || "",
      checked: opt.selected,
      disabled: opt.disabled,
    });
    activeSelect.activeOption = undefined;
  };

  const canAddField = (): boolean => {
    if (fields.length >= MAX_FORM_FIELDS) { truncated = true; return false; }
    return true;
  };

  let pos = 0;
  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    const textSlice = lt === -1 ? html.slice(pos) : html.slice(pos, lt);
    if (textSlice) {
      if (activeTextarea) activeTextarea.chunks.push(textSlice);
      else if (activeSelect?.activeOption) activeSelect.activeOption.chunks.push(textSlice);
      else if (activeLabel) activeLabel.chunks.push(textSlice);
      else if (pendingTrailingOption) {
        const cleaned = normalizeInlineText(textSlice);
        if (cleaned) {
          pendingTrailingOption.label = pendingTrailingOption.label
            ? `${pendingTrailingOption.label} ${cleaned}`
            : cleaned;
        }
      } else if (activeBlockTag) activeBlockTag.chunks.push(textSlice);
    }

    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      pos = endComment === -1 ? html.length : endComment + 3;
      continue;
    }

    const tag = parseTagAt(html, lt);
    if (!tag) { pos = lt + 1; continue; }
    sanitizedCount += tag.sanitizedCount;
    pos = tag.nextIndex;

    if (tag.isClosing) {
      if (tag.name === "textarea" && activeTextarea) {
        activeTextarea.field.value = decodeHtmlEntities(activeTextarea.chunks.join(""));
        activeTextarea = null;
      } else if (tag.name === "option") {
        pushSelectOption();
      } else if (tag.name === "select" && activeSelect) {
        pushSelectOption();
        activeSelect = null;
      } else if (tag.name === "label" && activeLabel) {
        const labelText = normalizeInlineText(activeLabel.chunks.join(""));
        if (labelText) {
          if (activeLabel.forId) labelsByForId.set(activeLabel.forId, labelText);
          if (activeLabel.boundOption) activeLabel.boundOption.label = labelText;
          else if (activeLabel.boundField && !activeLabel.boundField.label) activeLabel.boundField.label = labelText;
        }
        activeLabel = null;
      } else if (activeBlockTag && activeBlockTag.tag === tag.name) {
        flushTextBlock();
      }
      continue;
    }

    if (SKIP_SUBTREE_TAGS.has(tag.name)) {
      if (DANGEROUS_ACTIVE_TAGS.has(tag.name)) sanitizedCount += 1;
      if (!tag.selfClosing && !VOID_TAGS.has(tag.name)) pos = findRawCloseIndex(html, tag.name, pos);
      continue;
    }
    if (tag.name === "img") continue;

    pendingTrailingOption = null;

    if (HEADING_TAGS.has(tag.name) || TEXT_BLOCK_TAGS.has(tag.name) || tag.name === "pre") {
      flushTextBlock();
      if (!tag.selfClosing) {
        const kind: SafeFormTextBlock["kind"] =
          tag.name === "pre" ? "pre" : HEADING_TAGS.has(tag.name) ? "heading" : "text";
        activeBlockTag = { tag: tag.name, kind, chunks: [] };
      }
      continue;
    }

    if (tag.name === "label" && !tag.selfClosing) {
      flushTextBlock();
      activeLabel = { forId: tag.attrs.get("for"), chunks: [] };
      continue;
    }

    if (tag.name === "input") {
      flushTextBlock();
      const rawType = (tag.attrs.get("type") ?? "text").toLowerCase();
      const name = (tag.attrs.get("name") ?? "").trim();
      if (!name || IGNORED_INPUT_TYPES.has(rawType)) continue;
      if (rawType === "hidden") { hidden.push([name, tag.attrs.get("value") ?? ""]); continue; }
      if (rawType === "radio" || rawType === "checkbox") {
        const isMulti = rawType === "checkbox";
        let group = choiceGroupsByName.get(name);
        if (!group || group.select || group.multi !== isMulti) {
          if (!canAddField()) continue;
          group = {
            kind: "choice", name, id: tag.attrs.get("id"), label: tag.attrs.get("aria-label") ?? "",
            multi: isMulti, select: false, required: tag.attrs.has("required"), options: [],
          };
          choiceGroupsByName.set(name, group);
          fields.push(group);
          nodes.push({ kind: "field", field: group });
        } else if (tag.attrs.has("required")) {
          group.required = true;
        }
        const option: SafeFormChoiceOption = {
          value: tag.attrs.get("value") ?? (isMulti ? "on" : ""),
          label: tag.attrs.get("aria-label") ?? "",
          checked: tag.attrs.has("checked"),
          disabled: tag.attrs.has("disabled"),
        };
        group.options.push(option);
        if (activeLabel) activeLabel.boundOption = option;
        else pendingTrailingOption = option;
        continue;
      }
      if (!canAddField()) continue;
      const safeType: SafeFormTextInputType = ALLOWED_TEXT_INPUT_TYPES.has(rawType as SafeFormTextInputType)
        ? (rawType as SafeFormTextInputType)
        : "text";
      const field: SafeFormTextField = {
        kind: "text", name, id: tag.attrs.get("id"), type: safeType, multiline: false,
        label: tag.attrs.get("aria-label") ?? "", value: tag.attrs.get("value") ?? "",
        placeholder: tag.attrs.get("placeholder") ?? "", required: tag.attrs.has("required"),
        rows: 1, min: parseOptionalNumber(tag.attrs.get("min")),
        max: parseOptionalNumber(tag.attrs.get("max")), step: tag.attrs.get("step"),
      };
      fields.push(field);
      nodes.push({ kind: "field", field });
      if (activeLabel) activeLabel.boundField = field;
      continue;
    }

    if (tag.name === "textarea") {
      flushTextBlock();
      const name = (tag.attrs.get("name") ?? "").trim();
      if (!name || !canAddField()) continue;
      const rowsParsed = parseOptionalNumber(tag.attrs.get("rows"));
      const field: SafeFormTextField = {
        kind: "text", name, id: tag.attrs.get("id"), type: "textarea", multiline: true,
        label: tag.attrs.get("aria-label") ?? "", value: "",
        placeholder: tag.attrs.get("placeholder") ?? "", required: tag.attrs.has("required"),
        rows: rowsParsed && rowsParsed >= 1 && rowsParsed <= 16 ? Math.round(rowsParsed) : 3,
      };
      fields.push(field);
      nodes.push({ kind: "field", field });
      if (activeLabel) activeLabel.boundField = field;
      if (!tag.selfClosing) activeTextarea = { field, chunks: [] };
      continue;
    }

    if (tag.name === "select") {
      flushTextBlock();
      const name = (tag.attrs.get("name") ?? "").trim();
      if (!name || !canAddField()) continue;
      const field: SafeFormChoiceField = {
        kind: "choice", name, id: tag.attrs.get("id"), label: tag.attrs.get("aria-label") ?? "",
        multi: tag.attrs.has("multiple"), select: true, required: tag.attrs.has("required"), options: [],
      };
      fields.push(field);
      nodes.push({ kind: "field", field });
      if (activeLabel) activeLabel.boundField = field;
      if (!tag.selfClosing) activeSelect = { field };
      continue;
    }

    if (tag.name === "option" && activeSelect) {
      pushSelectOption();
      activeSelect.activeOption = {
        value: tag.attrs.has("value") ? tag.attrs.get("value") : undefined,
        selected: tag.attrs.has("selected"),
        disabled: tag.attrs.has("disabled"),
        chunks: [],
      };
    }
  }

  flushTextBlock();
  for (const field of fields) {
    if (!field.label && field.id && labelsByForId.has(field.id)) field.label = labelsByForId.get(field.id)!;
    if (!field.label) field.label = field.kind === "text" && field.placeholder ? field.placeholder : field.name;
    if (field.kind === "choice") {
      for (const opt of field.options) { if (!opt.label) opt.label = opt.value; }
    }
  }
  return { nodes, fields, hidden, sanitizedCount, truncated };
}

export function buildFormSubmissionData(
  parsed: ParsedSafeForm,
  rawValues: Record<string, string | string[] | undefined>,
): Record<string, string | number | string[]> {
  const data: Record<string, string | number | string[]> = {};
  const visibleNames = new Set<string>();

  for (const field of parsed.fields) {
    visibleNames.add(field.name);
    const raw = rawValues[field.name];
    if (field.kind === "choice") {
      if (field.multi) {
        const list = Array.isArray(raw) ? raw : typeof raw === "string" && raw ? [raw] : [];
        const allowed = new Set(field.options.filter((o) => !o.disabled).map((o) => o.value));
        data[field.name] = list.filter((v) => allowed.has(v));
      } else {
        const single = Array.isArray(raw) ? raw[0] : raw;
        if (typeof single === "string" && single.length > 0) data[field.name] = single;
      }
      continue;
    }
    const strVal = typeof raw === "string" ? raw : Array.isArray(raw) ? (raw[0] ?? "") : "";
    if ((field.type === "number" || field.type === "range") && strVal.trim() !== "") {
      const num = Number(strVal);
      data[field.name] = Number.isFinite(num) ? num : strVal;
    } else {
      data[field.name] = strVal;
    }
  }

  for (const [name, value] of parsed.hidden) {
    if (name && !visibleNames.has(name) && !(name in data)) data[name] = value;
  }
  return data;
}
