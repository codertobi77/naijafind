import { useTranslation } from 'react-i18next';

/**
 * Badge de l'option de traitement d'une demande d'achat : l'option choisie
 * est toujours identifiable dans le dashboard.
 * - Xpress (payante, 48-72h) : badge ambre mis en avant ;
 * - Normal (gratuite, 1 à 2 semaines) : badge gris discret.
 * Les demandes antérieures sans processingOption sont traitées comme Normal
 * (sémantique du schéma, cohérente avec la page de détail).
 * NB : clé littérale — ne pas passer une clé dynamique à t() (cf. StatusBadge).
 */
export function ProcessingOptionBadge({ option }: { option: string | undefined }) {
  const { t } = useTranslation();

  if (option === 'xpress') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-800">
        <i className="ri-flashlight-line" />
        {t('supplierFlow.processing_xpress_badge')}
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-1 text-xs font-medium text-gray-600">
      <i className="ri-time-line" />
      {t('supplierFlow.processing_normal_badge')}
    </span>
  );
}

export default ProcessingOptionBadge;
