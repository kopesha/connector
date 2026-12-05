import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

describe("admin page", () => {
  it("is disabled without a token and has a strict nonce policy when enabled", async () => {
    const disabled = buildApp();
    expect((await disabled.inject("/admin")).statusCode).toBe(404);
    await disabled.close();
    const enabled = buildApp({ admin: { pool: {} as never, token: "test" } });
    const response = await enabled.inject("/admin");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-security-policy"]).toMatch(/default-src 'none'.*script-src 'nonce-/);
    expect(response.body).not.toContain("__NONCE__");
    await enabled.close();
  });

  it("renders exception detail as text even when it contains a script", async () => {
    const app = buildApp({ admin: { pool: {} as never, token: "test" } });
    const page = (await app.inject("/admin")).body;
    const script = page.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!;
    class Element {
      textContent = ""; value = ""; disabled = false; type = "";
      children: Element[] = [];
      listeners: Record<string, (...args: never[]) => unknown> = {};
      append(...nodes: Element[]) { this.children.push(...nodes); }
      replaceChildren() { this.children = []; }
      get childNodes() { return this.children; }
      addEventListener(event: string, callback: (...args: never[]) => unknown) { this.listeners[event] = callback; }
    }
    const elements = Object.fromEntries(["login", "token", "message", "results"].map((id) => [id, new Element()]));
    elements.token!.value = "test";
    const evil = "<script>alert(1)</script>";
    runInNewContext(script, {
      document: { getElementById: (id: string) => elements[id], createElement: () => new Element() },
      fetch: async () => ({ ok: true, json: async () => ({ items: [{ id: "1", kind: "test", detail: { message: evil }, created_at: "today" }], nextCursor: null }) }),
      encodeURIComponent,
    });
    await elements.login!.listeners.submit!({ preventDefault() {} } as never);
    const card = elements.results!.children[0]!;
    expect(card.children[2]!.textContent).toContain(evil);
    expect(card.children[2]!.children).toHaveLength(0);
    await app.close();
  });
});
