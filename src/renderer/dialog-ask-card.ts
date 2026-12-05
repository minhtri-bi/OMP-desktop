import type { OmpDialogRequest, OmpDialogResponse } from "../shared/contracts";

export function buildAskQuestionAnswer(params: {
  id: string;
  multi: boolean;
  selectedOptions: string[];
  customInput: string;
}): { id: string; selectedOptions: string[]; customInput?: string } {
  const trimmedCustom = params.customInput.trim();
  if (!params.multi) {
    if (trimmedCustom) {
      return {
        id: params.id,
        selectedOptions: [],
        customInput: trimmedCustom,
      };
    }
    return {
      id: params.id,
      selectedOptions: params.selectedOptions.slice(0, 1),
    };
  }
  return {
    id: params.id,
    selectedOptions: params.selectedOptions,
    ...(trimmedCustom ? { customInput: trimmedCustom } : {}),
  };
}

export function populateAskDialogCard(params: {
  card: HTMLElement;
  request: Extract<OmpDialogRequest, { method: "ask" }>;
  scopeKey: string;
  controlsToDisable: Array<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>;
  dispatchResponse: (response: OmpDialogResponse) => Promise<boolean>;
}): void {
  const { card, request, scopeKey, controlsToDisable, dispatchResponse } = params;

  const questionCollectors: Array<() => {
    id: string;
    selectedOptions: string[];
    customInput?: string;
  } | null> = [];

  for (const q of request.questions) {
    const qBlock = document.createElement("div");
    qBlock.className = "dialog-question-block";
    qBlock.dataset.testid = `dialog-ask-question-${q.id}`;

    if (q.header) {
      const qHeader = document.createElement("div");
      qHeader.className = "dialog-question-header";
      qHeader.textContent = q.header;
      qBlock.append(qHeader);
    }

    const qTitle = document.createElement("div");
    qTitle.className = "dialog-question-title";
    qTitle.textContent = q.question;
    qBlock.append(qTitle);

    const qOptions = document.createElement("div");
    qOptions.className = "dialog-options";

    const isMulti = q.multi === true;
    const optionInputs: HTMLInputElement[] = [];
    const defaultIdx =
      typeof q.recommended === "number" && q.recommended >= 0 && q.recommended < q.options.length
        ? q.recommended
        : 0;
    let lastPresetIdx = defaultIdx;
    let otherRadioEl: HTMLInputElement | null = null;

    const customInput = document.createElement("input");
    customInput.type = "text";
    customInput.className = "dialog-input dialog-custom-input";
    customInput.placeholder = isMulti
      ? "Optional additional write-in response..."
      : "Write a custom response (replaces preset choice)...";
    customInput.dataset.testid = `dialog-ask-custom-${q.id}`;
    controlsToDisable.push(customInput);

    q.options.forEach((opt, idx) => {
      const row = document.createElement("label");
      row.className = "dialog-option-row";

      const input = document.createElement("input");
      input.type = isMulti ? "checkbox" : "radio";
      input.name = `omp-ask-${scopeKey}-${request.id}-${q.id}`;
      input.value = opt.label;
      input.dataset.testid = `dialog-ask-opt-${q.id}-${idx}`;
      input.checked = !isMulti && q.options.length > 0 && idx === defaultIdx;

      if (!isMulti) {
        input.addEventListener("change", () => {
          if (input.checked) {
            lastPresetIdx = idx;
            customInput.value = "";
            customInput.setCustomValidity("");
          }
        });
      }

      optionInputs.push(input);
      controlsToDisable.push(input);

      const textWrap = document.createElement("div");
      textWrap.className = "dialog-option-text";

      const labelLine = document.createElement("span");
      labelLine.className = "dialog-option-label";
      labelLine.textContent =
        q.recommended === idx ? `${opt.label} (Recommended)` : opt.label;
      textWrap.append(labelLine);

      if (opt.description) {
        const desc = document.createElement("span");
        desc.className = "dialog-option-desc";
        desc.textContent = opt.description;
        textWrap.append(desc);
      }

      row.append(input, textWrap);
      qOptions.append(row);
    });

    if (!isMulti) {
      // Pinned OMP parseAskDialogResponse forbids combining a preset choice with a write-in
      // for single-choice questions, so represent write-in as an explicit mutually exclusive Other radio.
      const otherRow = document.createElement("label");
      otherRow.className = "dialog-option-row";

      const otherRadio = document.createElement("input");
      otherRadio.type = "radio";
      otherRadio.name = `omp-ask-${scopeKey}-${request.id}-${q.id}`;
      otherRadio.value = "__other__";
      otherRadio.dataset.testid = `dialog-ask-other-${q.id}`;
      otherRadio.checked = q.options.length === 0;
      otherRadioEl = otherRadio;
      controlsToDisable.push(otherRadio);

      otherRadio.addEventListener("change", () => {
        if (otherRadio.checked) {
          customInput.setCustomValidity("");
          customInput.focus();
        }
      });
      customInput.addEventListener("input", () => {
        customInput.setCustomValidity("");
        if (customInput.value.trim().length > 0) {
          otherRadio.checked = true;
        } else if (optionInputs.length > 0) {
          // Clearing the write-in restores the last chosen preset so Submit never silently drops the answer.
          optionInputs[lastPresetIdx]!.checked = true;
        }
      });

      const otherTextWrap = document.createElement("div");
      otherTextWrap.className = "dialog-option-text";
      const otherLabel = document.createElement("span");
      otherLabel.className = "dialog-option-label";
      otherLabel.textContent = "Other (write-in)";
      otherTextWrap.append(otherLabel);

      otherRow.append(otherRadio, otherTextWrap);
      qOptions.append(otherRow);
    }

    qBlock.append(qOptions, customInput);

    questionCollectors.push(() => {
      if (!isMulti && otherRadioEl?.checked && customInput.value.trim().length === 0) {
        customInput.setCustomValidity("Enter a custom response or select an option above.");
        customInput.reportValidity();
        customInput.focus();
        return null;
      }
      const selectedOptions = optionInputs.filter((i) => i.checked).map((i) => i.value);
      return buildAskQuestionAnswer({
        id: q.id,
        multi: isMulti,
        selectedOptions,
        customInput: customInput.value,
      });
    });

    card.append(qBlock);
  }

  const actions = document.createElement("div");
  actions.className = "dialog-actions";

  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = "btn btn-primary";
  submitBtn.dataset.testid = "dialog-submit-btn";
  submitBtn.textContent = "Submit Answers";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-subtle";
  cancelBtn.dataset.testid = "dialog-cancel-btn";
  cancelBtn.textContent = "Cancel";

  controlsToDisable.push(submitBtn, cancelBtn);

  submitBtn.addEventListener("click", async () => {
    const answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }> = [];
    for (const collect of questionCollectors) {
      const answer = collect();
      if (!answer) {
        return;
      }
      answers.push(answer);
    }
    await dispatchResponse({ id: request.id, kind: "ask", answers });
  });

  cancelBtn.addEventListener("click", async () => {
    await dispatchResponse({ id: request.id, kind: "cancel" });
  });

  actions.append(submitBtn, cancelBtn);
  card.append(actions);
}
