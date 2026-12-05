import { describe, expect, it } from "vitest";
import { buildFormSubmissionData, parseSafeHtmlForm } from "../../src/shared/safe-form-parser";

describe("safe-form-parser (ACC-13)", () => {
  it("neutralizes scripts, event handlers, javascript: schemes, iframes, and svgs while parsing valid controls", () => {
    const hostileHtml = `
      <form action="javascript:alert(1)" onsubmit="evil()">
        <script>window.__xssForm = true;</script>
        <style>body { display: none; }</style>
        <iframe src="https://evil.example/frame"></iframe>
        <svg onload="evilSvg()"><script>nope()</script></svg>
        <img src="x" onerror="window.__xssImg = true">
        <a href="javascript:alert(2)">Bad link</a>
        <fieldset>
          <legend>Deploy &amp; Verify</legend>
          <p>Review deployment settings carefully.</p>
          <label>Target <input name="target" type="text" value="staging" onfocus="window.__xssAttr = true" required></label>
          <input type="radio" name="mode" value="fast" checked onclick="bad()"> Fast
          <input type="radio" name="mode" value="safe"> Safe
          <input type="checkbox" name="flags" value="dry" checked> Dry Run
          <input type="checkbox" name="flags" value="verbose"> Verbose
          <label for="retries-id">Retries</label>
          <input id="retries-id" name="retries" type="number" value="2" min="0" max="10">
          <label>Region
            <select name="region">
              <option value="us-east">US East</option>
              <option value="eu-west" selected>EU West</option>
            </select>
          </label>
          <label>Notes <textarea name="notes" rows="4">Initial &lt;note&gt;</textarea></label>
          <input type="hidden" name="token" value="csrf-123">
          <input type="submit" value="Ignore Submit">
        </fieldset>
      </form>
    `;

    const parsed = parseSafeHtmlForm(hostileHtml);
    expect(parsed.sanitizedCount).toBeGreaterThanOrEqual(8);
    expect(parsed.truncated).toBe(false);
    expect(parsed.hidden).toEqual([["token", "csrf-123"]]);
    expect(parsed.fields.map((f) => f.name)).toEqual([
      "target",
      "mode",
      "flags",
      "retries",
      "region",
      "notes",
    ]);

    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("__xssForm");
    expect(serialized).not.toContain("__xssImg");
    expect(serialized).not.toContain("__xssAttr");
    expect(serialized).not.toContain("javascript:");
    expect(serialized).not.toContain("evilSvg");

    const modeField = parsed.fields.find((f) => f.name === "mode");
    expect(modeField?.kind).toBe("choice");
    if (modeField?.kind === "choice") {
      expect(modeField.multi).toBe(false);
      expect(modeField.options.map((o) => ({ v: o.value, l: o.label, c: o.checked }))).toEqual([
        { v: "fast", l: "Fast", c: true },
        { v: "safe", l: "Safe", c: false },
      ]);
    }

    const retriesField = parsed.fields.find((f) => f.name === "retries");
    expect(retriesField?.kind).toBe("text");
    if (retriesField?.kind === "text") {
      expect(retriesField.label).toBe("Retries");
      expect(retriesField.type).toBe("number");
    }

    const notesField = parsed.fields.find((f) => f.name === "notes");
    expect(notesField?.kind).toBe("text");
    if (notesField?.kind === "text") {
      expect(notesField.multiline).toBe(true);
      expect(notesField.value).toBe("Initial <note>");
    }

    const submission = buildFormSubmissionData(parsed, {
      target: "prod-eu",
      mode: "safe",
      flags: ["dry", "verbose", "injected-not-in-options"],
      retries: "3",
      region: "eu-west",
      notes: "Ship it",
      forgedField: "must-be-dropped",
    });

    expect(submission).toEqual({
      target: "prod-eu",
      mode: "safe",
      flags: ["dry", "verbose"],
      retries: 3,
      region: "eu-west",
      notes: "Ship it",
      token: "csrf-123",
    });
    expect("forgedField" in submission).toBe(false);
  });

  it("handles entity-obfuscated javascript schemes and empty/non-interactive forms safely", () => {
    const parsed = parseSafeHtmlForm(
      `<a href="&#x6a;avascript:alert(1)">Link</a><p>Read-only notice</p>`,
    );
    expect(parsed.sanitizedCount).toBeGreaterThanOrEqual(1);
    expect(parsed.fields).toHaveLength(0);
    expect(parsed.nodes).toEqual([
      { kind: "block", block: { kind: "text", text: "Read-only notice" } },
    ]);
  });
});
