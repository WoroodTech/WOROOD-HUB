/**
 * The paper for one saved transfer or receiving.
 *
 * Laid out as the order template is — the serial at the top, the operation's
 * facts in a row of boxes, the items with a tick box against each, the total,
 * and signature columns at the foot — because they are the same kind of
 * paper: a list somebody walks the shelves with and then signs.
 *
 * Everything on it is read back from the ledger by its number. Printing the
 * posting screen printed whatever was in the form at that moment, which after
 * a successful posting is the start of the next one; a paper that says a
 * transfer moved three Azaleas has to mean the transfer that was saved.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { Card } from '../components/Card';
import { EmptyState, ErrorState, LoadingState } from '../components/States';
import { formatDateTime } from '../lib/format';

interface PaperLine {
  item: string;
  sku: string;
  quantity: number;
  from: string;
  to: string;
}

interface OperationPaper {
  found: boolean;
  kind: string;
  reference: string;
  date: string;
  postedAt: string;
  enteredBy: string;
  from: string;
  to: string;
  note: string;
  orders: string[];
  lines: PaperLine[];
  items: number;
  total: number;
  /** Other operations carrying the same number, if a patch was typed twice. */
  others?: number;
}

/** Which series the serial comes from. The register keeps one per kind. */
const DOC_TYPE: Record<string, string> = {
  Transfer: 'TRANSFER',
  Receiving: 'RECEIVING',
};

function when(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : formatDateTime(iso);
}

