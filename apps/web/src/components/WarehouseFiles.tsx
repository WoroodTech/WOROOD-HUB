/**
 * Files on a return issue or a movement.
 *
 * Three steps per file — ask for a URL, put the bytes straight into S3, tell
 * the API to look at what arrived. The bytes never pass through the API, and
 * every download link here was issued moments ago after a check of who is
 * asking.
 *
 * This replaces a text box asking for a Drive link. A link meant the picture
 * lived in somebody's own Drive, was readable by anybody who had the link,
 * and broke when that person left or tidied up — on a return dispute, which
 * is exactly when the photograph matters.
 *
 * Two ways in, one store. `WarehouseFiles` attaches to something that already
 * exists. `StagedFiles` holds the pictures somebody picked while filling in a
 * form that has nothing to attach to yet; the form saves first and then sends
 * them through the very same three steps. There is no second store, no draft
 * subject and no row written before the thing it belongs to exists.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { Icon } from './Icon';

export type FileSubject = 'return-issue' | 'movement';

interface WarehouseFile {
  id: string;
  name: string;
  bytes: number;
  contentType: string;
  url: string;
  thumbUrl: string | null;
  uploadedAt: string;
  canRemove: boolean;
}

interface UploadTicket {
  fileId: string;
  uploadUrl: string;
  headers: Record<string, string>;
}

/** Exactly what the server accepts. Offering more lets somebody pick a file,
 *  watch it be refused after the fact, and see only its absence. */
export const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';

/** The same list, as a list. The server checks it too; this only means the
 *  answer arrives before anything is uploaded. */
const ACCEPTED_TYPES = ACCEPT.split(',');

/** Both mirror `attachments.service.ts`. The server is still the authority —
 *  these exist so a refusal arrives while the file is still being chosen. */
export const MAX_FILES = 6;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/* ========================================================= one file ====== */

/**
 * Why a picked file cannot be sent, or null if it can.
 *
 * Worded the way the server words it, because the same file refused in two
 * different sentences reads like two different problems.
 */
export function refuseFile(file: File): string | null {
  if (!ACCEPTED_TYPES.includes(file.type)) {
    return `${file.name} is not a JPEG, PNG, WebP or PDF.`;
  }
  if (file.size <= 0) return `${file.name} is empty.`;
  if (file.size > MAX_UPLOAD_BYTES) return `${file.name} is larger than 10 MB.`;
  return null;
}

/**
 * The three steps, for one file, against a subject that exists.
 *
 * Used by both ways in, so a photograph attached while logging an issue and
 * one attached afterwards travel the same path and land in the same place.
 */
export async function sendFile(
  kind: FileSubject, subjectId: string, file: File,
): Promise<string> {
  const ticket = await api<UploadTicket>(
    `/warehouse/attachments/${kind}/${encodeURIComponent(subjectId)}`, {
      method: 'POST',
      body: { name: file.name, type: file.type, size: file.size },
    });

  const put = await fetch(ticket.uploadUrl, {
    method: 'PUT', headers: ticket.headers, body: file,
  });
  if (!put.ok) throw new Error(`${file.name} could not be uploaded.`);

  await api(`/warehouse/attachments/file/${ticket.fileId}/confirm`,
            { method: 'POST' });
  return ticket.fileId;
}

/* ====================================================== staged files ====== */

/** A file somebody has picked, waiting for the thing it belongs to. */
export interface StagedFile {
  /** Local only, for React. Nothing is written server-side until it is sent. */
  key: string;
  file: File;
  /** An object URL for images, so the picture can be seen before it is sent. */
  preview: string | null;
}

let staged = 0;

/**
 * Add what was picked to what is already waiting.
 *
 * Pure, and it refuses rather than silently dropping: picking seven files
 * when six is the limit should say so, not quietly keep the first six.
 */
export function stageFiles(
  current: StagedFile[], picked: File[],
): { files: StagedFile[]; error: string | null } {
  const out = [...current];
  for (const file of picked) {
    const no = refuseFile(file);
    if (no) return { files: out, error: no };
    if (out.length >= MAX_FILES) {
      return { files: out, error: `Up to ${MAX_FILES} files here.` };
    }
    out.push({
      key: `staged-${++staged}`,
      file,
      preview: file.type === 'application/pdf'
        ? null
        /* Guarded: jsdom and a server render have no object URLs, and a
           preview is not worth a crash. */
        : (typeof URL !== 'undefined' && URL.createObjectURL
           ? URL.createObjectURL(file) : null),
    });
  }
  return { files: out, error: null };
}

/** Give back the previews. A form left open with six photographs in it holds
 *  six decoded images until the tab closes otherwise. */
export function releaseStaged(files: StagedFile[]): void {
  for (const f of files) {
    if (f.preview && typeof URL !== 'undefined' && URL.revokeObjectURL) {
      URL.revokeObjectURL(f.preview);
    }
  }
}

/**
 * Pictures chosen before there is anything to attach them to.
 *
 * Shown with the same list, the same thumbnails and the same wording as the
 * saved ones, because to whoever is filling in the form they are the same
 * photographs — the only difference is that these have not been sent yet.
 */
