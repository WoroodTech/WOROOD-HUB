/**
 * Photographs attached while an issue is being logged.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-issue-attachments.test.ts
 *
 * "Log an issue" used to save first and only then offer a file box, so the
 * picture in somebody's hand at the moment they opened a wrong parcel was
 * attached — if at all — after the form had already changed shape. The page
 * now takes the files while the form is being filled in and sends them the
 * instant the issue exists.
 *
 * Nothing new was built to carry them. They travel the three steps that were
 * already there: ask for a URL, put the bytes in the store, confirm. So what
 * is checked here is that an issue logged a second ago is a subject those
 * three steps accept, that what lands is tied to that issue and no other, and
 * that every refusal the store already made is still made.
 *
 * The bucket is stubbed. S3 is not what is in question; what a file is, which
 * issue it belongs to and who may take it off are.
 *
 * **This writes return issues, attachments and two users.** Scratch only.
 */
import { WarehouseAttachmentsService } from '../src/modules/warehouse/attachments.service';
import { WarehouseReturnsPgService } from '../src/modules/warehouse/write/returns.pg';
import { Principal } from '../src/common/auth';
import { query, one, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const eq = (name: string, got: unknown, want: unknown) =>
  check(name, JSON.stringify(got) === JSON.stringify(want),
    `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
const section = (t: string) => console.log(`\n${t}`);

async function refuses(name: string, fn: () => Promise<unknown>, like: RegExp) {
  try { await fn(); check(name, false, 'it was allowed'); }
  catch (e: any) { check(name, like.test(String(e?.message ?? e)), String(e?.message ?? e)); }
}

/* ----------------------------------------------------------- the bucket -- */

/**
 * The store, in memory.
 *
 * `put` is also what the browser's PUT does in real life: the bytes go
 * straight from the page to S3 and the API only hears about them afterwards,
 * so a test that wants to pretend a file arrived simply puts it here.
 */
class FakeStore {
  objects = new Map<string, { body: Buffer; type: string }>();
  removed: string[] = [];

  async presignUpload(key: string, type: string) {
    return `https://bucket.invalid/${key}?type=${encodeURIComponent(type)}`;
  }

  async presignDownload(key: string) {
    return `https://bucket.invalid/${key}?download`;
  }

  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { size: o.body.length, contentType: o.type } : null;
  }

  async read(key: string) {
    const o = this.objects.get(key);
    if (!o) throw new Error(`no object ${key}`);
    return o.body;
  }

  async put(key: string, body: Buffer, type: string) {
    this.objects.set(key, { body, type });
  }

  async remove(key: string) {
    this.removed.push(key);
    this.objects.delete(key);
  }
}

/* ------------------------------------------------------------- fixtures -- */

/** A real PDF as far as the sniffer is concerned: it reads the first bytes. */
const PDF = Buffer.concat([
  Buffer.from('%PDF-1.4\n', 'ascii'),
  Buffer.from('one page of a delivery note\n'.repeat(4), 'ascii'),
]);

/** Not any of the four, whatever it is called. */
const ZIP = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.alloc(64, 7),
]);

const returns = new WarehouseReturnsPgService();
let store: FakeStore;
let files: WarehouseAttachmentsService;

/** Whoever opens the parcels: may handle returns, so may attach to an issue. */
const rana = {
  id: '', email: 'rana@test', fullName: 'Rana',
  permissions: ['warehouse.view', 'warehouse.returns.handle', 'warehouse.tx.write'],
} as unknown as Principal;

/** Somebody who can see the warehouse and nothing more. */
const omar = {
  id: '', email: 'omar@test', fullName: 'Omar',
  permissions: ['warehouse.view', 'warehouse.stock.view'],
} as unknown as Principal;

async function wipe() {
  await query(`DELETE FROM wh_attachments`);
  await query(`DELETE FROM wh_return_issues`);
}

/** Log an issue the way the page does, and give back its reference. */
async function logIssue(order: string): Promise<string> {
  const r = await returns.logIssue(rana, {
    order,
    shippedItems: '2 Azalea Printed Cotton',
    returnedItems: '1 Azalea Printed Cotton',
    warehouse: 'WH-05', location: 'Return Check',
  });
  return r.id;
}

