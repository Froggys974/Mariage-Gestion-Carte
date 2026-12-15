/**
 * Fenêtre d'une chaise du plan de table (toucher une chaise) :
 * - chaise vide : choisir une personne confirmée pas encore placée, ou ajouter quelqu'un à la main ;
 * - chaise occupée : retirer de la chaise, changer de personne, supprimer une personne ajoutée à la main.
 * L'ajout et la suppression à la main sont enregistrés tout de suite (voir PlanEditor).
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { admin } from '~/content/fr';
import { api } from '~/features/admin/islands/api';
import type { PlanFamily, PlanPerson } from '../seating.service';

const t = admin.plan;

interface Props {
  title: string;
  occupant: PlanPerson | undefined;
  /** familles avec seulement les personnes pas encore placées */
  free: PlanFamily[];
  onClose: () => void;
  onSeat: (personId: string) => void;
  onUnseat: () => void;
  onAdded: (guestId: string, families: PlanFamily[]) => void;
  onDeleted: (guestId: string, families: PlanFamily[]) => void;
}

type Same =
  | { kind: 'pending'; invitationId: string; name: string; family: string; status: string }
  | { kind: 'confirmed'; name: string; family: string };

const fullName = (p: { first: string; last: string }) => `${p.first} ${p.last}`.trim();

