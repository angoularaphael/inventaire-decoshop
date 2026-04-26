// Server-side Gemini helper — called by /api/analyze/* routes
const DEFAULT_MODEL = 'gemini-2.5-flash';

// Astro/Vite expose .env via import.meta.env. Fallback to process.env for build/runtime.
function readEnv(name) {
  try {
    const v = import.meta.env?.[name];
    if (v !== undefined && v !== null && v !== '') return String(v);
  } catch {}
  const p = process.env?.[name];
  return p !== undefined && p !== null ? String(p) : '';
}

// Aligned on the MCD article schema (cf. mcd_mld.md §2)
const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    categorie:    { type: 'STRING' },
    marque:       { type: 'STRING' },
    modele:       { type: 'STRING' },
    description:  { type: 'STRING' },
    code_barres:  { type: 'STRING' },
    couleur:      { type: 'STRING' },
    ref_couleur:  { type: 'STRING' },
    taille:       { type: 'STRING' },
    taille_canape:{ type: 'STRING' },
    prix_achat:   { type: 'NUMBER' },
    prix_vente:   { type: 'NUMBER' },
  },
};

export function hasServerKey() {
  return !!readEnv('GEMINI_API_KEY').trim();
}

export function resolveKey(overrideKey) {
  const k = (overrideKey || '').trim();
  if (k) return k;
  const envKey = readEnv('GEMINI_API_KEY').trim();
  if (envKey) return envKey;
  throw new Error("Aucune clé Gemini configurée (ni serveur ni navigateur).");
}

export function resolveModel(overrideModel) {
  return (overrideModel || readEnv('GEMINI_MODEL') || DEFAULT_MODEL).trim();
}

function friendlyGeminiError(status, body) {
  const msg = body?.error?.message || '';
  if (/leaked|reported as leaked/i.test(msg)) {
    return "Clé Gemini révoquée par Google (signalée comme exposée). Créez-en une nouvelle sur aistudio.google.com/app/apikey.";
  }
  if (status === 403 || /API_KEY_INVALID|API key not valid/i.test(msg)) {
    return "Clé Gemini invalide ou non autorisée. Vérifiez la clé dans .env ou Paramètres.";
  }
  if (status === 429 || /quota|RESOURCE_EXHAUSTED/i.test(msg)) {
    return "Quota Gemini dépassé. Attendez quelques minutes ou changez de clé.";
  }
  if (status === 400 && /SAFETY|blocked/i.test(msg)) {
    return "Image bloquée par les filtres de sécurité Gemini.";
  }
  return msg ? `Gemini: ${msg.slice(0, 200)}` : `Gemini erreur ${status}`;
}

async function callGemini({ parts, apiKey, model }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ parts }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0.2,
    },
  };
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let parsed = null;
    try { parsed = await res.json(); } catch {}
    throw new Error(friendlyGeminiError(res.status, parsed));
  }
  const json = await res.json();
  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Réponse Gemini vide ou bloquée.');
  try { return JSON.parse(text); }
  catch { throw new Error('Réponse Gemini non-JSON : ' + text.slice(0, 200)); }
}

export async function analyzeImage({ base64DataUrl, apiKey, model }) {
  const match = /^data:(image\/[a-zA-Z+.-]+);base64,(.+)$/.exec(base64DataUrl || '');
  if (!match) throw new Error('Image invalide (attendu data:image/...;base64,...)');
  const mimeType = match[1];
  const data = match[2];

  const prompt = `Tu es un expert en inventaire pour un magasin de décoration (DECO SHOP).
Analyse la photo fournie et renvoie un JSON strict conforme au schéma:
- categorie: parmi (Mobilier, Luminaire, Textile, Décoration murale, Vaisselle, Électroménager, Jardin, Rangement, Jouet, Électronique, Autre)
- marque: nom de la marque visible ou reconnaissable ("" si inconnue)
- modele: nom/référence du modèle ("" si inconnu)
- description: description courte et précise en français (1 à 2 phrases : matériaux, style, usage)
- code_barres: code-barres EAN/UPC/GTIN visible sur l'étiquette (uniquement chiffres, "" si absent)
- couleur: nom de la couleur principale en français (ex: "Bleu nuit", "Bordeaux", "Bois clair")
- ref_couleur: référence numérique de la couleur si imprimée sur l'étiquette (ex: "020", "035"), "" si absente
- taille: dimensions ou taille (ex: "L120 x l60 x H75 cm", "Ø30 cm", ou pour la literie "90x190", "140x190"), "" si inconnu
- taille_canape: pour un canapé uniquement, parmi ("1 place", "2 places", "3 places", "Angle", "Méridienne"), sinon ""
- prix_achat: prix d'achat grossiste estimé en EUR (nombre ; 0 si inconnu)
- prix_vente: prix de vente public conseillé estimé en EUR (nombre ; 0 si inconnu)

Réponds STRICTEMENT en JSON conforme au schéma, sans commentaire ni markdown.`;

  return callGemini({
    parts: [
      { text: prompt },
      { inline_data: { mime_type: mimeType, data } },
    ],
    apiKey: resolveKey(apiKey),
    model: resolveModel(model),
  });
}

export async function analyzeBarcode({ barcode, apiKey, model }) {
  const code = String(barcode || '').trim();
  if (!code) throw new Error('Code-barres manquant');
  const prompt = `Tu es un expert produit avec une connaissance des codes EAN/UPC/GTIN.
On a scanné le code-barres: "${code}".
Identifie le produit au mieux de ta connaissance et renvoie un JSON strict:
- categorie: (Mobilier, Luminaire, Textile, Décoration murale, Vaisselle, Électroménager, Jardin, Rangement, Jouet, Électronique, Autre)
- marque, modele, description (français, concis)
- code_barres: "${code}" (garde le code scanné tel quel)
- couleur, ref_couleur (si connues)
- taille (ex: "90x190" pour literie, "L120 x H75 cm" pour mobilier)
- taille_canape (si canapé : "1 place", "2 places", "3 places", "Angle", "Méridienne", sinon "")
- prix_achat: prix d'achat estimé EUR (0 si inconnu)
- prix_vente: prix de vente public estimé EUR (0 si inconnu)

Si le produit est totalement inconnu, renvoie chaînes vides et 0 pour les nombres,
mais CONSERVE code_barres = "${code}".
Réponds uniquement en JSON conforme au schéma.`;

  return callGemini({
    parts: [{ text: prompt }],
    apiKey: resolveKey(apiKey),
    model: resolveModel(model),
  });
}
