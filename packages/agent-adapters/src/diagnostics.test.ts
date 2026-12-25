import { describe, expect, it } from "vitest";
import { redactRequestSecrets, redactSecrets, stripAnsi } from "./diagnostics.js";

describe("redactRequestSecrets", () => {
  it("removes what a failed request's URL and answer say about a custom provider's key", () => {
    const environment = { GATEWAY_KEY: "gateway-key-value", KEYBOARD_LAYOUT: "querty-layout" };
    expect(redactRequestSecrets("unexpected status 401: bad key gateway-key-value, url: https://me:pass@gw.example/v1/responses?api-key=abc&v=2, cf-ray: 1", environment))
      .toBe("unexpected status 401: bad key [REDACTED], url: https://[REDACTED]@gw.example/v1/responses?api-key=[REDACTED]&v=[REDACTED] cf-ray: 1");
    expect(redactRequestSecrets("see https://example.com/docs#a?b=c and querty-layout, or mail a@b.c", environment)).toBe("see https://example.com/docs#a?b=[REDACTED] and querty-layout, or mail a@b.c");
    expect(redactRequestSecrets("https://gw.example/v1?a?key=abc&?b=c", {})).toBe("https://gw.example/v1?a?key=[REDACTED]&?b=[REDACTED]");
    expect(redactRequestSecrets("OPENAI sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123", {})).toBe("OPENAI [REDACTED]");
  });
});