export default function SeatDialog({
  title,
  occupant,
  free,
  onClose,
  onSeat,
  onUnseat,
  onAdded,
  onDeleted,
}: Props) {
  const [view, setView] = useState<'main' | 'change' | 'add' | 'delete'>(occupant ? 'main' : 'change');
  const [pick, setPick] = useState('');
  const [f, setF] = useState({ first: '', last: '', note: '', email: '', phone: '' });
  const [error, setError] = useState('');
  const [same, setSame] = useState<Same | null>(null);
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // focus sur le premier champ ou bouton de la vue affichée
    panel.current?.querySelector<HTMLElement>('select, input, button:not(.a-dialog__cancel)')?.focus();
  }, [view]);

  const submit = async (extra: { useInvitation?: string; confirmName?: boolean } = {}) => {
    if (!f.first.trim()) {
      setError(t.missingFirst);
      return;
    }
    setBusy(true);
    setError('');
    const r = await api<{ guestId: string; families: PlanFamily[] }>('POST', '/api/admin/plans/people', {
      ...f,
      ...extra,
    });
    setBusy(false);
    if (r.ok) {
      onAdded(r.data.guestId, r.data.families);
      return;
    }
    const ex = r.extra.existing as Record<string, string> | undefined;
    if (r.error === 'same_name_pending' && ex) {
      setSame({
        kind: 'pending',
        invitationId: ex.invitationId ?? '',
        name: ex.name ?? '',
        family: ex.family ?? '',
        status: ex.status ?? '',
      });
    } else if (r.error === 'same_name_confirmed' && ex) {
      setSame({ kind: 'confirmed', name: ex.name ?? '', family: ex.family ?? '' });
    } else if (r.error === 'duplicate') setError(t.duplicateContact);
    else if (r.error === 'invalid') {
      const issues = (r.extra.issues as Array<{ message: string }> | undefined) ?? [];
      const msgs = issues.map((i) => i.message);
      setError(
        msgs.includes('email')
          ? admin.list.emailInvalid
          : msgs.includes('phone')
            ? admin.list.phoneInvalid
            : t.missingFirst,
      );
    } else setError(admin.list.error);
  };

  const remove = async () => {
    if (!occupant) return;
    setBusy(true);
    const r = await api<{ families: PlanFamily[] }>('DELETE', `/api/admin/plans/people/${occupant.id}`);
    setBusy(false);
    if (r.ok) onDeleted(occupant.id, r.data.families);
    else setError(admin.list.error);
  };

  const field = (
    key: keyof typeof f,
    label: string,
    type: 'text' | 'email' | 'tel' = 'text',
    auto: 'off' | 'given-name' | 'family-name' | 'email' | 'tel' = 'off',
  ) => (
    <label class="a-field">
      {label}
      <input
        class="a-input"
        // les types de Preact distinguent chaque valeur de type : l'union entière est refusée
        type={type as 'text'}
        autoComplete={auto}
        value={f[key]}
        maxLength={key === 'note' ? 500 : 200}
        onInput={(e) => {
          setF({ ...f, [key]: (e.target as HTMLInputElement).value });
          setSame(null);
        }}
      />
    </label>
  );

  return (
    <div
      class="a-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="seat-title"
      data-seat-dialog
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div class="a-card a-dialog__panel a-dialog__panel--narrow seat-dlg" ref={panel}>
        <h2 class="a-card__title" id="seat-title">
          {title}
        </h2>

        {occupant && view !== 'add' && (
          <div class="seat-dlg__who">
            <span class="seat-dlg__label">{t.occupant}</span>
            <strong>{fullName(occupant)}</strong>
            {occupant.byHand && <span class="plan__hand">✎ {t.byHandTitle}</span>}
          </div>
        )}

        {view === 'main' && occupant && (
          <div class="seat-dlg__actions">
            <button class="a-btn a-btn--outline" type="button" onClick={onUnseat}>
              {t.unseat}
            </button>
            <button class="a-btn a-btn--outline" type="button" onClick={() => setView('change')}>
              {t.change}
            </button>
            {occupant.byHand && (
              <button class="a-btn a-btn--danger" type="button" onClick={() => setView('delete')}>
                {t.deletePerson}
              </button>
            )}
          </div>
        )}

        {view === 'delete' && occupant && (
          <div class="seat-dlg__actions">
            <p class="seat-dlg__text">{t.confirmDeletePerson(fullName(occupant))}</p>
            <button class="a-btn a-btn--danger" type="button" disabled={busy} onClick={() => void remove()}>
              {t.deleteYes}
            </button>
            <button class="a-btn a-btn--outline" type="button" onClick={() => setView('main')}>
              {t.cancel}
            </button>
          </div>
        )}

        {view === 'change' && (
          <div class="seat-dlg__actions">
            {free.length ? (
              <>
                <label class="a-field">
                  {t.choose}
                  <select
                    class="a-input"
                    value={pick}
                    onChange={(e) => setPick((e.target as HTMLSelectElement).value)}
                  >
                    <option value="">{t.choosePlaceholder}</option>
                    {free.map((fam) => (
                      <optgroup key={fam.key} label={fam.name}>
                        {fam.people.map((p) => (
                          <option key={p.id} value={p.id}>
                            {fullName(p)}
                            {p.byHand ? ' ✎' : ''}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
                <button
                  class="a-btn a-btn--primary"
                  type="button"
                  disabled={!pick}
                  onClick={() => pick && onSeat(pick)}
                >
                  {t.chooseSeat}
                </button>
              </>
            ) : (
              <p class="seat-dlg__text">{t.chooseNone}</p>
            )}
            <button class="a-btn a-btn--outline" type="button" onClick={() => setView('add')}>
              {t.addByHand}
            </button>
          </div>
        )}

        {view === 'add' && (
          <form
            class="seat-dlg__actions"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <p class="a-hint">{t.addByHandHelp}</p>
            {field('first', t.first, 'text', 'given-name')}
            {field('last', t.last, 'text', 'family-name')}
            {field('note', t.note)}
            <div class="seat-dlg__label">{t.contact}</div>
            {field('email', t.email, 'email', 'email')}
            {field('phone', t.phone, 'tel', 'tel')}
            {same?.kind === 'pending' && (
              <div class="seat-dlg__same" role="alert">
                <p>{t.samePending(same.name, same.family, same.status)}</p>
                <button
                  class="a-btn a-btn--primary"
                  type="button"
                  disabled={busy}
                  onClick={() => void submit({ useInvitation: same.invitationId })}
                >
                  {t.samePendingUse}
                </button>
                <button
                  class="a-btn a-btn--outline"
                  type="button"
                  disabled={busy}
                  onClick={() => void submit({ confirmName: true })}
                >
                  {t.sameCreate}
                </button>
              </div>
            )}
            {same?.kind === 'confirmed' && (
              <div class="seat-dlg__same" role="alert">
                <p>{t.sameConfirmed(same.name, same.family)}</p>
                <button
                  class="a-btn a-btn--outline"
                  type="button"
                  disabled={busy}
                  onClick={() => void submit({ confirmName: true })}
                >
                  {t.sameCreate}
                </button>
              </div>
            )}
            {!same && (
              <button class="a-btn a-btn--primary" type="submit" disabled={busy}>
                {busy ? t.adding : t.addAndSeat}
              </button>
            )}
            {error && (
              <div class="a-error" role="status">
                {error}
              </div>
            )}
          </form>
        )}

        {error && view !== 'add' && (
          <div class="a-error" role="status">
            {error}
          </div>
        )}

        <button class="a-btn a-btn--outline a-btn--small a-dialog__cancel" type="button" onClick={onClose}>
          {t.close}
        </button>
      </div>
    </div>
  );
}
