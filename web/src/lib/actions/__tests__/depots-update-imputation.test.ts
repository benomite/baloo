// #80 — Le formulaire de modification du déposeur ne porte plus les champs
// comptables (catégorie, unité, activité, carte). L'action ne doit donc pas
// les effacer : une correction de titre par le membre garde l'imputation
// posée par le trésorier ou par le lien depuis un camp. Si ce test rougit,
// l'action `updateDepot` relit ces champs dans le formulaire pour un
// non-admin : reprendre les valeurs du dépôt en base à la place.
import { describe, it, expect, vi, beforeEach } from 'vitest';

let role = 'membre';
const updateDepotService = vi.fn();

vi.mock('../../context', () => ({
  getCurrentContext: async () => ({
    userId: 'u-membre',
    groupId: 'g1',
    role,
    scopeUniteIds: [],
    email: 'm@example.org',
    name: 'Membre',
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    const err = new Error('NEXT_REDIRECT') as Error & { url: string };
    err.url = url;
    throw err;
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('../../services/depots', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/depots')>();
  return {
    ...actual,
    getDepot: async () => ({
      id: 'DEP-1',
      submitted_by_user_id: 'u-membre',
      statut: 'a_traiter',
      titre: 'Ancien titre',
      category_id: 'CAT-TRANSPORT',
      unite_id: 'U-LJ',
      carte_id: 'CB-1',
      activite_id: 'ACT-CAMP',
    }),
    updateDepot: (...args: unknown[]) => updateDepotService(...args),
  };
});
vi.mock('../../services/justif-televersements', () => ({ resolveTeleversementsFromForm: vi.fn() }));
vi.mock('@/lib/services/remboursement-ecriture-link', () => ({ setRembsEcritureLink: vi.fn() }));
vi.mock('@/lib/services/inbox-rejets', () => ({ rejectSuggestion: vi.fn() }));
vi.mock('@/lib/actions/remboursements/_helpers', () => ({
  listTresorierEmails: vi.fn(),
  deriveAppUrl: vi.fn(),
}));
vi.mock('@/lib/email/depot', () => ({ sendDepotCreatedEmail: vi.fn() }));
vi.mock('@/lib/log', () => ({ logError: vi.fn() }));

import { updateDepot } from '../depots';

async function submit(fields: Record<string, string>): Promise<string> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  try {
    await updateDepot(fd);
  } catch (err) {
    return (err as { url?: string }).url ?? String(err);
  }
  throw new Error('updateDepot aurait dû rediriger');
}

beforeEach(() => {
  role = 'membre';
  updateDepotService.mockReset();
});

describe('updateDepot — imputation comptable', () => {
  it('le déposeur corrige le titre : catégorie, unité, activité et carte restent en place', async () => {
    const url = await submit({ id: 'DEP-1', titre: 'Nouveau titre', amount: '12,50' });
    expect(url).toBe('/depots/DEP-1?updated=DEP-1');
    expect(updateDepotService).toHaveBeenCalledTimes(1);
    const input = updateDepotService.mock.calls[0][2];
    expect(input).toMatchObject({
      titre: 'Nouveau titre',
      amount_cents: 1250,
      category_id: 'CAT-TRANSPORT',
      unite_id: 'U-LJ',
      carte_id: 'CB-1',
      activite_id: 'ACT-CAMP',
    });
  });

  it('un déposeur ne peut pas changer l’imputation en forgeant le formulaire', async () => {
    await submit({ id: 'DEP-1', titre: 'T', category_id: 'CAT-AUTRE', unite_id: 'U-AUTRE' });
    const input = updateDepotService.mock.calls[0][2];
    expect(input.category_id).toBe('CAT-TRANSPORT');
    expect(input.unite_id).toBe('U-LJ');
  });

  it('le trésorier modifie l’imputation depuis le formulaire', async () => {
    role = 'tresorier';
    await submit({
      id: 'DEP-1',
      titre: 'T',
      category_id: 'CAT-AUTRE',
      unite_id: 'U-AUTRE',
      carte_id: '',
      activite_id: 'ACT-2',
    });
    const input = updateDepotService.mock.calls[0][2];
    expect(input).toMatchObject({
      category_id: 'CAT-AUTRE',
      unite_id: 'U-AUTRE',
      carte_id: null,
      activite_id: 'ACT-2',
    });
  });
});