describe("redactRequestSecrets on long text", () => {
  it.each(["?", "&", "?a", "/?", "@", "https://", "http://a@", "?a=", "#"])("takes time in proportion to a URL full of %s", (piece) => {
    const text = `http://a/${piece.repeat(Math.ceil(120_000 / piece.length))}`;
    const started = performance.now();
    redactRequestSecrets(text, {});
    // A few milliseconds; trying the same characters again from every start takes over ten seconds.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("redactSecrets", () => {
  it("removes API keys by shape", () => {
    expect(redactSecrets("key sk-ant-api03-abc_DEF-123 here", {})).toBe("key [REDACTED] here");
    expect(redactSecrets("openai sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123", {})).toBe("openai [REDACTED]");
    expect(redactSecrets("url?key%3Dsk-ant-api03-abc_DEF-123&x", {})).toBe("url?key%3D[REDACTED]&x");
    expect(redactSecrets("legacy sk-ABCDEFGHIJKLMNOPQRSTUVWX done", {})).toBe("legacy [REDACTED] done");
    // Too short to be a key: ordinary words that start with sk- stay.
    expect(redactSecrets("a sk-short flag", {})).toBe("a sk-short flag");
  });

  it("leaves next to no random token in place, whatever letters it is written in", () => {
    let seed = 7;
    const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
    for (const letters of ["abcdefghijklmnopqrstuvwxyz234567", "abcdefghijklmnopqrstuvwxyz0123456789", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"]) {
      const token = (length: number) => Array.from({ length }, () => letters[random(letters.length)]).join("");
      const digits = Array.from({ length: 2000 }, () => `${token(16)}.${token(16)}`).filter((value) => /\d/.test(value));
      const kept = digits.filter((value) => redactSecrets(`Authorization: ${value}`, {}).includes(value));
      expect(kept.length / digits.length, letters).toBeLessThan(0.01);
    }
  });

  it("removes bearer tokens", () => {
    expect(redactSecrets("Authorization: Bearer abc.def.ghi rest", {})).toBe("Authorization: Bearer [REDACTED] rest");
    expect(redactSecrets("sent bearer 0123456789abcdef0 twice", {})).toBe("sent bearer [REDACTED] twice");
    expect(redactSecrets("bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", {})).toBe("bearer [REDACTED]");
    for (const text of ["the bearer of this note", "the bearer internationalization package", "bearer docs/api-reference/v2/authentication.md"]) expect(redactSecrets(text, {})).toBe(text);
  });

  it.each([
    ["curl -H 'authorization: basic dTpw' https://x", "curl -H 'authorization: basic [REDACTED]' https://x"],
    ["Proxy-Authorization: Basic dXNlcjpwYXNz", "Proxy-Authorization: Basic [REDACTED]"],
    ["{\\\"Authorization\\\": \\\"Basic dXNlcjpwYXNz\\\"}", "{\\\"Authorization\\\": \\\"Basic [REDACTED]\\\"}"],
    ["headers['Authorization'] = 'token 0123456789abcdef'", "headers['Authorization'] = 'token [REDACTED]'"],
    ["req.set(\"Authorization\", \"0123456789abcdef\")", "req.set(\"Authorization\", \"[REDACTED]\")"],
    ["authorization: 3f2504e0-4f89-11d3-9a0c-0305e82c3301", "authorization: [REDACTED]"],
    ["authorization=Zm9vYmFyOmJhel8xMjM0NTY3ODkw/x+y==", "authorization=[REDACTED]"],
    ["Authorization: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "Authorization: [REDACTED]"],
    ["Authorization: AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request", "Authorization: AWS4-HMAC-SHA256 [REDACTED]"],
    ["{\"authorization\": \"correct.horse.battery2\"}", "{\"authorization\": \"[REDACTED]\"}"],
    ["headers.authorization = getAuthorizationV2(req, res);", "headers.authorization = getAuthorizationV2(req, res);"],
    ["Authorization: k3jq7w2mzx5c.p9d4hs6vbn8t", "Authorization: [REDACTED]"],
    ["Authorization: Token mfzwizltoi2gk4dpn5.xg64tbobsxe3dq", "Authorization: Token [REDACTED]"],
    ["Authorization: client.getOAuth2Token()", "Authorization: client.getOAuth2Token()"],
    ["Authorization: config.apiTokenV2Header, or", "Authorization: config.apiTokenV2Header, or"],
    ["Authorization: see docs/api-reference/v2/authentication.md", "Authorization: see docs/api-reference/v2/authentication.md"],
    ["Authorization: required, see authorization, basics first", "Authorization: required, see authorization, basics first"],
  ])("removes the credentials of an Authorization header: %s", (text, expected) => {
    expect(redactSecrets(text, {})).toBe(expected);
  });

  it.each(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"])("removes the value of %s", (name) => {
    expect(redactSecrets("token=custom-credential-value!", { [name]: "custom-credential-value" })).toBe("token=[REDACTED]!");
  });

  it("removes the credentials among Claude's custom headers, with or without their scheme", () => {
    const environment = { ANTHROPIC_CUSTOM_HEADERS: "X-Team: platform-team\nX-Gateway-Key: gateway-credential\r\nProxy-Authorization: Custom opaque-credential\nX-Short-Key: abc" };
    expect(redactSecrets("platform-team sent gateway-credential, Custom opaque-credential and opaque-credential, abc", environment)).toBe("platform-team sent [REDACTED], [REDACTED] and [REDACTED], abc");
  });

  it("replaces the longest credential first and ignores short or unrelated values", () => {
    expect(redactSecrets("long-secret-value-extended", { OPENAI_API_KEY: "long-secret-value", CODEX_API_KEY: "long-secret-value-extended" })).toBe("[REDACTED]");
    expect(redactSecrets("1 2 3", { OPENAI_API_KEY: "1" })).toBe("1 2 3");
    expect(redactSecrets("PATH=/usr/bin", { PATH: "/usr/bin" })).toBe("PATH=/usr/bin");
  });

  it("reads process.env by default", () => {
    const previous = process.env.CODEX_API_KEY;
    process.env.CODEX_API_KEY = "ambient-codex-credential";
    try {
      expect(redactSecrets("saw ambient-codex-credential")).toBe("saw [REDACTED]");
    } finally {
      if (previous === undefined) delete process.env.CODEX_API_KEY;
      else process.env.CODEX_API_KEY = previous;
    }
  });
});

describe("stripAnsi", () => {
  it("removes colour and cursor sequences", () => {
    expect(stripAnsi("\u001b[31mERROR\u001b[0m codex \u001b[2K\u001b]0;title\u0007done")).toBe("ERROR codex done");
  });
});