export function StagedFiles({ files, onChange, hint, disabled = false }: {
  files: StagedFile[];
  onChange: (files: StagedFile[]) => void;
  hint?: string;
  disabled?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);

  const add = (picked: FileList | null) => {
    if (!picked?.length) return;
    const r = stageFiles(files, Array.from(picked));
    setError(r.error);
    if (r.files.length !== files.length) onChange(r.files);
  };

  const drop = (key: string) => {
    const gone = files.filter((f) => f.key === key);
    releaseStaged(gone);
    setError(null);
    onChange(files.filter((f) => f.key !== key));
  };

  return (
    <div className="field">
      <span className="field__label">
        Photographs{' '}
        <span className="field__opt">
          {hint ?? 'attached once this is saved'}
        </span>
      </span>

      {files.length ? (
        <ul className="filelist">
          {files.map((f) => (
            <li key={f.key} className="filelist__item">
              {f.preview ? (
                <span className="filelist__thumb">
                  <img src={f.preview} alt="" />
                </span>
              ) : (
                <span className="filelist__thumb filelist__thumb--doc">PDF</span>
              )}
              <div className="filelist__meta">
                <span>{f.file.name}</span>
                <span className="muted">
                  {f.file.size ? `${Math.round(f.file.size / 1024)} KB` : ''}
                </span>
              </div>
              <button type="button" className="linkbtn" disabled={disabled}
                      onClick={() => drop(f.key)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nothing attached.</p>
      )}

      {error ? <p className="state state--error">{error}</p> : null}

      <label className="btn btn--ghost btn--sm filelist__add">
        <Icon name="plus" size={13} /> Attach a photo
        <input type="file" hidden multiple disabled={disabled}
               accept={ACCEPT}
               onChange={(e) => {
                 add(e.target.files);
                 /* Cleared so the same file can be picked again. */
                 e.target.value = '';
               }} />
      </label>
    </div>
  );
}

/* ======================================================= saved files ====== */

export function WarehouseFiles({ kind, subjectId, canAttach = true }: {
  kind: FileSubject;
  /** The sheet's own identifier — an Issue ID, a patch number. */
  subjectId: string;
  canAttach?: boolean;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const key = ['wh', 'files', kind, subjectId];

  const files = useQuery({
    queryKey: key,
    queryFn: () => api<WarehouseFile[]>(
      `/warehouse/attachments/${kind}/${encodeURIComponent(subjectId)}`),
    enabled: !!subjectId,
  });

  const add = async (picked: FileList | null) => {
    if (!picked?.length) return;
    setBusy(true);
    setError(null);
    try {
      for (const file of Array.from(picked)) {
        /* Refused here as well as by the server, so a .zip is named before
           anything is sent rather than after a round trip. */
        const no = refuseFile(file);
        if (no) throw new Error(no);
        await sendFile(kind, subjectId, file);
      }
      void qc.invalidateQueries({ queryKey: key });
    } catch (e: any) {
      /* With the reason. A refused type, a file too big and a network drop
         all looked identical as "could not be uploaded", and the only way to
         tell them apart was to try again and watch. */
      setError(e?.message ?? 'The file could not be uploaded.');
      /* Whatever did go up is already there; show it rather than leaving the
         list behind what the store holds. */
      void qc.invalidateQueries({ queryKey: key });
    } finally {
      setBusy(false);
    }
  };

  const remove = useMutation({
    mutationFn: (fileId: string) =>
      api(`/warehouse/attachments/file/${fileId}`, { method: 'DELETE' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: key }); },
    onError: (e: any) => setError(e?.message ?? 'That could not be removed.'),
  });

  const list = files.data ?? [];

  return (
    <div className="field">
      <span className="field__label">
        Photographs <span className="field__opt">what arrived, and its state</span>
      </span>

      {list.length ? (
        <ul className="filelist">
          {list.map((f) => (
            <li key={f.id} className="filelist__item">
              {f.thumbUrl ? (
                <a href={f.url} target="_blank" rel="noreferrer"
                   className="filelist__thumb">
                  <img src={f.thumbUrl} alt="" loading="lazy" />
                </a>
              ) : (
                <span className="filelist__thumb filelist__thumb--doc">PDF</span>
              )}
              <div className="filelist__meta">
                <a href={f.url} target="_blank" rel="noreferrer">{f.name}</a>
                <span className="muted">
                  {f.bytes ? `${Math.round(f.bytes / 1024)} KB` : ''}
                </span>
              </div>
              {f.canRemove ? (
                <button type="button" className="linkbtn"
                        disabled={remove.isPending}
                        onClick={() => remove.mutate(f.id)}>
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nothing attached.</p>
      )}

      {error ? <p className="state state--error">{error}</p> : null}

      {canAttach ? (
        <label className="btn btn--ghost btn--sm filelist__add">
          <Icon name="plus" size={13} /> {busy ? 'Uploading…' : 'Attach a photo'}
          <input type="file" hidden multiple disabled={busy}
                 accept={ACCEPT}
                 onChange={(e) => {
                   void add(e.target.files);
                   /* Cleared so the same file can be picked again. */
                   e.target.value = '';
                 }} />
        </label>
      ) : null}
    </div>
  );
}