export function WarehouseOperationPaper({ initialRef = '' }: {
  /** A number to look up straight away — from the posting screen. */
  initialRef?: string;
}) {
  const [typed, setTyped] = useState(initialRef);
  const [ref, setRef] = useState(initialRef);
  const [serial, setSerial] = useState<string | null>(null);
  const [copy, setCopy] = useState(1);

  /* Arriving from a posting with a number in the link looks up that
     number, rather than showing an empty box next to it. */
  useEffect(() => {
    if (!initialRef) return;
    setTyped(initialRef);
    setRef(initialRef);
    setSerial(null);
  }, [initialRef]);

  const paper = useQuery({
    queryKey: ['wh', 'operation-paper', ref],
    queryFn: () => api<OperationPaper>(
      `/warehouse/operations/paper?ref=${encodeURIComponent(ref)}`),
    enabled: !!ref,
  });

  const p = paper.data;

  /*
   * A serial is taken before printing, and the prints are counted.
   *
   * The same register the patch sheet and the quality notes use: four copies
   * of a transfer paper all look official, and knowing there are four is the
   * difference between a reprint and a piece of paper nobody can account for.
   */
  const reserve = useMutation({
    mutationFn: () => api<{ serial: string }>('/warehouse/documents/reserve', {
      method: 'POST',
      body: {
        type: DOC_TYPE[p?.kind ?? ''] ?? '',
        transaction: p?.reference ?? '',
        ref: p?.reference ?? '',
        units: p?.total ?? 0,
        items: String(p?.items ?? 0),
      },
    }),
    onSuccess: (res) => { setSerial(res.serial); setCopy(1); },
  });

  const recordPrint = useMutation({
    mutationFn: () => api<{ copy: number }>('/warehouse/documents/printed', {
      method: 'POST', body: { serial },
    }),
    onSuccess: (res) => { setCopy(res.copy); window.print(); },
  });

  const find = () => {
    const v = typed.trim();
    if (!v) return;
    setRef(v);
    /* A new paper is a new serial: the one just taken belongs to the
       document it was taken for. */
    setSerial(null);
  };

  return (
    <>
      <div className="no-print">
        <Card title="Which transfer or receiving">
          <div className="formrow">
            <label className="field">
              <span className="field__label">
                Number <span className="field__opt">TRA-00012, a receiving serial, a patch</span>
              </span>
              <input className="input mono" value={typed} maxLength={60} autoFocus
                     onChange={(e) => setTyped(e.target.value)}
                     onKeyDown={(e) => { if (e.key === 'Enter') find(); }} />
            </label>
            <div className="modal__foot" style={{ alignSelf: 'end' }}>
              <button type="button" className="notebtn" disabled={!typed.trim()}
                      onClick={find}>
                Find it
              </button>
            </div>
          </div>

          {p?.found ? (
            <div className="modal__foot">
              {!serial ? (
                <button type="button" className="notebtn"
                        disabled={reserve.isPending || !DOC_TYPE[p.kind]}
                        onClick={() => reserve.mutate()}>
                  {reserve.isPending ? 'Taking a serial…' : 'Take a serial and print'}
                </button>
              ) : (
                <button type="button" className="notebtn"
                        disabled={recordPrint.isPending}
                        onClick={() => recordPrint.mutate()}>
                  {recordPrint.isPending ? 'Recording…' : `Print ${serial}`}
                </button>
              )}
            </div>
          ) : null}

          {reserve.isError ? (
            <p className="notice notice--warn">{(reserve.error as Error)?.message}</p>
          ) : null}
          {recordPrint.isError ? (
            <p className="notice notice--warn">{(recordPrint.error as Error)?.message}</p>
          ) : null}

          {/* Said rather than hidden: a patch somebody typed can sit on more
              than one receiving, and this is the most recent of them. */}
          {p?.found && p.others ? (
            <p className="notice notice--warn">
              {p.others === 1 ? 'One other operation carries' : `${p.others} other operations carry`}
              {' '}this number. This is the most recent one; print the others
              by their own operation key.
            </p>
          ) : null}
        </Card>
      </div>

      {!ref ? null
       : paper.isLoading ? <LoadingState label="Reading the operation" />
       : paper.isError ? (
         <ErrorState error={paper.error} onRetry={() => void paper.refetch()} />
       ) : !p?.found ? (
         <EmptyState title={`Nothing saved as ${ref}`}
                     hint="No transfer or receiving was posted under that number." />
       ) : (
         <article className="otpl">
           <header className="otpl__head">
             <p className="otpl__brand">WOROOD</p>
             <p className="otpl__sub">WOROOD DESIGNS</p>
             <div className="otpl__serial">
               <span>SERIAL #</span>
               <strong>{serial ?? '—'}</strong>
             </div>
           </header>

           <div className="otpl__facts">
             {([
               ['DOCUMENT', p.kind.toUpperCase()],
               ['NUMBER', p.reference || '—'],
               ['DATE', p.date || '—'],
               ['FROM', p.from || (p.kind === 'Receiving' ? 'SUPPLIER' : 'SEVERAL')],
               ['TO', p.to || 'SEVERAL'],
               ['ITEMS', String(p.items)],
               ['TOTAL QUANTITY', String(p.total)],
               ['POSTED BY', p.enteredBy || '—'],
             ] as const).map(([label, value]) => (
               <div className="otpl__fact" key={label}>
                 <span>{label}</span>
                 <strong>{value}</strong>
               </div>
             ))}
           </div>

           {/* The order numbers the movements carry, when they carry any. */}
           {p.orders.length ? (
             <div className="otpl__groups">
               <div className="otpl__fact otpl__fact--wide">
                 <span>ORDERS</span>
                 <strong>{p.orders.join(', ')}</strong>
               </div>
             </div>
           ) : null}

           {/* The note, written once with the operation and read back with
               it. Printed because the reason something was moved is the part
               the receiving side most often asks about. */}
           {p.note ? (
             <div className="otpl__note">
               <span>NOTE</span>
               <p>{p.note}</p>
             </div>
           ) : null}

           <table className="otpl__table">
             <thead>
               <tr>
                 <th>ITEM</th>
                 <th>ITEM CODE</th>
                 <th>FROM</th>
                 <th>TO</th>
                 <th className="is-end">QUANTITY</th>
               </tr>
             </thead>
             <tbody>
               {p.lines.map((l, i) => (
                 <tr key={`${l.item}-${i}`}>
                   <td>
                     {/* Ticked off as each is counted. */}
                     <span className="otpl__tick" aria-hidden="true" />
                     {l.item}
                   </td>
                   <td className="mono">{l.sku || '—'}</td>
                   <td>{l.from || '—'}</td>
                   <td>{l.to || '—'}</td>
                   <td className="is-end mono">{l.quantity}</td>
                 </tr>
               ))}
             </tbody>
           </table>

           <div className="otpl__total">
             <span>TOTAL QUANTITY</span>
             <strong>{p.total}</strong>
           </div>

           <footer className="otpl__sign">
             {/* Signed in the order the goods travel: whoever let them go,
                 whoever took them in, and the warehouse that now holds them. */}
             <div>
               <span>{p.kind === 'Receiving' ? 'DELIVERED BY' : 'RELEASED BY'}</span>
               <small>Posted {when(p.postedAt)}</small>
             </div>
             <div>
               <span>RECEIVED BY</span>
               <small>
                 Copy #{copy} · printed {formatDateTime(new Date().toISOString())}
               </small>
             </div>
             <div>
               <span>WAREHOUSE</span>
               <small>
                 {p.kind} {p.reference || ''} · {p.items} item
                 {p.items === 1 ? '' : 's'} · {p.total} pcs
               </small>
             </div>
           </footer>
         </article>
       )}
    </>
  );
}
