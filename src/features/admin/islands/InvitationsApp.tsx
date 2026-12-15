/**
 * Onglet « Invitations » : nouvel envoi, recherche et filtres, sélection et envoi groupé,
 * copie du lien, renvoi (email, WhatsApp, wa.me, SMS), fiche, historique des envois, import / export CSV.
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  admin,
  channel as channelLabels,
  purpose as purposeLabels,
  sendStatus,
  sms,
  status as statusLabels,
  whatsapp,
} from '~/content/fr';
import { SEAT_COUNT } from '~/features/invitation/boot';
import { classifySendError } from '~/features/messaging/send-errors';
import type { WeddingLabels } from '~/features/wedding/wedding';
import { formatDayMonth } from '~/lib/dates';
import type { AdminInvitation, Kpis as KpiData, SameName, SendInfo } from '../invitations.service';
import { api, fold } from './api';
import { CsvImport } from './CsvImport';
import { KPIS_EVENT } from './Kpis';

const t = admin.list;
const fa = admin.failures;
const STATUSES = ['not_sent', 'sent', 'opened', 'started', 'submitted', 'declined'] as const;
const COPIED_MS = 1600;
const SEAT_CHOICES = [1, 2, 3, 4, 5, 6] as const;
const DEFAULT_SEATS = 2;
const TOAST_MS = 3200;

interface Props {
  initial: AdminInvitation[];
  kpis: KpiData;
  publicHost: string;
  /** infos du mariage (texte du message WhatsApp sans API) */
  wedding: WeddingLabels;
  /** l'API WhatsApp de Meta est configurée (envoi automatique) ; sinon seulement wa.me */
  whatsappApi: boolean;
}

type Sort = AdminInvitation[];

/** Cause lisible d'un envoi en échec. */
const reasonOf = (s: SendInfo) => fa.reasons[classifySendError(s.channel, s.error)];

/** Message d'erreur d'une saisie refusée par le serveur. */
function inputError(r: { error: string; extra: Record<string, unknown> }, fallback: string): string {
  const issues = Array.isArray(r.extra.issues) ? (r.extra.issues as Array<{ message?: string }>) : [];
  const has = (m: string) => r.error === m || issues.some((i) => i.message === m);
  if (r.error === 'email_domain') return t.emailDomain(String(r.extra.domain ?? ''));
  if (r.error === 'seats_below_guests') return t.seatsBelowGuests;
  if (has('phone')) return t.phoneInvalid;
  if (has('email')) return t.emailInvalid;
  if (has('contact')) return t.missing;
  return fallback;
}

/** « Vouliez-vous dire … ? » avec deux choix : corriger, ou garder l'adresse saisie. */
function TypoChoice({
  suggestion,
  onFix,
  onKeep,
}: {
  suggestion: string;
  onFix: () => void;
  onKeep: () => void;
}) {
  return (
    <div class="a-typo" role="alert">
      <span class="a-error">{t.emailTypo(suggestion)}</span>
      <button class="a-btn a-btn--primary a-btn--small" type="button" onClick={onFix}>
        {t.emailTypoFix(suggestion)}
      </button>
      <button class="a-btn a-btn--outline a-btn--small" type="button" onClick={onKeep}>
        {t.emailTypoKeep}
      </button>
    </div>
  );
}

