// #115 — Reste à encaisser par famille : page « Synthèse des journaux de
// famille » (Comptabilité), lecture seule. Nom de famille et montant
// uniquement ; rien n'est stocké.

import * as cheerio from 'cheerio';
import { withIntranet, type IntranetClient, type IntranetPage } from './client';
import { ALLOWED_PAGES } from './guard';
import { SaisonAbsenteError, aUneListeDeSaison, anneesSaison, trouverOptionSaison, valeursPeriode } from './filtres';
import { currentExercice } from '../services/overview';

export interface LigneFamille {
  famille: string;
  /** Solde en centimes : > 0 = reste dû, < 0 = crédit de la famille. */
  soldeCents: number;
  statut: 'du' | 'credit';
}

export interface ResteAEncaisser {
  saison: string;
  familles: LigneFamille[];
  /** Somme des soldes dus uniquement : les crédits ne se déduisent pas. */
  totalDuCents: number;
}

/** « 1 234,50 € », « -12,00 », « (12,00) », « 12,00 - » → centimes (null si illisible). */
export function parseMontantCents(raw: string): number | null {
  let s = raw.replace(/[\s  €]/g, '');
  if (!/\d/.test(s)) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1);
  }
  if (/^[-−–]/.test(s)) {
    neg = true;
    s = s.slice(1);
  }
  if (/[-−–]$/.test(s)) {
    neg = true;
    s = s.slice(0, -1);
  }
  const m = s.match(/^(\d+)(?:[.,](\d{1,2}))?$/);
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0);
  return neg ? -cents : cents;
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** Lit le tableau des familles. Les soldes nuls et la ligne de total sont ignorés. */
export function parseSyntheseJournauxFamille(html: string): LigneFamille[] {
  const $ = cheerio.load(html);
  for (const table of $('table').toArray()) {
    const rows = $(table).find('tr').toArray();
    for (let h = 0; h < rows.length; h++) {
      const heads = $(rows[h])
        .find('th, td')
        .toArray()
        .map((c) => norm($(c).text()).trim());
      const iNom = heads.findIndex((t) => /famille|nom/.test(t));
      const iSolde = heads.findIndex((t) => /solde|reste|restant|a payer|a encaisser/.test(t));
      if (iNom < 0 || iSolde < 0 || iNom === iSolde) continue;
      const out: LigneFamille[] = [];
      for (const row of rows.slice(h + 1)) {
        const cells = $(row).find('td').toArray();
        if (cells.length <= Math.max(iNom, iSolde)) continue;
        const famille = $(cells[iNom]).text().replace(/\s+/g, ' ').trim();
        if (!famille || /^total/.test(norm(famille))) continue;
        const solde = parseMontantCents($(cells[iSolde]).text());
        if (solde === null || solde === 0) continue;
        out.push({ famille, soldeCents: solde, statut: solde > 0 ? 'du' : 'credit' });
      }
      return out;
    }
  }
  throw new Error('Tableau des familles introuvable dans la Synthèse des journaux de famille.');
}

export function totalDuCents(lignes: LigneFamille[]): number {
  return lignes.reduce((t, l) => (l.soldeCents > 0 ? t + l.soldeCents : t), 0);
}

/**
 * Applique les filtres de la page : la saison (option de la liste déroulante,
 * reconnue par ses années : « 2026-2027 », « 2026/2027 »… ; à défaut, la
 * période 1/09 → 31/08 dans les champs de dates ; sans liste de saison ni
 * dates, la page montre la saison courante et se lit telle quelle) et « masquer
 * les familles au solde nul » (case à cocher dont le nom évoque solde / zéro /
 * nul / masquer). Le postback passe par la garde de lecture seule du client.
 */
export async function filtrerPage(
  client: Pick<IntranetClient, 'postFilter'>,
  page: IntranetPage,
  saison: string,
  aujourdhui: Date = new Date(),
): Promise<IntranetPage> {
  if (!page.form) throw new Error('Page sans formulaire : filtres inapplicables.');
  const $ = cheerio.load(page.html);
  let values: Record<string, string> = {};
  const option = trouverOptionSaison(page.html, saison);
  const seasonSelect = option?.select ?? null;
  if (option) values[option.select] = option.value;
  else {
    const annees = anneesSaison(saison);
    if (annees) values = valeursPeriode(page.form.fields, `${annees.debut}-09-01`, `${annees.fin}-08-31`);
    if (!Object.keys(values).length) {
      if (aUneListeDeSaison(page.html)) throw new SaisonAbsenteError(saison, page.html);
      exigerSaisonCourante(saison, aujourdhui);
    }
  }
  const masque = $('input[type="checkbox"]')
    .toArray()
    .map((el) => $(el).attr('name'))
    .find((n) => n && /(solde|zero|nul|masqu|cach)/i.test(n));
  if (!masque) throw new Error('Case « masquer les soldes nuls » introuvable sur la page.');
  values[masque] = 'on';
  // La case décochée n'est pas dans les champs parsés : on l'ajoute au formulaire local.
  const form = { ...page.form, fields: { ...page.form.fields, [masque]: 'on' } };
  const bouton = $('input[type="submit"], button[type="submit"]')
    .toArray()
    .map((el) => ({ name: $(el).attr('name') ?? '', value: $(el).attr('value') ?? $(el).text() }))
    .find((b) => /(recherch|afficher|valider|btnok|rafraich)/i.test(b.name));
  if (!bouton && !seasonSelect) throw new Error("Bouton d'affichage introuvable : la période ne peut pas être appliquée.");
  return client.postFilter(
    { ...page, form },
    bouton ? { kind: 'search', values, button: bouton } : { kind: 'filter', values, eventTarget: seasonSelect! },
  );
}

function exigerSaisonCourante(saison: string, aujourdhui: Date) {
  const courante = currentExercice(aujourdhui);
  const voulue = anneesSaison(saison);
  if (voulue && `${voulue.debut}-${voulue.fin}` === courante) return;
  throw new Error(
    `La page n'a ni liste de saison ni champs de dates : elle ne montre que la saison courante (${courante}), pas « ${saison} ».`,
  );
}

export async function resteAEncaisser(saison: string): Promise<ResteAEncaisser> {
  return withIntranet(async (client) => {
    const page = await client.getPage(ALLOWED_PAGES.syntheseJournauxFamille);
    const filtree = await filtrerPage(client, page, saison);
    const familles = parseSyntheseJournauxFamille(filtree.html);
    return { saison, familles, totalDuCents: totalDuCents(familles) };
  });
}
