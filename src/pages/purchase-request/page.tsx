import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { useAction } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import { Header } from '../../components/base';
import { Package, FileText, Send, ChevronDown, MessageCircle, Zap, Mail } from 'lucide-react';
import FileUpload from '../../components/base/FileUpload';

// Depuis le 2026-12-18, l'option gratuite (« Normal ») est supprimée : toute
// demande d'achat est traitée en Xpress (15 000 FCFA / XOF, paiement Moneroo).
// La soumission redirige IMMÉDIATEMENT vers le checkout Moneroo — aucune
// demande n'est créée en base avant le paiement confirmé.

export default function PurchaseRequestPage() {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  
  // Get product name from query params if coming from product details
  const productFromQuery = searchParams.get('product') || '';
  const initializeXpressCheckout = useAction(api.payments.initializeXpressCheckout);
  
  const [formData, setFormData] = useState({
    description: productFromQuery,
    quantity: '',
    unit: 'pieces',
    whatsapp: '',
    customerEmail: '',
  });
  
  const [attachment, setAttachment] = useState<string | null>(null);
  
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  // Quantity units - now internationalized
  // NB : appels t() directs (littéraux). Ne pas passer t en paramètre (key: string) => string :
  // la résolution d'overloads de la TFunction typée fait crasher le checker TS.
  const quantityUnits = [
    { value: 'pieces', label: t('units.pieces', 'Pièces') },
    { value: 'kg', label: t('units.kg', 'Kilogrammes') },
    { value: 'tonnes', label: t('units.tonnes', 'Tonnes') },
    { value: 'litres', label: t('units.litres', 'Litres') },
    { value: 'meters', label: t('units.meters', 'Mètres') },
    { value: 'units', label: t('units.units', 'Unités') },
    { value: 'boxes', label: t('units.boxes', 'Cartons') },
    { value: 'pallets', label: t('units.pallets', 'Palettes') },
    { value: 'containers', label: t('units.containers', 'Conteneurs') },
  ];

  const validateForm = () => {
    const newErrors: Record<string, string> = {};
    
    if (!formData.description.trim()) {
      newErrors.description = t('purchase_request.errors.description_required', 'La description est requise');
    }
    
    if (!formData.quantity || Number(formData.quantity) <= 0) {
      newErrors.quantity = t('purchase_request.errors.quantity_invalid', 'La quantité doit être supérieure à 0');
    }
    
    if (!formData.whatsapp.trim()) {
      newErrors.whatsapp = t('purchase_request.errors.whatsapp_required', 'Le numéro WhatsApp est requis');
    }
    
    // Email toujours requis : il reçoit le lien de paiement Moneroo et le
    // suivi de la demande (toutes les demandes sont Xpress payées).
    const email = formData.customerEmail.trim();
    if (!email) {
      newErrors.customerEmail = t('purchase_request.errors.email_required', 'L\'adresse email est requise pour le paiement Xpress');
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      newErrors.customerEmail = t('purchase_request.errors.email_invalid', 'Adresse email invalide');
    }
    
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    if (!validateForm()) return;
    
    setIsSubmitting(true);
    
    try {
      // Flux Xpress direct (unique option depuis le 2026-12-18) : aucune
      // création de demande avant le paiement. Le payload du formulaire est
      // transmis à initializeXpressCheckout (stocké côté serveur sur le doc
      // payments) puis on redirige IMMÉDIATEMENT vers le checkout Moneroo —
      // la demande sera créée uniquement si le paiement est confirmé
      // (cf. convex/paymentsProcessing.ts).
      const checkout = await initializeXpressCheckout({
        description: formData.description,
        quantity: Number(formData.quantity),
        unit: formData.unit,
        whatsapp: formData.whatsapp,
        attachment: attachment || undefined,
        customerEmail: formData.customerEmail.trim(),
      });
      window.location.href = checkout.checkoutUrl;
      // Redirection en cours : conserver isSubmitting (l'écran reste bloqué
      // jusqu'au départ effectif vers Moneroo).
    } catch (error) {
      console.error('Error submitting purchase request:', error);
      setIsSubmitting(false);
      // Échec de l'initialisation du checkout — l'utilisateur reste sur le
      // formulaire, ses données sont conservées (aucune demande créée).
      alert(
        t('purchase_request.errors.xpress_init_failed', "Impossible d'initialiser le paiement Xpress. Vos données sont conservées — veuillez réessayer.")
      );
    }
  };

  const handleChange = (field: string, value: string) => {
    setFormData(prev => ({ ...prev, [field]: value }));
    if (errors[field]) {
      setErrors(prev => ({ ...prev, [field]: '' }));
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-green-50 via-white to-green-50">
      <Header />
      
      {/* Hero Section - Reduced height for better proportions */}
      <div 
        className="relative py-10 sm:py-12"
        style={{
          backgroundImage: 'linear-gradient(to bottom, rgba(0,0,0,0.4), rgba(0,0,0,0.5)), url(https://readdy.ai/api/search-image?query=African%20business%20meeting%20handshake%20professional%20warehouse%20modern%20commerce%20Nigeria%20trading%20deal%20agreement%20suppliers%20b2b%20partnership&width=1200&height=300&seq=purchase-hero&orientation=landscape)',
          backgroundSize: 'cover',
          backgroundPosition: 'center',
        }}
      >
        <div className="max-w-7xl mx-auto px-4 text-center">
          <h1 className="text-2xl sm:text-3xl font-bold text-white mb-2">
            {t('purchase_request.title', 'Publiez une demande d\'achat')}
          </h1>
          <p className="text-base text-white/90 max-w-2xl mx-auto">
            {t('purchase_request.subtitle', 'Recevez rapidement des propositions de fournisseurs qualifiés.')}
          </p>
        </div>
      </div>

      {/* Form Section - Better spacing without overlap */}
      <div className="max-w-3xl mx-auto px-4 py-8 pb-16">
        <div className="bg-white rounded-2xl shadow-xl overflow-hidden">
          {/* Form Header - Better contrast and spacing */}
          <div className="bg-gradient-to-r from-green-50 to-emerald-50 px-6 py-5 border-b border-green-100">
            <p className="text-gray-700 text-center text-sm sm:text-base font-medium">
              {t('purchase_request.form_header', 'Remplissez le formulaire ci-dessous et obtenez des offres des meilleurs fournisseurs')}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="p-6 sm:p-8 space-y-5">
            {/* Description */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2 flex items-center gap-2">
                <FileText className="w-4 h-4 text-green-600" />
                {t('purchase_request.description', 'Description du besoin')}
              </label>
              <input
                type="text"
                value={formData.description}
                onChange={(e) => handleChange('description', e.target.value)}
                placeholder={t('purchase_request.description_placeholder', 'Ex: Machine pure water')}
                className={`w-full px-4 py-3 border rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 transition-all ${
                  errors.description ? 'border-red-300' : 'border-gray-300'
                }`}
              />
              {errors.description && (
                <p className="text-red-500 text-sm mt-1">{errors.description}</p>
              )}
            </div>

            {/* Multimedia Upload: product description video, image, or document (Word/PDF) */}
            <FileUpload
              label={t('purchase_request.attachment', 'Vidéo, image ou document descriptif du produit (optionnel)')}
              value={attachment}
              onChange={(url) => setAttachment(url || null)}
              description={t('purchase_request.attachment_desc', 'Joignez une vidéo descriptive du produit (MP4, WebM, MOV), une image (JPG, PNG) ou un document (PDF, Word)')}
              maxFileSizeMB={20}
              maxVideoFileSizeMB={100}
            />

            {/* Quantity */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2 flex items-center gap-2">
                <Package className="w-4 h-4 text-green-600" />
                {t('purchase_request.quantity', 'Quantité')}
              </label>
              <div className="flex gap-2">
                <input
                  type="number"
                  value={formData.quantity}
                  onChange={(e) => handleChange('quantity', e.target.value)}
                  placeholder="50"
                  className={`flex-1 min-w-0 px-3 sm:px-4 py-3 border rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 transition-all text-sm sm:text-base ${
                    errors.quantity ? 'border-red-300' : 'border-gray-300'
                  }`}
                />
                <div className="relative flex-shrink-0">
                  <select
                    value={formData.unit}
                    onChange={(e) => handleChange('unit', e.target.value)}
                    className="appearance-none w-[90px] sm:w-[100px] px-2 sm:px-3 py-3 pr-8 sm:pr-10 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 bg-white text-sm"
                  >
                    {quantityUnits.map(unit => (
                      <option key={unit.value} value={unit.value}>{unit.label}</option>
                    ))}
                  </select>
                  <ChevronDown className="absolute right-2 sm:right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500 pointer-events-none" />
                </div>
              </div>
              {errors.quantity && (
                <p className="text-red-500 text-sm mt-1">{errors.quantity}</p>
              )}
            </div>

            {/* WhatsApp */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2 flex items-center gap-2">
                <MessageCircle className="w-4 h-4 text-green-600" />
                {t('purchase_request.whatsapp', 'Numéro WhatsApp')}
              </label>
              <input
                type="tel"
                value={formData.whatsapp}
                onChange={(e) => handleChange('whatsapp', e.target.value)}
                placeholder={t('purchase_request.whatsapp_placeholder', '+225 071486XXXX')}
                className={`w-full px-4 py-3 border rounded-lg focus:ring-2 focus:ring-green-500 focus:border-green-500 transition-all ${
                  errors.whatsapp ? 'border-red-300' : 'border-gray-300'
                }`}
              />
              {errors.whatsapp && (
                <p className="text-red-500 text-sm mt-1">{errors.whatsapp}</p>
              )}
            </div>

            {/* Traitement : Xpress unique (l'option gratuite « Normal » a été
                supprimée le 2026-12-18 — plus aucun choix à faire). */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2 flex items-center gap-2">
                <Zap className="w-4 h-4 text-green-600" />
                {t('purchase_request.processing_option', 'Option de traitement')}
              </label>
              <div className="p-4 border border-amber-500 ring-2 ring-amber-500 bg-amber-50 rounded-lg">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-gray-900">
                    {t('purchase_request.processing_xpress', 'Xpress')}
                  </span>
                  <Zap className="w-4 h-4 text-amber-500" />
                </div>
                <p className="text-xs text-gray-500 mt-1">
                  {t('purchase_request.processing_xpress_desc', 'Traitement prioritaire sous 48-72h — 15 000 FCFA')}
                </p>
                <p className="text-xs font-semibold text-amber-600 mt-2">
                  {t('purchase_request.processing_xpress_price', '15 000 FCFA')}
                </p>
              </div>
            </div>

            {/* Email — toujours requis : reçoit le lien de paiement Moneroo
                et le suivi de la demande. */}
            <div>
                <label className="block text-sm font-medium text-gray-700 mb-2 flex items-center gap-2">
                  <Mail className="w-4 h-4 text-amber-600" />
                  {t('purchase_request.email_label', 'Adresse email (paiement Xpress)')}
                </label>
                <input
                  type="email"
                  value={formData.customerEmail}
                  onChange={(e) => handleChange('customerEmail', e.target.value)}
                  placeholder={t('purchase_request.email_placeholder', 'vous@exemple.com')}
                  className={`w-full px-4 py-3 border rounded-lg focus:ring-2 focus:ring-amber-500 focus:border-amber-500 transition-all ${
                    errors.customerEmail ? 'border-red-300' : 'border-gray-300'
                  }`}
                />
                {errors.customerEmail && (
                  <p className="text-red-500 text-sm mt-1">{errors.customerEmail}</p>
                )}
            </div>

            {/* Submit Button */}
            <div className="pt-4">
              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full bg-gradient-to-r from-green-600 to-emerald-600 text-white py-4 px-8 rounded-xl hover:shadow-lg hover:from-green-700 hover:to-emerald-700 transition-all duration-300 font-semibold text-lg flex items-center justify-center gap-2 disabled:opacity-70 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <>
                    <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white"></div>
                    {t('purchase_request.publishing', 'Envoi en cours...')}
                  </>
                ) : (
                  <>
                    <Send className="w-5 h-5" />
                    {t('purchase_request.submit', 'Envoyer ma demande')}
                  </>
                )}
              </button>
            </div>

            {/* Help Text */}
            <p className="text-center text-sm text-gray-500">
              {t('purchase_request.footer', 'Vous serez contacté rapidement par des fournisseurs')}
            </p>
          </form>
        </div>
      </div>
    </div>
  );
}
