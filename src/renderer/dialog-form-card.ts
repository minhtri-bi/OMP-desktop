import type { OmpDialogRequest, OmpDialogResponse } from "../shared/contracts";
import { buildFormSubmissionData, parseSafeHtmlForm } from "../shared/safe-form-parser";

type FormRequest = Extract<OmpDialogRequest, { method: "form" }>;
type LockableControl = HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement;

export interface PopulateFormCardOptions {
  card: HTMLElement;
  request: FormRequest;
  scopeKey: string;
  controlsToDisable: LockableControl[];
  dispatchResponse: (response: OmpDialogResponse) => Promise<boolean>;
}

export function populateFormDialogCard(options: PopulateFormCardOptions): void {
  const { card, request, scopeKey, controlsToDisable, dispatchResponse } = options;
  const parsed = parseSafeHtmlForm(request.rawHtmlForm);
  const selectControls: HTMLSelectElement[] = [];

  if (parsed.sanitizedCount > 0) {
    const notice = document.createElement("div");
    notice.className = "dialog-form-sanitized";
    notice.dataset.testid = "dialog-form-sanitized-badge";
    notice.textContent = `Neutralized ${parsed.sanitizedCount} unsafe HTML tag/attribute item(s).`;
    card.append(notice);
  }

  const body = document.createElement("div");
  body.className = "dialog-form-body";

  const valueGetters = new Map<string, () => string | string[]>();

  for (const node of parsed.nodes) {
    if (node.kind === "block") {
      if (node.block.kind === "heading") {
        const h = document.createElement("div");
        h.className = "dialog-question-title";
        h.textContent = node.block.text;
        body.append(h);
      } else if (node.block.kind === "pre") {
        const pre = document.createElement("pre");
        pre.className = "dialog-code";
        pre.textContent = node.block.text;
        body.append(pre);
      } else {
        const p = document.createElement("p");
        p.className = "dialog-description";
        p.textContent = node.block.text;
        body.append(p);
      }
      continue;
    }

    const field = node.field;
    const fieldBlock = document.createElement("div");
    fieldBlock.className = "dialog-form-field";

    const labelEl = document.createElement("div");
    labelEl.className = "dialog-form-label";
    labelEl.textContent = field.required ? `${field.label} *` : field.label;
    fieldBlock.append(labelEl);

    if (field.kind === "text") {
      if (field.multiline) {
        const area = document.createElement("textarea");
        area.className = "dialog-textarea";
        area.rows = field.rows;
        area.value = field.value;
        area.placeholder = field.placeholder;
        area.required = field.required;
        area.dataset.testid = `dialog-form-field-${field.name}`;
        controlsToDisable.push(area);
        valueGetters.set(field.name, () => area.value);
        fieldBlock.append(area);
      } else {
        const inp = document.createElement("input");
        inp.type = field.type;
        inp.className = "dialog-input";
        inp.value = field.value;
        inp.placeholder = field.placeholder;
        inp.required = field.required;
        inp.autocomplete = field.type === "password" ? "new-password" : "off";
        if (field.min !== undefined) inp.min = String(field.min);
        if (field.max !== undefined) inp.max = String(field.max);
        if (field.step) inp.step = field.step;
        inp.dataset.testid = `dialog-form-field-${field.name}`;
        controlsToDisable.push(inp);
        valueGetters.set(field.name, () => inp.value);
        fieldBlock.append(inp);
      }
      body.append(fieldBlock);
      continue;
    }

    if (field.select) {
      const sel = document.createElement("select");
      sel.className = "dialog-input";
      sel.multiple = field.multi;
      sel.required = field.required;
      sel.dataset.testid = `dialog-form-select-${field.name}`;
      for (const opt of field.options) {
        const optEl = document.createElement("option");
        optEl.value = opt.value;
        optEl.textContent = opt.label;
        optEl.selected = opt.checked;
        optEl.disabled = opt.disabled;
        sel.append(optEl);
      }
      selectControls.push(sel);
      valueGetters.set(field.name, () =>
        field.multi
          ? Array.from(sel.selectedOptions).map((o) => o.value)
          : sel.value,
      );
      fieldBlock.append(sel);
      body.append(fieldBlock);
      continue;
    }

    const optsWrap = document.createElement("div");
    optsWrap.className = "dialog-options";
    const inputs: HTMLInputElement[] = [];
    const groupName = `omp-form-${scopeKey}-${request.id}-${field.name}`;

    field.options.forEach((opt, idx) => {
      const row = document.createElement("label");
      row.className = "dialog-option-row";

      const inp = document.createElement("input");
      inp.type = field.multi ? "checkbox" : "radio";
      inp.name = groupName;
      inp.value = opt.value;
      inp.checked = opt.checked;
      inp.disabled = opt.disabled;
      inp.dataset.testid = field.multi
        ? `dialog-form-checkbox-${field.name}-${idx}`
        : `dialog-form-radio-${field.name}-${idx}`;
      inputs.push(inp);
      controlsToDisable.push(inp);

      const textSpan = document.createElement("span");
      textSpan.className = "dialog-option-label";
      textSpan.textContent = opt.label;

      row.append(inp, textSpan);
      optsWrap.append(row);
    });

    valueGetters.set(field.name, () => {
      const checked = inputs.filter((el) => el.checked && !el.disabled).map((el) => el.value);
      return field.multi ? checked : (checked[0] ?? "");
    });

    fieldBlock.append(optsWrap);
    body.append(fieldBlock);
  }

  if (parsed.fields.length === 0) {
    const emptyNote = document.createElement("p");
    emptyNote.className = "dialog-description";
    emptyNote.dataset.testid = "dialog-form-empty";
    emptyNote.textContent = "No supported interactive fields found in this form.";
    body.append(emptyNote);
  }

  const errorEl = document.createElement("p");
  errorEl.className = "dialog-form-error hidden";
  errorEl.dataset.testid = "dialog-form-error";
  body.append(errorEl);

  card.append(body);

  const actions = document.createElement("div");
  actions.className = "dialog-actions";

  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = "btn btn-primary";
  submitBtn.dataset.testid = "dialog-submit-btn";
  submitBtn.textContent = "Submit Form";
  submitBtn.disabled = parsed.fields.length === 0;

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-subtle";
  cancelBtn.dataset.testid = "dialog-cancel-btn";
  cancelBtn.textContent = "Cancel";

  controlsToDisable.push(submitBtn, cancelBtn);

  submitBtn.addEventListener("click", async () => {
    const rawValues: Record<string, string | string[]> = {};
    for (const field of parsed.fields) {
      const val = valueGetters.get(field.name)?.() ?? (field.kind === "choice" && field.multi ? [] : "");
      if (field.required) {
        const empty = Array.isArray(val) ? val.length === 0 : val.trim().length === 0;
        if (empty) {
          errorEl.textContent = `Please fill in required field "${field.label}".`;
          errorEl.classList.remove("hidden");
          return;
        }
      }
      rawValues[field.name] = val;
    }
    errorEl.classList.add("hidden");
    errorEl.textContent = "";

    const data = buildFormSubmissionData(parsed, rawValues);
    for (const sel of selectControls) sel.disabled = true;
    const ok = await dispatchResponse({ id: request.id, kind: "form", data });
    if (!ok) {
      for (const sel of selectControls) sel.disabled = false;
    }
  });

  cancelBtn.addEventListener("click", async () => {
    for (const sel of selectControls) sel.disabled = true;
    const ok = await dispatchResponse({ id: request.id, kind: "cancel" });
    if (!ok) {
      for (const sel of selectControls) sel.disabled = false;
    }
  });

  actions.append(submitBtn, cancelBtn);
  card.append(actions);
}
