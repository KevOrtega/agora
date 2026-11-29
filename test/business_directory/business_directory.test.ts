import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../database/slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import {
  BusinessNotFoundError,
  DuplicateBusinessPhoneError,
  InvalidBusinessInputError,
  InvalidStatusTransitionError,
  createBusinessDirectory,
  runBusinessCli,
  type BusinessDirectory,
} from "../../src/modules/business_directory/index.js";
import { loadMigrations, migrateDown, migrateUp } from "../../src/modules/database/index.js";
import { createClient } from "../database/pglite_client.js";
import { CHECK, NIL_UUID, expectPgError, freshDb } from "../database/helpers.js";
import { TEST_ACTOR, TEST_ZONE, seedIceCreamShop } from "./seed.js";

let db: PGlite;
let dir: BusinessDirectory;

beforeEach(async () => {
  db = await freshDb();
  dir = createBusinessDirectory(createClient(db));
});
afterEach(async () => {
  await db.close();
});

describe("create / edit (criterion 1)", () => {
  it("creates a business with normalized fields and a create history entry", async () => {
    const b = await dir.createBusiness({
      name: "  Test Ice Cream Shop  ",
      category: "Ice_Cream",
      zone: TEST_ZONE,
      whatsappPhone: "+5491100000001",
      actor: TEST_ACTOR,
    });
    expect(b).toMatchObject({
      name: "Test Ice Cream Shop",
      category: "ice_cream",
      status: "new",
      acceptsPayOnDelivery: "unknown",
      deactivated: false,
    });
    const history = await dir.getStatusHistory(b.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ action: "create", fromStatus: null, toStatus: "new", actor: TEST_ACTOR });
  });

  it.each([
    ["empty name", { name: " " }],
    ["bad phone (no plus)", { whatsappPhone: "5491100000001" }],
    ["bad phone (letters)", { whatsappPhone: "+54911abc" }],
    ["bad phone (too short)", { whatsappPhone: "+12345" }],
    ["bad category", { category: "ice cream!" }],
    ["empty zone", { zone: "" }],
    ["blocklisted at creation", { status: "blocklisted" }],
    ["bad pay on delivery", { acceptsPayOnDelivery: "maybe" }],
    ["empty actor", { actor: "" }],
  ])("rejects invalid input: %s", async (_label, bad) => {
    await expect(
      dir.createBusiness({
        name: "Test Ice Cream Shop",
        category: "ice_cream",
        zone: TEST_ZONE,
        whatsappPhone: "+5491100000002",
        actor: TEST_ACTOR,
        ...(bad as object),
      }),
    ).rejects.toBeInstanceOf(InvalidBusinessInputError);
    expect((await db.query("SELECT 1 FROM businesses")).rows).toHaveLength(0);
  });

  it("rejects a duplicate WhatsApp number", async () => {
    const a = await seedIceCreamShop(dir);
    await expect(seedIceCreamShop(dir, { whatsappPhone: a.whatsappPhone })).rejects.toBeInstanceOf(
      DuplicateBusinessPhoneError,
    );
  });

  it("edits fields, validates them and reports unknown ids", async () => {
    const b = await seedIceCreamShop(dir);
    const edited = await dir.updateBusiness(b.id, { name: "Renamed Test Shop", acceptsPayOnDelivery: "yes", zone: "other-zone" });
    expect(edited).toMatchObject({ name: "Renamed Test Shop", acceptsPayOnDelivery: "yes", zone: "other-zone", status: "active" });
    await expect(dir.updateBusiness(b.id, { whatsappPhone: "nope" })).rejects.toBeInstanceOf(InvalidBusinessInputError);
    await expect(dir.updateBusiness(b.id, {})).rejects.toBeInstanceOf(InvalidBusinessInputError);
    await expect(dir.updateBusiness(NIL_UUID, { name: "x" })).rejects.toBeInstanceOf(BusinessNotFoundError);
    const other = await seedIceCreamShop(dir);
    await expect(dir.updateBusiness(other.id, { whatsappPhone: b.whatsappPhone })).rejects.toBeInstanceOf(
      DuplicateBusinessPhoneError,
    );
  });

  it("edit cannot change the status", async () => {
    const b = await seedIceCreamShop(dir, { status: "proposed" });
    const edited = await dir.updateBusiness(b.id, { name: "Another Name", status: "active" } as never);
    expect(edited.status).toBe("proposed");
  });

  it("soft-deactivates and reactivates without deleting the row", async () => {
    const b = await seedIceCreamShop(dir);
    const off = await dir.deactivateBusiness(b.id, TEST_ACTOR, "closed for the season");
    expect(off).toMatchObject({ deactivated: true, status: "active" });
    expect((await dir.getById(b.id))?.deactivated).toBe(true);
    await expect(dir.deactivateBusiness(b.id, TEST_ACTOR)).rejects.toBeInstanceOf(InvalidStatusTransitionError);
    expect(await dir.listActiveByCategory("ice_cream")).toEqual([]);
    const on = await dir.reactivateBusiness(b.id, TEST_ACTOR);
    expect(on.deactivated).toBe(false);
    await expect(dir.reactivateBusiness(b.id, TEST_ACTOR)).rejects.toBeInstanceOf(InvalidStatusTransitionError);
    expect(await dir.listActiveByCategory("ice_cream")).toHaveLength(1);
    expect((await dir.getStatusHistory(b.id)).map((h) => h.action)).toEqual(["create", "deactivate", "reactivate"]);
  });
});

