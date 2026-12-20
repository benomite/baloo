// #181 — État de la connexion Intranet : la session (cookie) et la connexion
// arrêtée sur la demande de code de double authentification.
//
// Sur Vercel, `/tmp` est propre à chaque instance : la relance avec `code`
// peut tomber sur une autre instance, et chaque démarrage à froid perdrait la
// session (donc un nouveau code à demander). On garde donc cet état en base,
// chiffré avec CREDENTIALS_KEY (un cookie de session vaut un mot de passe).
// Sans CREDENTIALS_KEY (dev local), repli sur le fichier de session-store.

import { getDb } from '../db';
import { decryptSecret, encryptSecret } from '../crypto/secret-box';
import { clearStoredState, readStoredState, writeStoredState } from '../comptaweb/session-store';

export async function ensureEtatConnexionSchema(): Promise<void> {
  await getDb().exec(`
    CREATE TABLE IF NOT EXISTS intranet_etat_connexion (
      cle TEXT PRIMARY KEY,
      data_encrypted TEXT NOT NULL,
      saved_at TEXT NOT NULL
    );
  `);
}

const enBase = () => !!process.env.CREDENTIALS_KEY;

export async function lireEtat<T>(cle: string, ttlMs: number): Promise<T | null> {
  if (!enBase()) return readStoredState<T>(cle, ttlMs);
  await ensureEtatConnexionSchema();
  const row = await getDb()
    .prepare('SELECT data_encrypted, saved_at FROM intranet_etat_connexion WHERE cle = ?')
    .get<{ data_encrypted: string; saved_at: string }>(cle);
  if (!row?.data_encrypted) return null;
  const age = Date.now() - new Date(row.saved_at).getTime();
  if (Number.isNaN(age) || age > ttlMs) return null;
  try {
    return JSON.parse(decryptSecret(row.data_encrypted)) as T;
  } catch {
    return null; // clé changée ou ligne abîmée : comme s'il n'y avait rien
  }
}

export async function ecrireEtat(cle: string, data: unknown): Promise<void> {
  if (!enBase()) return writeStoredState(cle, data);
  await ensureEtatConnexionSchema();
  await getDb()
    .prepare(
      `INSERT INTO intranet_etat_connexion (cle, data_encrypted, saved_at) VALUES (?, ?, ?)
       ON CONFLICT(cle) DO UPDATE SET data_encrypted = excluded.data_encrypted, saved_at = excluded.saved_at`,
    )
    .run(cle, encryptSecret(JSON.stringify(data)), new Date().toISOString());
}

/** Vide l'état (ligne gardée, contenu vidé : pas de DELETE). */
export async function effacerEtat(cle: string): Promise<void> {
  if (!enBase()) return clearStoredState(cle);
  await ensureEtatConnexionSchema();
  await getDb()
    .prepare('UPDATE intranet_etat_connexion SET data_encrypted = ?, saved_at = ? WHERE cle = ?')
    .run('', new Date().toISOString(), cle);
}
