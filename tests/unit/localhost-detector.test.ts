import { describe, expect, it } from "vitest";
import {
  DEFAULT_BROWSER_HOME_URL,
  detectLocalhostUrls,
  normalizeBrowserUrlInput,
} from "../../src/shared/localhost-detector";

describe("localhost-detector", () => {
  it("exports a real default browser home URL instead of example.com", () => {
    expect(DEFAULT_BROWSER_HOME_URL).toBe("https://www.google.com/");
  });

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

  it("normalizes bare loopback hosts with or without port/path to http://", () => {
    expect(normalizeBrowserUrlInput("localhost")).toBe("http://localhost");
    expect(normalizeBrowserUrlInput("localhost/api/v1")).toBe("http://localhost/api/v1");
    expect(normalizeBrowserUrlInput("localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeBrowserUrlInput("127.0.0.1")).toBe("http://127.0.0.1");
    expect(normalizeBrowserUrlInput(" 127.0.0.1:4173/page2 ")).toBe("http://127.0.0.1:4173/page2");
    expect(normalizeBrowserUrlInput("[::1]")).toBe("http://[::1]");
    expect(normalizeBrowserUrlInput("[::1]:8080/health")).toBe("http://[::1]:8080/health");
    expect(normalizeBrowserUrlInput("localhost:99999")).toBe("localhost:99999");
    expect(normalizeBrowserUrlInput("localhost:0")).toBe("localhost:0");
  });

  it("preserves explicit safe and dangerous schemes verbatim for navigation policy validation", () => {
    const preserved = [
      "https://github.com/org/repo",
      "http://localhost:5173/",
      "file:///C:/Windows/win.ini",
      "javascript:alert(1)",
      "javascript:alert(1) + 2",
      "data:text/html,<h1>hello world</h1>",
      "vbscript:msgbox(1)",
      "ms-msdt:/id%20PCWDiagnostic",
      "cmd:/c calc",
      "shell:AppsFolder",
      "powershell:Get-Process",
      "smb://127.0.0.1/c$",
      "omp-shell://app/index.html",
      "omp-preview://ws-aaa/web/preview.html",
      "C:\\Windows\\win.ini",
    ];
    for (const input of preserved) {
      expect(normalizeBrowserUrlInput(input), input).toBe(input);
    }
  });

  it("normalizes bare domains and host:port inputs to https:// or http://", () => {
    expect(normalizeBrowserUrlInput("google.com")).toBe("https://google.com");
    expect(normalizeBrowserUrlInput("github.com/org/repo")).toBe("https://github.com/org/repo");
    expect(normalizeBrowserUrlInput("docs.python.org/3/")).toBe("https://docs.python.org/3/");
    expect(normalizeBrowserUrlInput("sub.example.com:8443/path?x=1#top")).toBe(
      "https://sub.example.com:8443/path?x=1#top",
    );
    expect(normalizeBrowserUrlInput("example.com:99999")).toBe("example.com:99999");
    expect(normalizeBrowserUrlInput("devbox:3000/status")).toBe("http://devbox:3000/status");
    expect(normalizeBrowserUrlInput("192.168.1.10:8080/app")).toBe("http://192.168.1.10:8080/app");
  });

  it("normalizes plain search text to Google Search URLs and keeps empty input empty", () => {
    expect(normalizeBrowserUrlInput("electron docs")).toBe(
      "https://www.google.com/search?q=electron%20docs",
    );
    expect(normalizeBrowserUrlInput("electron")).toBe("https://www.google.com/search?q=electron");
    expect(normalizeBrowserUrlInput("v1.2")).toBe("https://www.google.com/search?q=v1.2");
    expect(normalizeBrowserUrlInput("site:github.com")).toBe(
      "https://www.google.com/search?q=site%3Agithub.com",
    );
    expect(normalizeBrowserUrlInput("   ")).toBe("");
  });
});