describe("status rules (criterion 2)", () => {
  it("a proposed business becomes active only through approve (D14)", async () => {
    const b = await seedIceCreamShop(dir, { status: "proposed" });
    expect(await dir.listActiveByCategory("ice_cream")).toEqual([]);
    const approved = await dir.approveBusiness(b.id, TEST_ACTOR);
    expect(approved.status).toBe("active");
    expect(await dir.listActiveByCategory("ice_cream")).toHaveLength(1);
    const history = await dir.getStatusHistory(b.id);
    expect(history[1]).toMatchObject({ action: "approve", fromStatus: "proposed", toStatus: "active", actor: TEST_ACTOR });
    await expect(dir.approveBusiness(b.id, TEST_ACTOR)).rejects.toBeInstanceOf(InvalidStatusTransitionError);
    await expect(dir.approveBusiness(NIL_UUID, TEST_ACTOR)).rejects.toBeInstanceOf(BusinessNotFoundError);
    await expect(dir.approveBusiness(b.id, "")).rejects.toBeInstanceOf(InvalidBusinessInputError);
  });

  it("blocklisting needs a reason, hides the business and keeps history", async () => {
    const b = await seedIceCreamShop(dir);
    await expect(dir.blocklistBusiness(b.id, TEST_ACTOR, " ")).rejects.toBeInstanceOf(InvalidBusinessInputError);
    expect((await dir.getById(b.id))?.status).toBe("active");

    const blocked = await dir.blocklistBusiness(b.id, TEST_ACTOR, "dispute under review");
    expect(blocked.status).toBe("blocklisted");
    expect(await dir.listActiveByCategory("ice_cream")).toEqual([]);
    await expect(dir.blocklistBusiness(b.id, TEST_ACTOR, "again")).rejects.toBeInstanceOf(InvalidStatusTransitionError);
    await expect(dir.approveBusiness(b.id, TEST_ACTOR)).rejects.toBeInstanceOf(InvalidStatusTransitionError);

    await expect(dir.clearBlocklist(b.id, TEST_ACTOR, "")).rejects.toBeInstanceOf(InvalidBusinessInputError);
    const cleared = await dir.clearBlocklist(b.id, TEST_ACTOR, "dispute resolved");
    expect(cleared.status).toBe("active");
    await expect(dir.clearBlocklist(b.id, TEST_ACTOR, "again")).rejects.toBeInstanceOf(InvalidStatusTransitionError);

    const history = await dir.getStatusHistory(b.id);
    expect(history.map((h) => [h.action, h.fromStatus, h.toStatus, h.reason])).toEqual([
      ["create", null, "active", null],
      ["blocklist", "active", "blocklisted", "dispute under review"],
      ["unblocklist", "blocklisted", "active", "dispute resolved"],
    ]);
  });

  it("clearing the blocklist never activates a business that was only proposed", async () => {
    const b = await seedIceCreamShop(dir, { status: "proposed" });
    await dir.blocklistBusiness(b.id, TEST_ACTOR, "bad listing");
    const cleared = await dir.clearBlocklist(b.id, TEST_ACTOR, "listing was fine");
    expect(cleared.status).toBe("proposed");
    expect(await dir.listActiveByCategory("ice_cream")).toEqual([]);
  });

  it("the database rejects blocklist history without a reason", async () => {
    const b = await seedIceCreamShop(dir);
    await expectPgError(
      db.query(
        "INSERT INTO business_status_history (business_id, action, from_status, to_status, actor) VALUES ($1, 'blocklist', 'active', 'blocklisted', 'x')",
        [b.id],
      ),
      { code: CHECK, constraint: "business_status_history_reason_check" },
    );
  });

  it("concurrent approvals apply once", async () => {
    const b = await seedIceCreamShop(dir, { status: "proposed" });
    const results = await Promise.allSettled([dir.approveBusiness(b.id, "a"), dir.approveBusiness(b.id, "b")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const history = await dir.getStatusHistory(b.id);
    expect(history.filter((h) => h.action === "approve")).toHaveLength(1);
  });
});

describe("read API (criterion 3)", () => {
  it("lists only active, non-deactivated, non-blocklisted businesses of the category and zone", async () => {
    const ok = await seedIceCreamShop(dir, { name: "Test Shop A" });
    const sameZone = await seedIceCreamShop(dir, { name: "Test Shop B" });
    const otherZone = await seedIceCreamShop(dir, { name: "Test Shop C", zone: "other-zone" });
    await seedIceCreamShop(dir, { status: "proposed" });
    await seedIceCreamShop(dir, { status: "new" });
    const blocked = await seedIceCreamShop(dir);
    await dir.blocklistBusiness(blocked.id, TEST_ACTOR, "reason");
    const off = await seedIceCreamShop(dir);
    await dir.deactivateBusiness(off.id, TEST_ACTOR);
    await seedIceCreamShop(dir, { category: "bakery" });

    const all = await dir.listActiveByCategory("ice_cream");
    expect(all.map((b) => b.id).sort()).toEqual([ok.id, sameZone.id, otherZone.id].sort());
    const inZone = await dir.listActiveByCategory("ice_cream", TEST_ZONE.toUpperCase());
    expect(inZone.map((b) => b.name)).toEqual(["Test Shop A", "Test Shop B"]);
    expect(await dir.listActiveByCategory("florist")).toEqual([]);
  });

  it("gets by id and by WhatsApp number in any state, or null", async () => {
    const b = await seedIceCreamShop(dir);
    await dir.blocklistBusiness(b.id, TEST_ACTOR, "reason");
    expect((await dir.getById(b.id))?.status).toBe("blocklisted");
    expect((await dir.getByWhatsappPhone(b.whatsappPhone))?.id).toBe(b.id);
    expect(await dir.getById(NIL_UUID)).toBeNull();
    expect(await dir.getByWhatsappPhone("+5491199999999")).toBeNull();
    await expect(dir.getById("not-a-uuid")).rejects.toBeInstanceOf(InvalidBusinessInputError);
    await expect(dir.getByWhatsappPhone("12")).rejects.toBeInstanceOf(InvalidBusinessInputError);
  });
});

describe("CLI", () => {
  async function run(...argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runBusinessCli(argv, dir, { out: (l) => out.push(l), err: (l) => err.push(l) });
    return { code, out, err };
  }

  it("creates, approves, lists, shows and shows history", async () => {
    const created = await run("create", "--name", "Test CLI Shop", "--category", "ice_cream", "--zone", TEST_ZONE,
      "--phone", "+5491100000077", "--actor", TEST_ACTOR, "--status", "proposed");
    expect(created.code).toBe(0);
    const id = created.out[0]!.split(" ")[0]!;
    expect((await run("list", "--category", "ice_cream")).out).toEqual([]);
    expect((await run("approve", "--id", id, "--actor", TEST_ACTOR)).code).toBe(0);
    expect((await run("list", "--category", "ice_cream", "--zone", TEST_ZONE)).out).toHaveLength(1);
    expect((await run("show", "--phone", "+5491100000077")).out[0]).toContain("Test CLI Shop");
    expect((await run("blocklist", "--id", id, "--actor", TEST_ACTOR, "--reason", "test")).code).toBe(0);
    expect((await run("history", "--id", id)).out).toHaveLength(3);
  });

  it("reports errors with exit codes", async () => {
    expect((await run("create", "--name", "x")).code).toBe(1);
    expect((await run("approve", "--id", NIL_UUID, "--actor", TEST_ACTOR)).code).toBe(1);
    expect((await run("show", "--id", NIL_UUID)).code).toBe(1);
    expect((await run("bogus")).code).toBe(2);
    expect((await run("show", "--nope")).code).toBe(2);
  });
});

describe("migration 0011 (criterion 4)", () => {
  it("up -> down -> up works and down removes the new objects", async () => {
    const fresh = new PGlite();
    try {
      const client = createClient(fresh);
      const migrations = (await loadMigrations()).filter((m) => m.version <= "0011"); // later ones have their own tests
      await migrateUp(client, migrations);
      expect(await migrateDown(client, migrations, 1)).toEqual(["0011"]);
      const cols = await fresh.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'businesses' AND column_name IN ('zone', 'deactivated_at')");
      expect(cols.rows).toHaveLength(0);
      const tables = await fresh.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'business_status_history'");
      expect(tables.rows).toHaveLength(0);
      await migrateUp(client, migrations);
      const again = await fresh.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'business_status_history'");
      expect(again.rows).toHaveLength(1);
    } finally {
      await fresh.close();
    }
  });

  it("the app role can insert and read history but not change it", async () => {
    const b = await seedIceCreamShop(dir);
    await db.exec("SET ROLE agora_app");
    try {
      await db.query("SELECT 1 FROM business_status_history");
      await expect(db.query("UPDATE business_status_history SET actor = 'x'")).rejects.toThrow(/permission denied/);
      await expect(db.query("DELETE FROM business_status_history")).rejects.toThrow(/permission denied/);
    } finally {
      await db.exec("RESET ROLE");
    }
    expect(b.id).toBeTruthy();
  });
});