/** The whole of one attachment: ticket, the browser's PUT, confirm. */
async function attach(
  p: Principal, subjectId: string, name: string, type: string, body: Buffer,
) {
  const ticket = await files.requestUpload(p, 'RETURN_ISSUE', subjectId, {
    name, type, size: body.length,
  });
  const row = await one<any>(
    `SELECT incoming_key FROM wh_attachments WHERE id=$1`, [ticket.fileId]);
  await store.put(row.incoming_key, body, type);
  await files.confirm(p, ticket.fileId);
  return ticket.fileId;
}

async function main() {
  rana.id = (await one<any>(
    `INSERT INTO core_users (email, password_hash, full_name)
     VALUES ($1,'x','Rana Returns') RETURNING id`,
    [`rana-${Date.now()}@example.invalid`])).id;
  omar.id = (await one<any>(
    `INSERT INTO core_users (email, password_hash, full_name)
     VALUES ($1,'x','Omar Onlooker') RETURNING id`,
    [`omar-${Date.now()}@example.invalid`])).id;

  await wipe();
  store = new FakeStore();
  files = new WarehouseAttachmentsService(store as any);

  /* ---------------------------------------------------------------- */
  section('An issue logged a moment ago is something a file can hang on');
  {
    const issue = await logIssue('#1001');
    check('the issue has a reference', /^RI-\d{8}-\d{4}$/.test(issue), issue);

    const fileId = await attach(rana, issue, 'parcel.pdf', 'application/pdf', PDF);

    const row = await one<any>(
      `SELECT * FROM wh_attachments WHERE id=$1`, [fileId]);
    eq('it is ready', row.status, 'READY');
    eq('it is on that issue', row.subject_id, issue);
    eq('and on no other kind of thing', row.subject_kind, 'RETURN_ISSUE');
    eq('kept as the PDF it is', row.content_type, 'application/pdf');
    eq('under its own key', row.file_key, `warehouse/${fileId}.pdf`);
    eq('with the bytes that were sent', Number(row.bytes), PDF.length);
    check('the incoming copy is gone', row.incoming_key === null, String(row.incoming_key));

    const listed = await files.list(rana, 'RETURN_ISSUE', issue);
    eq('the issue shows one file', listed.length, 1);
    eq('under the name it was given', listed[0].name, 'parcel.pdf');
    check('with a link that was just issued',
      listed[0].url.includes(`warehouse/${fileId}.pdf`), listed[0].url);
    eq('whoever attached it may take it off', listed[0].canRemove, true);
  }

  /* ---------------------------------------------------------------- */
  section('Two issues logged together do not share their photographs');
  {
    const first = await logIssue('#1002');
    const second = await logIssue('#1003');
    check('they are different issues', first !== second, `${first} / ${second}`);

    await attach(rana, first, 'first.pdf', 'application/pdf', PDF);
    await attach(rana, second, 'second-a.pdf', 'application/pdf', PDF);
    await attach(rana, second, 'second-b.pdf', 'application/pdf', PDF);

    eq('the first has its one',
      (await files.list(rana, 'RETURN_ISSUE', first)).map((f) => f.name),
      ['first.pdf']);
    eq('the second has its two',
      (await files.list(rana, 'RETURN_ISSUE', second)).map((f) => f.name),
      ['second-a.pdf', 'second-b.pdf']);
  }

  /* ---------------------------------------------------------------- */
  section('Several files in one submission all land on the same issue');
  {
    const issue = await logIssue('#1004');
    /* What the page does with three photographs picked before "Log it":
       the issue is written once, then each file goes up in turn. */
    for (const name of ['a.pdf', 'b.pdf', 'c.pdf']) {
      await attach(rana, issue, name, 'application/pdf', PDF);
    }
    const listed = await files.list(rana, 'RETURN_ISSUE', issue);
    eq('three, in the order they were picked',
      listed.map((f) => f.name), ['a.pdf', 'b.pdf', 'c.pdf']);
    eq('each with its own object',
      new Set(listed.map((f) => f.url)).size, 3);
  }

  /* ---------------------------------------------------------------- */
  section('What the store refuses, it still refuses');
  {
    const issue = await logIssue('#1005');

    await refuses('a .zip is turned away before anything is uploaded',
      () => files.requestUpload(rana, 'RETURN_ISSUE', issue, {
        name: 'photos.zip', type: 'application/zip', size: 400,
      }), /JPEG, PNG, WebP or PDF/);

    await refuses('so is a file over ten megabytes',
      () => files.requestUpload(rana, 'RETURN_ISSUE', issue, {
        name: 'huge.jpg', type: 'image/jpeg', size: 11 * 1024 * 1024,
      }), /up to 10 MB/i);

    await refuses('and a file with nothing to attach it to',
      () => files.requestUpload(rana, 'RETURN_ISSUE', '  ', {
        name: 'parcel.pdf', type: 'application/pdf', size: 400,
      }), /nothing to attach/);

    await refuses('somebody who does not handle returns may not attach',
      () => files.requestUpload(omar, 'RETURN_ISSUE', issue, {
        name: 'parcel.pdf', type: 'application/pdf', size: 400,
      }), /cannot attach/);

    eq('and the issue has nothing on it',
      (await files.list(rana, 'RETURN_ISSUE', issue)).length, 0);
  }

  /* ---------------------------------------------------------------- */
  section('A file that is not what it said it was is thrown away');
  {
    const issue = await logIssue('#1006');
    const ticket = await files.requestUpload(rana, 'RETURN_ISSUE', issue, {
      name: 'parcel.pdf', type: 'application/pdf', size: ZIP.length,
    });
    const row = await one<any>(
      `SELECT incoming_key FROM wh_attachments WHERE id=$1`, [ticket.fileId]);
    await store.put(row.incoming_key, ZIP, 'application/pdf');

    await refuses('confirming says what it actually is',
      () => files.confirm(rana, ticket.fileId), /not a JPEG, PNG, WebP or PDF/);

    const after = await one<any>(
      `SELECT status FROM wh_attachments WHERE id=$1`, [ticket.fileId]);
    eq('the row is marked gone', after.status, 'DELETED');
    check('the bytes were removed from the store',
      store.removed.includes(row.incoming_key), store.removed.join(','));
    eq('and the issue shows nothing',
      (await files.list(rana, 'RETURN_ISSUE', issue)).length, 0);
  }

  /* ---------------------------------------------------------------- */
  section('Six is the ceiling, on an issue as anywhere else');
  {
    const issue = await logIssue('#1007');
    for (let i = 1; i <= 6; i++) {
      await attach(rana, issue, `p${i}.pdf`, 'application/pdf', PDF);
    }
    eq('six are on it',
      (await files.list(rana, 'RETURN_ISSUE', issue)).length, 6);

    await refuses('the seventh is refused',
      () => files.requestUpload(rana, 'RETURN_ISSUE', issue, {
        name: 'p7.pdf', type: 'application/pdf', size: PDF.length,
      }), /Up to 6 files/);
  }

  /* ---------------------------------------------------------------- */
  section('Taking one off is still the uploader\u2019s to do');
  {
    const issue = await logIssue('#1008');
    const fileId = await attach(rana, issue, 'parcel.pdf', 'application/pdf', PDF);

    await refuses('somebody else cannot remove it',
      () => files.remove(omar, fileId), /Only whoever attached it/);
    eq('it is still there',
      (await files.list(rana, 'RETURN_ISSUE', issue)).length, 1);

    await files.remove(rana, fileId);
    eq('the uploader can', (await files.list(rana, 'RETURN_ISSUE', issue)).length, 0);

    const row = await one<any>(
      `SELECT status, file_key, deleted_at FROM wh_attachments WHERE id=$1`,
      [fileId]);
    eq('the row stays, marked', row.status, 'DELETED');
    check('with no key left', row.file_key === null, String(row.file_key));
    check('and a time it went', !!row.deleted_at, String(row.deleted_at));
  }

  /* ---------------------------------------------------------------- */
  section('The issue itself is untouched by any of it');
  {
    const issue = await logIssue('#1009');
    await attach(rana, issue, 'parcel.pdf', 'application/pdf', PDF);

    const row = await one<any>(
      `SELECT order_no, shipped, returned, status, legacy_attachment_url
         FROM wh_return_issues WHERE reference=$1`, [issue]);
    eq('the order it was logged against', row.order_no, '#1009');
    eq('what was shipped', row.shipped, '2 Azalea Printed Cotton');
    eq('what came back', row.returned, '1 Azalea Printed Cotton');
    eq('and it is open', row.status, 'Open');
    /* The old Drive-link column. Issues logged before the store existed
       still have one; a new issue must not acquire one. */
    check('no Drive link was invented',
      row.legacy_attachment_url === null, String(row.legacy_attachment_url));
  }

  await wipe();
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) { for (const f of failures) console.log(`  - ${f}`); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
