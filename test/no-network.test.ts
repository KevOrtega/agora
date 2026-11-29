import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type NetworkAttempt, NetworkBlockedError, createNetworkBlocker, processGuard } from "./no-network.js";

// This file tests the guards themselves, so it manages its own blockers instead of installNoNetworkGuard().

const strict = createNetworkBlocker({ allowLoopback: false });
beforeEach(() => {
  strict.clear();
  strict.install();
});
afterEach(() => {
  strict.uninstall();
});

const noop = (): void => undefined;

type Case = [api: string, call: () => unknown];
const syncCases: Case[] = [
  ["http.request", () => http.request("http://127.0.0.1:9/")],
  ["http.get", () => http.get("http://127.0.0.1:9/")],
  ["https.request", () => https.request("https://example.invalid/")],
  ["https.get", () => https.get("https://example.invalid/")],
  ["net.connect", () => net.connect(9, "127.0.0.1")],
  ["net.createConnection", () => net.createConnection({ port: 9, host: "127.0.0.1" })],
  ["net.Socket.prototype.connect", () => new net.Socket().connect(9, "127.0.0.1")],
  ["tls.connect", () => tls.connect(9, "example.invalid")],
  ["dns.lookup", () => dns.lookup("example.invalid", noop)],
  ["dns.resolve", () => dns.resolve("example.invalid", noop)],
  ["dns.resolve4", () => dns.resolve4("example.invalid", noop)],
  ["dns.resolve6", () => dns.resolve6("example.invalid", noop)],
  ["dns.resolveTxt", () => dns.resolveTxt("example.invalid", noop)],
  ["dns.Resolver.prototype.resolve4", () => new dns.Resolver().resolve4("example.invalid", noop)],
  ["dns.reverse", () => dns.reverse("192.0.2.1", noop)],
  ["dns.lookupService", () => dns.lookupService("192.0.2.1", 80, noop)],
];
const promiseCases: Case[] = [
  ["fetch", () => fetch("https://example.invalid/")],
  ["fetch (loopback, strict)", () => fetch("http://127.0.0.1:9/")],
  ["dns.promises.lookup", () => dns.promises.lookup("example.invalid")],
  ["dns.promises.resolve", () => dns.promises.resolve("example.invalid")],
  ["dns.promises.resolve4", () => dns.promises.resolve4("example.invalid")],
  ["dns.promises.resolveMx", () => dns.promises.resolveMx("example.invalid")],
  ["dns.promises.reverse", () => dns.promises.reverse("192.0.2.1")],
  ["dns.promises.lookupService", () => dns.promises.lookupService("192.0.2.1", 80)],
  ["dns.promises.Resolver.prototype.resolve4", () => new dns.promises.Resolver().resolve4("example.invalid")],
  ["dns.promises.Resolver.prototype.reverse", () => new dns.promises.Resolver().reverse("192.0.2.1")],
];

describe("strict guard blocks every path before any I/O", () => {
  it.each(syncCases)("%s throws and records the attempt", (api, call) => {
    expect(call).toThrow(NetworkBlockedError);
    expect(strict.attempts).toHaveLength(1);
    expect(strict.attempts[0]?.api).toBe(api);
  });

  it.each(promiseCases)("%s rejects and records the attempt", async (api, call) => {
    await expect(call()).rejects.toBeInstanceOf(NetworkBlockedError);
    expect(strict.attempts).toHaveLength(1);
    expect(strict.attempts[0]?.api).toBe(api.startsWith("fetch") ? "fetch" : api);
  });

  it("blocks loopback too, and the error does not echo the URL", async () => {
    const error = await fetch("http://127.0.0.1:9/secret-path?token=x").catch((e: Error) => e);
    expect(error).toBeInstanceOf(NetworkBlockedError);
    expect((error as Error).message).not.toContain("secret-path");
  });
});

describe("recorded attempts", () => {
  it("still fail the check when production code swallows the error", async () => {
    try {
      await fetch("https://example.invalid/");
    } catch {
      // swallowed on purpose
    }
    expect(() => strict.assertNoAttempts()).toThrow(/fetch/);
    strict.clear();
    expect(() => strict.assertNoAttempts()).not.toThrow();
  });

  it("exposes copies: mutating them neither hides nor forges attempts", async () => {
    await fetch("https://example.invalid/").catch(noop);
    const copy = strict.attempts as NetworkAttempt[];
    (copy[0] as { host: string }).host = "forged.invalid";
    copy.length = 0;
    expect(strict.attempts).toHaveLength(1);
    expect(strict.attempts[0]?.host).toBe("example.invalid");
    expect(() => strict.assertNoAttempts()).toThrow(/example\.invalid/);
    expect(strict.attempts).not.toBe(strict.attempts);
  });

  it("restores the original functions on uninstall", () => {
    strict.uninstall();
    const before = [http.request, globalThis.fetch, dns.lookup, net.Socket.prototype.connect];
    const other = createNetworkBlocker({ allowLoopback: false });
    other.install();
    expect(http.request).not.toBe(before[0]);
    other.uninstall();
    expect([http.request, globalThis.fetch, dns.lookup, net.Socket.prototype.connect]).toEqual(before);
  });
});

