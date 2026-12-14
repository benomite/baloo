import * as cheerio from 'cheerio';
import { fetchHtml, ComptawebSessionExpiredError } from './http';
import type { ComptawebConfig } from './types';

// Solde d'un compte bancaire lu dans Comptaweb (#153), LECTURE SEULE.
//
// Source : la page de rapprochement bancaire (`/rapprochementbancaire?m=1`),
// déjà lue par `cw_list_rapprochement_bancaire`. Elle ne rend que le compte
// choisi dans le select `comptebancaire` (celui de l'action du formulaire) :
// un autre compte n'y a pas de solde, et on ne le devine pas.
//
// Le solde est cherché par son libellé dans le texte de la page
// (« Solde comptable : 1 234,56 € », « Solde du relevé bancaire au
// 30/11/2026 : … »). Rien trouvé → `null`, jamais un zéro inventé.

export type NatureSoldeComptaweb = 'comptable' | 'bancaire';

export interface SoldeCompteComptaweb {
  /** Id du compte affiché (action du formulaire de rapprochement), 0 si absent. */
  idCompte: number;
  libelleCompte: string;
  /** Tous les comptes proposés par le select (id Comptaweb + libellé). */
  comptesProposes: { id: number; libelle: string }[];
  /** Solde lu, en centimes ; null si la page n'en affiche aucun. */
  soldeCentimes: number | null;
  nature: NatureSoldeComptaweb | null;
  /** Date « au JJ/MM/AAAA » annoncée à côté du solde (ISO), si la page en donne une. */
  dateSolde: string | null;
}

const MONTANT = '(-?\\s*\\d[\\d\\s\\u00a0.]*(?:,\\d{1,2})?)';
const DATE = '(?:\\s+au\\s+(\\d{2}\\/\\d{2}\\/\\d{4}))?';
const RE_COMPTABLE = new RegExp(`solde\\s+comptable${DATE}\\s*:?\\s*${MONTANT}\\s*€?`, 'i');
const RE_BANCAIRE = new RegExp(
  `solde\\s+(?:du\\s+)?(?:compte\\s+bancaire|relev[eé](?:\\s+bancaire)?|bancaire)${DATE}\\s*:?\\s*${MONTANT}\\s*€?`,
  'i',
);

function montantCentimes(text: string): number {
  const cleaned = text.replace(/[\s ]/g, '').replace(/\.(?=\d{3}\b)/g, '').replace(',', '.');
  const n = Number(cleaned);
  if (Number.isNaN(n)) throw new Error(`Montant non reconnu : "${text}"`);
  return Math.round(n * 100);
}

function dateIso(fr: string | undefined): string | null {
  const m = fr?.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

export function parseSoldeRapprochementHtml(html: string): SoldeCompteComptaweb {
  const looksLikeLogin =
    /id=["']?kc-page-title|action=["']?[^"']*openid-connect|name=["']?password["']/i.test(html);
  if (looksLikeLogin && !html.includes('form_rapprochement')) {
    throw new ComptawebSessionExpiredError();
  }
  const $ = cheerio.load(html);
  const form = $('#form_rapprochement');
  if (!form.length) {
    throw new Error(
      'Formulaire #form_rapprochement introuvable dans la page — structure Comptaweb a peut-être changé.',
    );
  }

  const idCompte = Number((form.attr('action') ?? '').match(/\/rapprochementbancaire\/update\/(\d+)/)?.[1] ?? 0);
  const select = $('select[name="comptebancaire"]').first();
  const libelleCompte = select.find('option:selected').text().trim() || 'inconnu';
  const comptesProposes = select
    .find('option')
    .toArray()
    .map((o) => ({ id: Number($(o).attr('value')), libelle: $(o).text().replace(/\s+/g, ' ').trim() }))
    .filter((c) => Number.isFinite(c.id) && c.id > 0);

  $('script, style').remove();
  const texte = $('body').text().replace(/[\s ]+/g, ' ');
  const comptable = texte.match(RE_COMPTABLE);
  const bancaire = comptable ? null : texte.match(RE_BANCAIRE);
  const trouve = comptable ?? bancaire;

  return {
    idCompte,
    libelleCompte,
    comptesProposes,
    soldeCentimes: trouve ? montantCentimes(trouve[2]) : null,
    nature: comptable ? 'comptable' : bancaire ? 'bancaire' : null,
    dateSolde: trouve ? dateIso(trouve[1]) : null,
  };
}

export async function fetchSoldeRapprochement(config: ComptawebConfig): Promise<SoldeCompteComptaweb> {
  const html = await fetchHtml(config, '/rapprochementbancaire?m=1');
  return parseSoldeRapprochementHtml(html);
}
