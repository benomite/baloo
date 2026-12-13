// Résultats d'erreur des tools MCP (#131).
//
// Tout échec d'un tool passe par ici : `isError: true` (le client MCP sait
// que l'appel a échoué) + un message qui dit ce qui ne va pas ET quoi faire
// (quel tool ou quel argument utiliser). Ne jamais renvoyer `{ ok: false }`
// ou « Erreur : … » en succès.

export interface ToolErrorResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
}

/** Résultat d'erreur : `message` (ce qui ne va pas) + `hint` (quoi faire). */
export function toolError(message: string, hint?: string): ToolErrorResult {
  const text = hint ? `${message} ${hint}` : message;
  return { content: [{ type: 'text' as const, text }], isError: true };
}

/** Objet introuvable : dit quel tool appeler pour retrouver un identifiant valide. */
export function notFoundError(what: string, id: string | number, listTool?: string): ToolErrorResult {
  return toolError(
    `${what} ${id} introuvable.`,
    listTool
      ? `Vérifie l'identifiant avec ${listTool}.`
      : "Vérifie l'identifiant (il doit appartenir à ton groupe).",
  );
}

/** Action refusée au rôle courant. `allowed` : qui peut le faire, avec sa préposition (« aux trésoriers / RG »). */
export function forbiddenError(action: string, allowed: string): ToolErrorResult {
  return toolError(
    `Accès refusé : ${action} est réservé ${allowed}.`,
    "Demande à une personne de ce rôle de le faire, ou passe par l'app.",
  );
}

/** Argument invalide / manquant : nomme l'argument et ce qui est attendu. */
export function invalidArgError(arg: string, expected: string, received?: unknown): ToolErrorResult {
  const got = received === undefined ? '' : ` Reçu : ${JSON.stringify(received)}.`;
  return toolError(`Argument « ${arg} » invalide : attendu ${expected}.${got}`, 'Corrige cet argument et relance.');
}

/** Combinaison d'arguments invalide (ex. « exactement un de a ou b »). */
export function invalidCombinationError(args: string[], expected: string): ToolErrorResult {
  return toolError(
    `Combinaison d'arguments invalide (${args.join(', ')}) : ${expected}.`,
    'Corrige les arguments et relance.',
  );
}

/** Montant lu dans un argument texte : `{ cents }` ou le résultat d'erreur à renvoyer tel quel. */
export function parseAmountArg(
  arg: string,
  value: string,
  parse: (raw: string) => number,
): { cents: number } | { error: ToolErrorResult } {
  const invalid = { error: invalidArgError(arg, 'un montant au format français, ex. "42,50"', value) };
  try {
    // parseAmount rend NaN (sans lever) sur un texte illisible.
    const cents = parse(value);
    return Number.isFinite(cents) ? { cents } : invalid;
  } catch {
    return invalid;
  }
}

/** Exception d'un service : reprend son message et rappelle quoi faire. */
export function serviceError(err: unknown, hint?: string): ToolErrorResult {
  const msg = err instanceof Error ? err.message : String(err);
  return toolError(msg, hint ?? "Corrige le point signalé puis relance l'outil.");
}
