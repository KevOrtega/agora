import { parseArgs } from "node:util";
import type { Business, BusinessDirectory } from "./directory_service.js";
import { BusinessDirectoryError, InvalidBusinessInputError } from "./errors.js";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

export const BUSINESS_CLI_USAGE = [
  "usage: business <command> [options]",
  "  create     --name --category --zone --phone --actor [--pay-on-delivery unknown|yes|no] [--status proposed|new|active]",
  "  update     --id [--name] [--category] [--zone] [--phone] [--pay-on-delivery]",
  "  approve    --id --actor",
  "  blocklist  --id --actor --reason",
  "  unblocklist --id --actor --reason",
  "  deactivate --id --actor [--reason]",
  "  reactivate --id --actor [--reason]",
  "  list       --category [--zone]",
  "  show       (--id | --phone)",
  "  history    --id",
].join("\n");

const OPTIONS = {
  id: { type: "string" },
  name: { type: "string" },
  category: { type: "string" },
  zone: { type: "string" },
  phone: { type: "string" },
  actor: { type: "string" },
  reason: { type: "string" },
  status: { type: "string" },
  "pay-on-delivery": { type: "string" },
} as const;

function format(b: Business): string {
  const flags = b.deactivated ? " deactivated" : "";
  return `${b.id} ${b.status}${flags} ${b.category ?? "-"} ${b.zone ?? "-"} ${b.whatsappPhone} pod=${b.acceptsPayOnDelivery} ${b.name}`;
}

/**
 * Admin command line over the directory service. The caller supplies the service (and so the
 * database connection); this function only parses arguments and prints. Returns the exit code.
 */
export async function runBusinessCli(argv: string[], directory: BusinessDirectory, io: CliIo): Promise<number> {
  try {
    const [command, ...rest] = argv;
    const { values: v } = parseArgs({ args: rest, options: OPTIONS, allowPositionals: false });
    const need = <T>(value: T | undefined, flag: string): T => {
      if (value === undefined) throw new InvalidBusinessInputError(`missing --${flag}`);
      return value;
    };
    switch (command) {
      case "create": {
        const b = await directory.createBusiness({
          name: need(v.name, "name"),
          category: need(v.category, "category"),
          zone: need(v.zone, "zone"),
          whatsappPhone: need(v.phone, "phone"),
          actor: need(v.actor, "actor"),
          ...(v["pay-on-delivery"] !== undefined && { acceptsPayOnDelivery: v["pay-on-delivery"] as never }),
          ...(v.status !== undefined && { status: v.status as never }),
        });
        io.out(format(b));
        return 0;
      }
      case "update": {
        const b = await directory.updateBusiness(need(v.id, "id"), {
          ...(v.name !== undefined && { name: v.name }),
          ...(v.category !== undefined && { category: v.category }),
          ...(v.zone !== undefined && { zone: v.zone }),
          ...(v.phone !== undefined && { whatsappPhone: v.phone }),
          ...(v["pay-on-delivery"] !== undefined && { acceptsPayOnDelivery: v["pay-on-delivery"] as never }),
        });
        io.out(format(b));
        return 0;
      }
      case "approve":
        io.out(format(await directory.approveBusiness(need(v.id, "id"), need(v.actor, "actor"))));
        return 0;
      case "blocklist":
        io.out(format(await directory.blocklistBusiness(need(v.id, "id"), need(v.actor, "actor"), need(v.reason, "reason"))));
        return 0;
      case "unblocklist":
        io.out(format(await directory.clearBlocklist(need(v.id, "id"), need(v.actor, "actor"), need(v.reason, "reason"))));
        return 0;
      case "deactivate":
        io.out(format(await directory.deactivateBusiness(need(v.id, "id"), need(v.actor, "actor"), v.reason)));
        return 0;
      case "reactivate":
        io.out(format(await directory.reactivateBusiness(need(v.id, "id"), need(v.actor, "actor"), v.reason)));
        return 0;
      case "list": {
        for (const b of await directory.listActiveByCategory(need(v.category, "category"), v.zone)) io.out(format(b));
        return 0;
      }
      case "show": {
        const b =
          v.id !== undefined
            ? await directory.getById(v.id)
            : await directory.getByWhatsappPhone(need(v.phone, "id or --phone"));
        if (!b) {
          io.err("business not found");
          return 1;
        }
        io.out(format(b));
        return 0;
      }
      case "history": {
        for (const h of await directory.getStatusHistory(need(v.id, "id"))) {
          io.out(`${h.createdAt.toISOString()} ${h.action} ${h.fromStatus ?? "-"} -> ${h.toStatus} by ${h.actor}${h.reason ? ` (${h.reason})` : ""}`);
        }
        return 0;
      }
      default:
        io.err(BUSINESS_CLI_USAGE);
        return 2;
    }
  } catch (error) {
    if (error instanceof BusinessDirectoryError) {
      io.err(`error: ${error.message}`);
      return 1;
    }
    if ((error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      io.err(`error: ${(error as Error).message}`);
      return 2;
    }
    throw error;
  }
}
