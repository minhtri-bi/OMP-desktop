import { describe, expect, it } from "vitest";
import { detectLocalhostUrls, normalizeBrowserUrlInput } from "../../src/shared/localhost-detector";

describe("localhost-detector", () => {
  it("extracts unique localhost and 127.0.0.1 URLs and strips trailing punctuation", () => {
    const sample = [
      "  ➜  Local:   http://localhost:5173/app?tab=1,",
      "  ➜  Loopback: http://127.0.0.1:8080/health).",
      "  Duplicate: http://localhost:5173/app?tab=1;",
      "  Secure: https://localhost:8443/docs#intro!",
      "  External: https://example.com:8080/ignored",
    ].join("\n");

    expect(detectLocalhostUrls(sample)).toEqual([
      "http://localhost:5173/app?tab=1",
      "http://127.0.0.1:8080/health",
      "https://localhost:8443/docs#intro",
    ]);
  });

  it("ignores invalid port numbers outside 1..65535", () => {
    const sample = "bad http://localhost:0/a http://127.0.0.1:70000/b ok http://127.0.0.1:65535/ok";
    expect(detectLocalhostUrls(sample)).toEqual(["http://127.0.0.1:65535/ok"]);
  });

  it("normalizes bare localhost inputs while preserving dangerous schemes for policy rejection", () => {
    expect(normalizeBrowserUrlInput("localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeBrowserUrlInput(" 127.0.0.1:4173/page2 ")).toBe("http://127.0.0.1:4173/page2");
    expect(normalizeBrowserUrlInput("localhost:99999")).toBe("localhost:99999");
    expect(normalizeBrowserUrlInput("file:///C:/Windows/win.ini")).toBe("file:///C:/Windows/win.ini");
    expect(normalizeBrowserUrlInput("javascript:alert(1)")).toBe("javascript:alert(1)");
  });
});
