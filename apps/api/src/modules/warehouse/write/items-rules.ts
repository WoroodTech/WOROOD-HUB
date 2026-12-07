/**
 * What creating a Warehouse item means, shared by both implementations.
 *
 * `preview()` is here rather than duplicated because it has no store of its
 * own: it is composed entirely from `WarehouseReader.codingTables()` and
 * already follows the **read** switch, which step 1's create-item contract
 * suite proves both readers answer identically. Writing a second copy of it
 * beside the PostgreSQL writer would create exactly the parallel
 * implementation this migration is meant to avoid — and a second place for
 * the item's name to be computed differently from the ledger's.
 *
 * `create()` is the part that genuinely differs, and it is not shared:
 *
 *   **Sheets**      three cells are queued, and the tab's `=E&F&G` computes
 *                   the code when the row lands. The answer is a promise:
 *                   `sku: null`, and a note saying it is on its way.
 *   **PostgreSQL**  the Material + Category pair is resolved, a SKU is
 *                   allocated, and the item exists when the call returns.
 *
 * Both answer the same field names so the Create Item screen does not change;
 * what `sku` and `note` *say* differs, because what happened differs. See
 * `ITEM_CODE_TRANSITION.md`.
 */
import { BadRequestException } from '@nestjs/common';
import { WarehouseReader } from '../read/warehouse-reader';

/** What the create screen sends. A trio and, sometimes, a name. */
export interface CreateItemInput {
  color: string;
  kind: string;
  material: string;
  /**
   * A name of the creator's own, instead of the one the sheet builds.
   *
   * Column I is normally `=B&" "&C&" "&D`, so the name is the three parts
   * read out. That is right for almost everything and wrong for the few
   * items whose usual name is not their description. Given one, it is
   * written over that row's formula — the rest of the column keeps its own,
   * and the ledger reads column I either way.
   */
  name?: string;
}

/** What the screen is shown before anything is created. */
export interface ItemPreviewView {
  /**
   * The canonical identifier, for the transition release.
   *
   * Null while the Sheet is authoritative: it has no SKU allocator and never
   * had one, so there is nothing canonical to preview and the screen falls
   * back to `code`.
   */
  sku: string | null;
  /** Why there is nothing to show, in one sentence. Null when there is. */
  blocked: string | null;
  /** @deprecated `=E&F&G` in the sheet. Use `sku`. */
  code: string | null;
  /** `=B&" "&C&" "&D` — and this is what the ledger calls the item. */
  name: string;
  group: string;
  /** @deprecated kept beside `blocked` for one release. Not a second truth. */
  missing: string[];
}

/** The three parts, trimmed and refused if any is absent or absurd. */
export function cleanItemInput(dto: CreateItemInput) {
  const color = String(dto?.color ?? '').trim();
  const kind = String(dto?.kind ?? '').trim();
  const material = String(dto?.material ?? '').trim();

  if (!color || !kind || !material) {
    throw new BadRequestException('A colour, a kind and a material — all three.');
  }
  for (const [what, v] of [
    ['colour', color], ['kind', kind], ['material', material],
  ]) {
    if (v.length > 60) throw new BadRequestException(`That ${what} is too long.`);
  }
  return { color, kind, material };
}

/**
 * What the coding scheme will produce for a given three, creating nothing.
 *
 * Reads only the coding tables, so it answers the same on either store once
 * `cat_coding_keys` holds what the Keys tab holds — which migration `0071`
 * is for.
 */
export async function itemPreview(
  reader: WarehouseReader, dto: CreateItemInput,
): Promise<ItemPreviewView> {
  const { color, kind, material } = cleanItemInput(dto);
  const coding = await reader.codingTables();

  const colorCode = coding.colors[color];
  const kindCode = coding.kinds[kind];
  const materialCode = coding.materials[material];

  const missing: string[] = [];
  if (!colorCode) missing.push(`the colour "${color}"`);
  if (!kindCode) missing.push(`the kind "${kind}"`);
  if (!materialCode) missing.push(`the material "${material}"`);

  return {
    sku: null,
    blocked: missing.length ? noCodeFor(missing) : null,
    code: missing.length ? null : `${colorCode}${kindCode}${materialCode}`,
    name: `${color} ${kind} ${material}`,
    group: `${kind} ${material}`,
    missing,
  };
}

/**
 * Refused rather than created with a broken code.
 *
 * The sheet would write `#N/A` into the code column, and every row that
 * referred to it would carry the error forward. Adding the coding first is a
 * deliberate act and should look like one.
 */
const noCodeFor = (missing: string[]) =>
  `The Keys tab has no code for ${missing.join(', ')}. Add it there `
  + 'first, or the item would be created with no code.';

/** The two refusals that stand between a preview and a created item. */
export function assertCreatable(
  preview: ItemPreviewView, existing: Array<{ name: string; code: string }>,
): void {
  if (preview.missing.length) {
    throw new BadRequestException(noCodeFor(preview.missing));
  }

  /*
   * An item that already exists. The catalogue's description is what the
   * ledger uses, so two rows making the same one is two items that cannot be
   * told apart afterwards.
   */
  const clash = existing.find(
    (i) => i.name.toLowerCase() === preview.name.toLowerCase());
  if (clash) {
    throw new BadRequestException(
      `"${clash.name}" already exists, with code ${clash.code}.`);
  }
}

/** What creating an item answers with, from either store. */
export interface CreatedItem {
  ok: true;
  /**
   * What the caller can name this creation by afterwards.
   *
   * The queued sheet event's id on one path, the item's own id on the other.
   * Both are opaque to the screen, which only echoes it back in support.
   */
  eventId: string;
  /** The allocated SKU. Null while the Sheet is authoritative. */
  sku: string | null;
  /** @deprecated use `sku`. */
  code: string | null;
  name: string;
  /** What actually happened, in a sentence the screen prints. */
  note: string;
}

/**
 * What the create form offers, and what is already in use.
 *
 * Two reader calls and nothing else, so it follows the read switch and both
 * writers answer it identically — which step 1's create-item contract suite
 * asserts directly, running the real service against both readers.
 *
 * The values already in use are offered beside the coding tables so the
 * pickers show what exists before anybody invents a near-duplicate of it.
 */
export async function itemOptions(reader: WarehouseReader) {
  const [coding, items] = await Promise.all([
    reader.codingTables(), reader.items(),
  ]);

  const used = {
    colors: [...new Set(items.map((i) => i.color).filter(Boolean))].sort(),
    kinds: [...new Set(items.map((i) => i.kind).filter(Boolean))].sort(),
    materials: [...new Set(items.map((i) => i.material).filter(Boolean))].sort(),
  };

  return { coding, used };
}
