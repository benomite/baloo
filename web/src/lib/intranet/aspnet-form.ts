// Formulaire ASP.NET WebForms : on reprend tous les champs du formulaire de la
// page (dont __VIEWSTATE, __VIEWSTATEGENERATOR, __EVENTVALIDATION), on applique
// les valeurs voulues, puis on déclare la cible du postback.

import * as cheerio from 'cheerio';

export interface AspNetForm {
  action: string | null;
  fields: Record<string, string>;
}

export function parseAspNetForm(html: string): AspNetForm {
  const $ = cheerio.load(html);
  const form = $('form').first();
  if (!form.length) throw new Error('Aucun formulaire ASP.NET dans la page.');
  const fields: Record<string, string> = {};
  form.find('input, select, textarea').each((_, el) => {
    const $el = $(el);
    const name = $el.attr('name');
    if (!name) return;
    const tag = (el as { tagName?: string }).tagName?.toLowerCase();
    const type = ($el.attr('type') ?? 'text').toLowerCase();
    if (type === 'submit' || type === 'button' || type === 'image' || type === 'file') return;
    if ((type === 'checkbox' || type === 'radio') && $el.attr('checked') === undefined) return;
    if (tag === 'select') {
      const selected = $el.find('option[selected]').first();
      const opt = selected.length ? selected : $el.find('option').first();
      fields[name] = opt.attr('value') ?? opt.text();
      return;
    }
    fields[name] = $el.attr('value') ?? (tag === 'textarea' ? $el.text() : '');
  });
  return { action: form.attr('action') ?? null, fields };
}

/** Corps du postback : champs cachés repris + valeurs appliquées + cible. */
export function buildPostbackBody(
  form: AspNetForm,
  opts: {
    values?: Record<string, string>;
    /** Cible d'un __doPostBack (liste déroulante, lien). */
    eventTarget?: string;
    /**
     * Bouton submit cliqué (nom=valeur), alternative à eventTarget. #193 — un
     * bouton image (`<input type="image">`) se poste comme le fait un
     * navigateur : `nom.x` et `nom.y`, sans `nom=valeur` (sinon ASP.NET ne
     * voit pas le clic et réaffiche la page).
     */
    button?: { name: string; value: string; image?: boolean };
  },
): URLSearchParams {
  const body = new URLSearchParams();
  const merged: Record<string, string> = { ...form.fields, ...(opts.values ?? {}) };
  merged['__EVENTTARGET'] = opts.eventTarget ?? '';
  merged['__EVENTARGUMENT'] = '';
  for (const [k, v] of Object.entries(merged)) body.set(k, v);
  if (opts.button?.image) {
    body.set(`${opts.button.name}.x`, '1');
    body.set(`${opts.button.name}.y`, '1');
  } else if (opts.button) body.set(opts.button.name, opts.button.value);
  return body;
}

/** Tous les contrôles déclencheurs de ce postback (pour la garde) : cible ET bouton. */
export function postbackControls(opts: { eventTarget?: string; button?: { name: string } }): string[] {
  const out: string[] = [];
  if (opts.eventTarget) out.push(opts.eventTarget);
  if (opts.button) out.push(opts.button.name);
  return out;
}