describe("process-level guard (loopback allowed, everything else blocked)", () => {
  afterEach(() => processGuard.clear());

  it("lets loopback traffic through without recording", async () => {
    strict.uninstall();
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      expect(await res.text()).toBe("ok");
      expect(processGuard.attempts).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    ["fetch", () => fetch("http://192.0.2.1/")],
    ["dns.promises.lookup", () => dns.promises.lookup("example.invalid")],
  ] as Array<[string, () => Promise<unknown>]>)("blocks and records a non-loopback %s", async (api, call) => {
    strict.uninstall();
    await expect(call()).rejects.toBeInstanceOf(NetworkBlockedError);
    expect(processGuard.attempts).toHaveLength(1);
    expect(processGuard.attempts[0]?.api).toBe(api);
  });

  it.each([
    "http://localhost.example.invalid/",
    "http://127.0.0.1.example.invalid/",
    "http://127.0.0.2/",
    "http://0.0.0.0/",
    "http://[::2]/",
    "http://localhost@192.0.2.1/",
  ])("blocks the look-alike loopback destination %s", async (url) => {
    strict.uninstall();
    await expect(fetch(url)).rejects.toBeInstanceOf(NetworkBlockedError);
    expect(processGuard.attempts).toHaveLength(1);
  });

  it("blocks when any host option is non-loopback", () => {
    strict.uninstall();
    expect(() => http.request({ host: "127.0.0.1", hostname: "example.invalid" })).toThrow(NetworkBlockedError);
    expect(processGuard.attempts).toHaveLength(1);
    expect(processGuard.attempts[0]?.host).toBe("example.invalid");
  });

  it("blocks and records a localhost whose custom lookup returns a non-loopback IP", async () => {
    strict.uninstall();
    const lookup = (_host: string, _opts: unknown, cb: (e: null, address: string, family: number) => void): void =>
      cb(null, "192.0.2.1", 4);
    const socket = net.connect({ host: "localhost", port: 9, lookup } as net.NetConnectOpts);
    const error = await new Promise<Error>((resolve) => socket.once("error", resolve));
    expect(error).toBeInstanceOf(NetworkBlockedError);
    expect(processGuard.attempts).toEqual([{ api: "net.connect (lookup)", host: "192.0.2.1" }]);
  });

  it("also checks lookups that return an address list (all: true) and http requests", async () => {
    strict.uninstall();
    const lookup = (_host: string, _opts: unknown, cb: (e: null, a: unknown) => void): void =>
      cb(null, [{ address: "127.0.0.1", family: 4 }, { address: "192.0.2.1", family: 4 }]);
    const request = http.get({ host: "localhost", port: 9, lookup, agent: false } as http.RequestOptions);
    const error = await new Promise<Error>((resolve) => request.once("error", resolve));
    expect(error).toBeInstanceOf(NetworkBlockedError);
    expect(processGuard.attempts).toEqual([{ api: "http.get (lookup)", host: "192.0.2.1" }]);
  });

  it("lets localhost through when it resolves to a loopback IP", async () => {
    strict.uninstall();
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const lookup = (_host: string, opts: { all?: boolean }, cb: (e: null, address: unknown, family?: number) => void): void =>
        opts.all === true ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4);
      const body = await new Promise<string>((resolve, reject) => {
        http
          .get({ host: "localhost", port, lookup, agent: false } as http.RequestOptions, (res) => {
            let data = "";
            res.on("data", (chunk: Buffer) => (data += chunk.toString()));
            res.on("end", () => resolve(data));
          })
          .on("error", reject);
      });
      expect(body).toBe("ok");
      expect(processGuard.attempts).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("blocks a non-loopback socket and an https request", () => {
    strict.uninstall();
    expect(() => net.connect(9, "192.0.2.1")).toThrow(NetworkBlockedError);
    expect(() => https.get("https://example.invalid/")).toThrow(NetworkBlockedError);
    expect(processGuard.attempts.map((a) => a.api)).toEqual(["net.connect", "https.get"]);
  });
});
