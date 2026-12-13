'use server';

import { redirect } from 'next/navigation';
import { resolveAppUrl } from '../app-url';
import { getCurrentContext } from '../context';
import { ADMIN_ROLES } from '../auth/access';
import { RELANCE_FORBIDDEN_MESSAGE, sendRelanceJustificatif } from '../services/relances';

const deriveAppUrl = resolveAppUrl;

export async function sendRelance(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!(ADMIN_ROLES as readonly string[]).includes(ctx.role)) {
    redirect('/?error=' + encodeURIComponent(RELANCE_FORBIDDEN_MESSAGE));
  }

  const ecritureId = (formData.get('ecriture_id') as string | null)?.trim() ?? '';
  const destinataire = (formData.get('destinataire') as string | null)?.trim() ?? '';
  const customMessage = (formData.get('message') as string | null)?.trim() || null;
  const back = `/ecritures/${ecritureId}`;

  try {
    await sendRelanceJustificatif(
      { groupId: ctx.groupId, role: ctx.role, inviterName: ctx.name },
      { ecritureId, destinataire, message: customMessage, appUrl: await deriveAppUrl() },
    );
  } catch (err) {
    redirect(`${back}?error=` + encodeURIComponent(err instanceof Error ? err.message : String(err)));
  }

  redirect(`${back}?relanced=` + encodeURIComponent(destinataire));
}