/** `min` : personnes ayant déjà répondu (on ne peut pas descendre en dessous). */
function SeatsPicker({
  name,
  value,
  min = 1,
  onChange,
}: {
  name: string;
  value: number;
  min?: number;
  onChange: (n: number) => void;
}) {
  const lastChip = SEAT_CHOICES.length;
  const [custom, setCustom] = useState(value > lastChip);
  const [typed, setTyped] = useState(String(value - 1));
  const field = useRef<HTMLInputElement>(null);
  const minCompanions = Math.max(0, min - 1);

  const pickOther = () => {
    setCustom(true);
    const n = Math.max(value, lastChip + 1, min);
    setTyped(String(n - 1));
    onChange(n);
    window.requestAnimationFrame(() => field.current?.select());
  };
  const type = (raw: string) => {
    setTyped(raw);
    const n = Number(raw);
    if (Number.isInteger(n) && n >= minCompanions && n <= SEAT_COUNT - 1) onChange(n + 1);
  };

  return (
    <fieldset class="seats-pick">
      <legend class="a-field">{t.companions}</legend>
      <div class="seats-pick__chips">
        {SEAT_CHOICES.map((n) => (
          <label class="seats-pick__chip" key={n}>
            <input
              type="radio"
              name={name}
              value={n}
              checked={!custom && value === n}
              disabled={n < min}
              onChange={() => {
                setCustom(false);
                onChange(n);
              }}
            />
            <span>{n === 1 ? t.companionsNone : `+${n - 1}`}</span>
          </label>
        ))}
        <label class="seats-pick__chip">
          <input type="radio" name={name} value="other" checked={custom} onChange={pickOther} />
          <span>{t.companionsOther}</span>
        </label>
      </div>
      {custom && (
        <label class="seats-pick__other">
          <span class="a-field">{t.companionsCount}</span>
          <span class="seats-pick__other-row">
            <span aria-hidden="true">+</span>
            <input
              ref={field}
              class="a-input"
              type="number"
              inputMode="numeric"
              min={minCompanions}
              max={SEAT_COUNT - 1}
              value={typed}
              onInput={(e) => type((e.target as HTMLInputElement).value)}
              onBlur={() => setTyped(String(value - 1))}
            />
            <span class="a-hint">{t.companionsMax(SEAT_COUNT - 1)}</span>
          </span>
        </label>
      )}
      <p class="seats-pick__preview" aria-live="polite">
        <span class="seats-pick__chairs" aria-hidden="true">
          {Array.from({ length: value }, (_, i) => (
            <i key={i} class={i === 0 ? 'is-host' : undefined} />
          ))}
        </span>
        {t.chairsSummary(value)}
      </p>
      {min > 1 && <p class="a-hint">{t.seatsTaken(min)}</p>}
    </fieldset>
  );
}

/** Invité avec un numéro seulement : WhatsApp, SMS, ou rien pour l'instant (envoi plus tard depuis la liste). */
type Via = 'whatsapp' | 'sms' | 'later';

function waLink(w: WeddingLabels, inv: AdminInvitation): string {
  const text = encodeURIComponent(whatsapp.manual(w, inv.first, inv.link));
  return inv.phone
    ? `https://wa.me/${inv.phone.replace(/^\+/, '')}?text=${text}`
    : `https://wa.me/?text=${text}`;
}

/**
 * Ouvre l'appli Messages avec le SMS prêt. « ?&body= » est compris à la fois par iPhone et Android.
 * Ne fonctionne que sur un téléphone (ou un Mac relié à un iPhone).
 */
function smsLink(w: WeddingLabels, inv: AdminInvitation): string {
  return `sms:${inv.phone ?? ''}?&body=${encodeURIComponent(sms.manual(w, inv.first, inv.link))}`;
}

export default function InvitationsApp({
  initial,
  kpis: initialKpis,
  publicHost,
  wedding,
  whatsappApi,
}: Props) {
  const [list, setList] = useState<Sort>(initial);
  const [kpis, setKpis] = useState(initialKpis);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(KPIS_EVENT, { detail: kpis }));
  }, [kpis]);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [channelFilter, setChannelFilter] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [toast, setToast] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const toastTimer = useRef(0);

  const say = (msg: string) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), TOAST_MS);
  };

  const reload = async () => {
    const r = await api<{ invitations: AdminInvitation[]; kpis: KpiData }>('GET', '/api/admin/invitations');
    if (r.ok) {
      setList(r.data.invitations);
      setKpis(r.data.kpis);
    }
  };

  // Les statuts d'envoi évoluent (file d'attente, webhooks) : rafraîchissement discret.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, 15_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest('.a-row__actions')) setMenuId(null);
    };
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, []);

  const visible = useMemo(() => {
    const q = fold(query.trim());
    return list.filter((i) => {
      if (statusFilter === 'send_failed') {
        if (i.lastSend?.status !== 'failed') return false;
      } else if (statusFilter && i.status !== statusFilter) return false;
      if (
        channelFilter === 'none'
          ? i.lastSend !== null
          : channelFilter && i.lastSend?.channel !== channelFilter
      ) {
        return false;
      }
      if (!q) return true;
      return fold(
        `${i.first} ${i.last} ${i.displayName} ${i.email ?? ''} ${i.phone ?? ''} ${i.phoneLabel ?? ''}`,
      ).includes(q);
    });
  }, [list, query, statusFilter, channelFilter]);

  const failures = useMemo(() => list.filter((i) => i.lastSend?.status === 'failed'), [list]);
  const openFiche = (id: string) => {
    setQuery('');
    setStatusFilter('');
    setChannelFilter('');
    setOpenId(id);
    window.requestAnimationFrame(() =>
      document
        .querySelector(`[data-invitation="${id}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' }),
    );
  };

  const replace = (inv: AdminInvitation | null | undefined) => {
    if (inv) setList((l) => l.map((x) => (x.id === inv.id ? inv : x)));
  };

  const send = async (inv: AdminInvitation, channel: 'email' | 'whatsapp' | 'lien' | 'wa_me' | 'sms') => {
    setMenuId(null);
    const r = await api<{ invitation: AdminInvitation }>('POST', `/api/admin/invitations/${inv.id}/send`, {
      channel,
    });
    if (r.ok) {
      replace(r.data.invitation);
      if (channel === 'email' || channel === 'whatsapp') say(t.queued);
      void reload();
    } else say(r.error === 'no_contact' ? t.noChannel : t.error);
  };

  const copy = async (inv: AdminInvitation) => {
    try {
      await navigator.clipboard.writeText(inv.link);
    } catch {
      window.prompt(t.copyTitle, inv.link);
    }
    setCopied(inv.id);
    window.setTimeout(() => setCopied((c) => (c === inv.id ? null : c)), COPIED_MS);
    await send(inv, 'lien');
  };

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allVisibleSelected = visible.length > 0 && visible.every((i) => selected.has(i.id));

  const bulkSend = async (channel: 'email' | 'whatsapp') => {
    const ids = [...selected];
    const r = await api<{ queued: number; skipped: number }>('POST', '/api/admin/send/bulk', {
      ids,
      channel,
    });
    if (r.ok) {
      say(t.bulkQueued(r.data.queued) + (r.data.skipped ? ` ${t.bulkSkipped(r.data.skipped)}` : ''));
      setSelected(new Set());
      void reload();
    } else say(t.error);
  };
  const bulkDelete = async () => {
    const ids = [...selected];
    if (!window.confirm(t.confirmDelete(ids.length))) return;
    const r = await api<{ kpis: KpiData }>('POST', '/api/admin/invitations/delete', { ids });
    if (r.ok) {
      setList((l) => l.filter((i) => !selected.has(i.id)));
      setKpis(r.data.kpis);
      setSelected(new Set());
    } else say(t.error);
  };

  return (
    <div class="inv">
      <NewInvitation
        wedding={wedding}
        whatsappApi={whatsappApi}
        onCreated={(inv, k, msg) => {
          setList((l) => [inv, ...l]);
          setKpis(k);
          say(msg);
        }}
      />

      {failures.length > 0 && (
        <section class="a-alert" aria-labelledby="send-failures-title">
          <h2 class="a-alert__title" id="send-failures-title">
            <span aria-hidden="true">⚠ </span>
            {fa.title(failures.length)}
          </h2>
          <p class="a-alert__help">{fa.help}</p>
          <ul class="a-alert__list">
            {failures.map((inv) => (
              <li key={inv.id} class="a-alert__item">
                <span class="a-alert__who">
                  {inv.first} {inv.last}
                </span>
                <span class="a-alert__why">
                  {channelLabels[inv.lastSend!.channel]} · {reasonOf(inv.lastSend!)}
                </span>
                <button
                  class="a-btn a-btn--outline a-btn--small"
                  type="button"
                  onClick={() => openFiche(inv.id)}
                >
                  {fa.open}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div class="a-toolbar" role="search">
        <input
          class="a-input inv__search"
          type="search"
          placeholder={t.search}
          aria-label={t.search}
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
        />
        <select
          class="a-input inv__filter"
          aria-label={admin.list.cols.status}
          value={statusFilter}
          onChange={(e) => setStatusFilter((e.target as HTMLSelectElement).value)}
        >
          <option value="">{t.filterAll}</option>
          {STATUSES.map((s) => (
            <option value={s} key={s}>
              {statusLabels[s]}
            </option>
          ))}
          <option value="send_failed">{t.filterFailed}</option>
        </select>
        <select
          class="a-input inv__filter"
          aria-label={t.lastChannel}
          value={channelFilter}
          onChange={(e) => setChannelFilter((e.target as HTMLSelectElement).value)}
        >
          <option value="">{t.filterChannelAll}</option>
          <option value="email">{channelLabels.email}</option>
          <option value="whatsapp">{channelLabels.whatsapp}</option>
          <option value="lien">{channelLabels.lien}</option>
          <option value="sms">{channelLabels.sms}</option>
          <option value="none">{t.notSent}</option>
        </select>
        <div class="a-spacer" />
        <button class="a-btn a-btn--outline" type="button" onClick={() => setImportOpen(true)}>
          {t.importCsv}
        </button>
        <a class="a-btn a-btn--outline" href="/api/admin/export/invitations.csv" download>
          {t.exportCsv}
        </a>
      </div>

      {selected.size > 0 && (
        <div class="a-toolbar inv__bulk" role="region" aria-label={t.selected(selected.size)}>
          <span class="a-chip">{t.selected(selected.size)}</span>
          <button class="a-btn a-btn--outline" type="button" onClick={() => bulkSend('email')}>
            {t.bulkEmail}
          </button>
          <button
            class="a-btn a-btn--outline"
            type="button"
            onClick={() => bulkSend('whatsapp')}
            disabled={!whatsappApi}
            title={whatsappApi ? undefined : t.whatsappOff}
          >
            {t.bulkWhatsapp}
          </button>
          <button class="a-btn a-btn--danger" type="button" onClick={bulkDelete}>
            {t.bulkDelete}
          </button>
        </div>
      )}

      <div class="a-list a-list--select">
        <div class="a-list__head">
          <input
            type="checkbox"
            aria-label={t.selectAll}
            checked={allVisibleSelected}
            onChange={() => setSelected(allVisibleSelected ? new Set() : new Set(visible.map((i) => i.id)))}
          />
          <div>{t.cols.guest}</div>
          <div>{t.cols.contact}</div>
          <div>{t.cols.status}</div>
          <div>{t.cols.seats}</div>
          <div />
        </div>
        {visible.length === 0 && <div class="a-empty">{t.empty}</div>}
        {visible.map((inv) => (
          <div key={inv.id} class="inv__item" data-invitation={inv.id}>
            <div class="a-row">
              <input
                type="checkbox"
                aria-label={`${inv.first} ${inv.last}`}
                checked={selected.has(inv.id)}
                onChange={() => toggle(inv.id)}
              />
              <div class="a-row__who">
                <button
                  class="a-row__name"
                  type="button"
                  aria-expanded={openId === inv.id}
                  onClick={() => setOpenId(openId === inv.id ? null : inv.id)}
                >
                  {inv.first} {inv.last}
                </button>
                <span class="a-row__sent">
                  {inv.sentLabel}
                  {inv.lastSend && ` · ${channelLabels[inv.lastSend.channel]} · `}
                  {inv.lastSend && (
                    <span class={inv.lastSend.status === 'failed' ? 'a-error' : undefined}>
                      {sendStatus[inv.lastSend.status]}
                    </span>
                  )}
                </span>
                <span class="a-row__link">
                  {publicHost}/i/{inv.token}
                </span>
              </div>
              <div class="a-row__contact">
                <span>{inv.email || '—'}</span>
                <span>{inv.phoneLabel || '—'}</span>
              </div>
              <div>
                <span class={`a-badge a-badge--${inv.status}`}>{statusLabels[inv.status]}</span>
                {inv.byHand && (
                  <span class="a-badge a-badge--hand" title={t.byHandTitle}>
                    {t.byHand}
                  </span>
                )}
              </div>
              <div class="a-row__seats">
                {inv.seats ? (
                  <>
                    {inv.seats}
                    <span class="a-row__max"> / {inv.maxSeats}</span>
                  </>
                ) : (
                  <span class="a-row__max">{t.seatsPlanned(inv.maxSeats)}</span>
                )}
              </div>
              <div class="a-row__actions">
                <button class="a-row__copy" type="button" title={t.copyTitle} onClick={() => copy(inv)}>
                  {copied === inv.id ? t.copied : t.copy}
                </button>
                <button
                  class="a-row__cycle"
                  type="button"
                  title={t.resendTitle}
                  aria-label={t.resendTitle}
                  aria-haspopup="menu"
                  aria-expanded={menuId === inv.id}
                  onClick={() => setMenuId(menuId === inv.id ? null : inv.id)}
                >
                  ↻
                </button>
                {menuId === inv.id && (
                  <div class="a-menu" role="menu">
                    <button
                      role="menuitem"
                      type="button"
                      disabled={!inv.email}
                      onClick={() => send(inv, 'email')}
                    >
                      {t.resendEmail}
                    </button>
                    <button
                      role="menuitem"
                      type="button"
                      disabled={!inv.phone || !whatsappApi}
                      onClick={() => send(inv, 'whatsapp')}
                      title={whatsappApi ? undefined : t.whatsappOff}
                    >
                      {t.resendWhatsapp}
                    </button>
                    <a
                      role="menuitem"
                      href={waLink(wedding, inv)}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => void send(inv, 'wa_me')}
                    >
                      {t.resendManual}
                    </a>
                    {inv.phone ? (
                      <a role="menuitem" href={smsLink(wedding, inv)} onClick={() => void send(inv, 'sms')}>
                        {t.resendSms}
                      </a>
                    ) : (
                      <button role="menuitem" type="button" disabled>
                        {t.resendSms}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
            {inv.notes.length > 0 && (
              <div class="a-row__note">
                {t.notes}
                {inv.notes.map((n) => `${n.name} — ${n.note}`).join(' · ')}
              </div>
            )}
            {openId === inv.id && (
              <EditPanel
                inv={inv}
                onSaved={(x) => {
                  replace(x);
                  say(t.saved);
                }}
                onConflict={() => {
                  say(t.conflict);
                  void reload();
                }}
                onDeleted={() => {
                  setList((l) => l.filter((i) => i.id !== inv.id));
                  setOpenId(null);
                  void reload();
                }}
              />
            )}
          </div>
        ))}
      </div>
      <div class="a-footnote">{t.footer}</div>

      {importOpen && (
        <CsvImport
          onClose={() => setImportOpen(false)}
          onImported={(msg) => {
            say(msg);
            void reload();
          }}
        />
      )}
      {toast && (
        <div class="a-toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}

function NewInvitation({
  onCreated,
  wedding,
  whatsappApi,
}: {
  onCreated: (inv: AdminInvitation, k: KpiData, msg: string) => void;
  wedding: WeddingLabels;
  whatsappApi: boolean;
}) {
  const [waLinkToOpen, setWaLinkToOpen] = useState<string | null>(null);
  const [smsLinkToOpen, setSmsLinkToOpen] = useState<string | null>(null);
  const empty = { first: '', last: '', email: '', phone: '', maxSeats: DEFAULT_SEATS };
  const [f, setF] = useState(empty);
  // invité avec un numéro seulement : une fenêtre demande WhatsApp (automatique ou wa.me), SMS ou rien
  const [askVia, setAskVia] = useState(false);
  const viaFirst = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (askVia) viaFirst.current?.focus(); // Échap ferme la fenêtre
  }, [askVia]);
  const [sentCount, setSentCount] = useState(0);
  const [hint, setHint] = useState<string>(t.hint);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [typo, setTypo] = useState<string | null>(null);
  // même prénom + nom qu'une invitation existante : on attend « Créer quand même » ou « Annuler »
  const [sameName, setSameName] = useState<{
    existing: SameName;
    confirmEmail: boolean;
    via?: Via;
  } | null>(null);
  const set = (k: keyof typeof f) => (e: Event) => {
    setTypo(null);
    setSameName(null);
    setF({ ...f, [k]: (e.target as HTMLInputElement).value });
  };

  const missing = (fields: typeof f) =>
    !fields.first.trim() || !fields.last.trim() || (!fields.email.trim() && !fields.phone.trim());

  const submit = (e: Event) => {
    e.preventDefault();
    // numéro seul : on demande d'abord comment envoyer (rien ne s'ouvre tant qu'on n'a pas choisi)
    if (!missing(f) && !f.email.trim()) {
      // l'erreur d'un essai précédent ne doit pas rester visible derrière la fenêtre
      setHint(t.hint);
      setError(false);
      setAskVia(true);
    } else void create(f);
  };

  const create = async (
    fields: typeof f,
    {
      confirmEmail = false,
      confirmName = false,
      via,
    }: { confirmEmail?: boolean; confirmName?: boolean; via?: Via } = {},
  ) => {
    if (missing(fields)) {
      setHint(t.missing);
      setError(true);
      return;
    }
    setBusy(true);
    setTypo(null);
    setSameName(null);
    setWaLinkToOpen(null);
    setSmsLinkToOpen(null);
    const phoneOnly = !fields.email.trim();
    const bySms = phoneOnly && via === 'sms';
    // sans email ni API WhatsApp : on ouvre l'onglet tout de suite (pendant le clic), sinon le navigateur le
    // bloquerait après la réponse du serveur ; il recevra le lien wa.me une fois l'invitation créée
    const waTab =
      phoneOnly && via === 'whatsapp' && !whatsappApi ? window.open('about:blank', '_blank') : null;
    const r = await api<{
      invitation: AdminInvitation;
      kpis: KpiData;
      channel: 'email' | 'whatsapp' | 'wa_me' | null;
    }>('POST', '/api/admin/invitations', {
      ...fields,
      // « Rien pour l'instant » : l'invitation est seulement créée, on l'enverra plus tard depuis la liste
      send: !phoneOnly || via === 'whatsapp',
      confirmEmail,
      confirmName,
    });
    setBusy(false);
    if (!r.ok || r.data.channel !== 'wa_me') waTab?.close();
    if (r.ok) {
      const name = `${r.data.invitation.first} ${r.data.invitation.last}`;
      let msg: string;
      if (bySms) {
        // SMS : l'invitation est créée sans envoi automatique ; Messages s'ouvre avec le SMS prêt. Certains
        // navigateurs (Android) refusent d'ouvrir Messages hors d'un clic : le bouton « Ouvrir les SMS » reste là.
        const link = smsLink(wedding, r.data.invitation);
        setSmsLinkToOpen(link);
        window.location.href = link;
        msg = t.createdSms(name);
        const logged = await api<{ invitation: AdminInvitation }>(
          'POST',
          `/api/admin/invitations/${r.data.invitation.id}/send`,
          { channel: 'sms' },
        );
        if (logged.ok) r.data.invitation = logged.data.invitation;
      } else if (r.data.channel === 'wa_me') {
        const link = waLink(wedding, r.data.invitation);
        if (waTab) waTab.location.href = link;
        else setWaLinkToOpen(link); // onglet bloqué : bouton « Ouvrir WhatsApp »
        msg = t.createdWaMe(name);
        const logged = await api<{ invitation: AdminInvitation }>(
          'POST',
          `/api/admin/invitations/${r.data.invitation.id}/send`,
          { channel: 'wa_me' },
        );
        if (logged.ok) r.data.invitation = logged.data.invitation;
      } else {
        msg = r.data.channel ? t.createdAndQueued(name, channelLabels[r.data.channel]) : t.created(name);
      }
      onCreated(r.data.invitation, r.data.kpis, msg);
      setF(empty);
      setSentCount((c) => c + 1);
      setHint(msg);
      setError(false);
    } else if (r.error === 'email_typo') {
      setError(true);
      setHint('');
      setTypo(String(r.extra.suggestion ?? ''));
    } else if (r.error === 'duplicate_name' && r.extra.existing) {
      setError(true);
      setHint('');
      setSameName({ existing: r.extra.existing as SameName, confirmEmail, via });
    } else {
      setError(true);
      setHint(
        r.error === 'duplicate' ? `${t.error} (${fields.email || fields.phone})` : inputError(r, t.missing),
      );
    }
  };

  return (
    <form class="a-card" onSubmit={submit} noValidate>
      <h2 class="a-card__title">{t.newTitle}</h2>
      <div class="a-grid-fields">
        <input
          class="a-input"
          placeholder={t.first}
          aria-label={t.first}
          autocomplete="off"
          value={f.first}
          onInput={set('first')}
        />
        <input
          class="a-input"
          placeholder={t.last}
          aria-label={t.last}
          autocomplete="off"
          value={f.last}
          onInput={set('last')}
        />
        <input
          class="a-input"
          type="email"
          placeholder={t.email}
          aria-label={t.email}
          autocomplete="off"
          value={f.email}
          onInput={set('email')}
        />
        <input
          class="a-input"
          type="tel"
          placeholder={t.phone}
          aria-label={t.phone}
          autocomplete="off"
          value={f.phone}
          onInput={set('phone')}
        />
      </div>
      <SeatsPicker
        key={sentCount}
        name="new-seats"
        value={f.maxSeats}
        onChange={(n) => setF({ ...f, maxSeats: n })}
      />
      {askVia && (
        <div
          class="a-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="via-title"
          onKeyDown={(e) => e.key === 'Escape' && setAskVia(false)}
          // clic sur le fond sombre : comme « Annuler »
          onClick={(e) => e.target === e.currentTarget && setAskVia(false)}
          data-ask-via
        >
          <div class="a-card a-dialog__panel a-dialog__panel--narrow">
            <h2 class="a-card__title" id="via-title">
              {t.sendVia}
            </h2>
            <div class="a-via">
              {(['whatsapp', 'sms', 'later'] as const).map((v, i) => (
                <button
                  key={v}
                  class={v === 'later' ? 'a-btn a-btn--outline a-via__later' : 'a-btn a-btn--primary'}
                  type="button"
                  ref={i === 0 ? viaFirst : undefined}
                  onClick={() => {
                    setAskVia(false);
                    void create(f, { via: v });
                  }}
                >
                  {v === 'whatsapp' ? t.viaWhatsapp : v === 'sms' ? t.viaSms : t.viaLater}
                </button>
              ))}
            </div>
            <button
              class="a-btn a-btn--outline a-btn--small a-dialog__cancel"
              type="button"
              onClick={() => setAskVia(false)}
            >
              {t.cancel}
            </button>
          </div>
        </div>
      )}
      <div class="a-toolbar">
        <button class="a-btn a-btn--primary" type="submit" disabled={busy}>
          {t.send}
        </button>
        <div class={error ? 'a-error' : 'a-hint'} role="status">
          {hint}
        </div>
        {waLinkToOpen && (
          <a class="a-btn a-btn--outline" href={waLinkToOpen} target="_blank" rel="noopener noreferrer">
            {t.openWhatsapp}
          </a>
        )}
        {smsLinkToOpen && (
          <a class="a-btn a-btn--outline" href={smsLinkToOpen} data-open-sms>
            {t.openSms}
          </a>
        )}
      </div>
      {typo && (
        <TypoChoice
          suggestion={typo}
          onFix={() => {
            const fixed = { ...f, email: typo };
            setF(fixed);
            void create(fixed);
          }}
          onKeep={() => void create(f, { confirmEmail: true })}
        />
      )}
      {sameName && (
        <div class="a-typo" role="alert" data-same-name>
          <span class="a-error">
            {t.sameName(
              sameName.existing.name,
              sameName.existing.family,
              sameName.existing.firstSentAt ? formatDayMonth(new Date(sameName.existing.firstSentAt)) : null,
            )}
          </span>
          <button class="a-btn a-btn--outline a-btn--small" type="button" onClick={() => setSameName(null)}>
            {t.sameNameCancel}
          </button>
          <button
            class="a-btn a-btn--primary a-btn--small"
            type="button"
            disabled={busy}
            onClick={() =>
              void create(f, { confirmEmail: sameName.confirmEmail, confirmName: true, via: sameName.via })
            }
          >
            {t.sameNameCreate}
          </button>
        </div>
      )}
    </form>
  );
}

function EditPanel({
  inv,
  onSaved,
  onConflict,
  onDeleted,
}: {
  inv: AdminInvitation;
  onSaved: (x: AdminInvitation) => void;
  onConflict: () => void;
  onDeleted: () => void;
}) {
  const [f, setF] = useState({
    first: inv.first,
    last: inv.last,
    email: inv.email ?? '',
    phone: inv.phoneLabel ?? '',
    displayName: inv.displayName,
    maxSeats: inv.maxSeats,
    agreement: inv.agreement,
  });
  const [err, setErr] = useState('');
  const [typo, setTypo] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: Event) => {
    setTypo(null);
    setF({ ...f, [k]: (e.target as HTMLInputElement).value });
  };

  const save = (e: Event) => {
    e.preventDefault();
    void persist(f, false);
  };

  const persist = async (fields: typeof f, confirmEmail: boolean) => {
    setTypo(null);
    const r = await api<{ invitation: AdminInvitation }>('PATCH', `/api/admin/invitations/${inv.id}`, {
      first: fields.first,
      last: fields.last,
      email: fields.email.trim() || null,
      phone: fields.phone.trim() || null,
      displayName: fields.displayName,
      maxSeats: fields.maxSeats,
      agreement: fields.agreement,
      confirmEmail,
      expectedUpdatedAt: inv.updatedAt,
    });
    if (r.ok) {
      setErr('');
      onSaved(r.data.invitation);
    } else if (r.status === 409) onConflict();
    else if (r.error === 'email_typo') {
      setErr('');
      setTypo(String(r.extra.suggestion ?? ''));
    } else setErr(inputError(r, t.error));
  };
  const remove = async () => {
    if (!window.confirm(t.confirmDelete(1))) return;
    const r = await api('DELETE', `/api/admin/invitations/${inv.id}`);
    if (r.ok) onDeleted();
  };

  return (
    <form class="a-row__extra" onSubmit={save} noValidate>
      <div class="a-grid-fields">
        <label class="a-field">
          {t.first}
          <input class="a-input" value={f.first} onInput={set('first')} />
        </label>
        <label class="a-field">
          {t.last}
          <input class="a-input" value={f.last} onInput={set('last')} />
        </label>
        <label class="a-field">
          {t.email}
          <input class="a-input" type="email" value={f.email} onInput={set('email')} />
        </label>
        <label class="a-field">
          {t.phone}
          <input class="a-input" type="tel" value={f.phone} onInput={set('phone')} />
        </label>
        <label class="a-field">
          {t.displayName}
          <input class="a-input" value={f.displayName} onInput={set('displayName')} />
        </label>
        <label class="a-field">
          {t.agreement}
          <select class="a-input" value={f.agreement} onChange={set('agreement')}>
            <option value="invite">{t.agreementInvite}</option>
            <option value="invitee">{t.agreementInvitee}</option>
          </select>
        </label>
      </div>
      <SeatsPicker
        name={`seats-${inv.id}`}
        value={f.maxSeats}
        min={Math.max(1, inv.seats)}
        onChange={(n) => setF({ ...f, maxSeats: n })}
      />
      {err && <p class="a-error">{err}</p>}
      {typo && (
        <TypoChoice
          suggestion={typo}
          onFix={() => {
            const fixed = { ...f, email: typo };
            setF(fixed);
            void persist(fixed, false);
          }}
          onKeep={() => void persist(f, true)}
        />
      )}
      <div class="a-toolbar">
        <button class="a-btn a-btn--primary" type="submit">
          {t.save}
        </button>
        <div class="a-spacer" />
        <button class="a-btn a-btn--danger" type="button" onClick={remove}>
          {t.delete}
        </button>
      </div>
      <div class="a-field">{t.history}</div>
      {inv.history.length === 0 ? (
        <p class="a-hint">{t.noHistory}</p>
      ) : (
        <ul class="a-history">
          {inv.history.map((h) => (
            <li key={h.id}>
              <time dateTime={h.at}>{h.atLabel}</time>
              <span>{channelLabels[h.channel]}</span>
              <span>{purposeLabels[h.purpose]}</span>
              <span class={h.status === 'failed' ? 'a-error' : ''}>{sendStatus[h.status]}</span>
              {h.status === 'failed' && <span class="a-error">{reasonOf(h)}</span>}
              {h.error && (
                <span class="a-hint">
                  {fa.detail}
                  {h.error}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
