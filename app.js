// ------------------------------------------------------------------
// MTG Scanner
// Flujo: foto -> Gemini Vision AI -> Scryfall API -> Google Apps Script -> Google Sheets
// ------------------------------------------------------------------
// Las claves APPS_SCRIPT_URL y GEMINI_API_KEY se definen en config.js
// (cargado antes que este script en index.html, excluido del repo via .gitignore)
// ------------------------------------------------------------------

const els = {
  cameraInput: document.getElementById("cameraInput"),
  preview: document.getElementById("preview"),
  ocrStatus: document.getElementById("ocrStatus"),

  resultSection: document.getElementById("resultSection"),
  cardImage: document.getElementById("cardImage"),
  cardName: document.getElementById("cardName"),
  cardSet: document.getElementById("cardSet"),
  cardPriceUsd: document.getElementById("cardPriceUsd"),
  cardPriceEur: document.getElementById("cardPriceEur"),
  researchBtn: document.getElementById("researchBtn"),
  ownerInputs: [...document.querySelectorAll('input[name="owner"]')],
  addToSheetBtn: document.getElementById("addToSheetBtn"),
  sheetStatus: document.getElementById("sheetStatus"),
  foilToggleBtn: document.getElementById("foilToggleBtn"),
  cardFoilCheckbox: document.getElementById("cardFoilCheckbox"),

  priceNote: document.getElementById("priceNote"),
  versionPicker: document.getElementById("versionPicker"),
  versionSummary: document.getElementById("versionSummary"),
  versionGrid: document.getElementById("versionGrid"),

  manualSection: document.getElementById("manualSection"),
  manualNameInput: document.getElementById("manualNameInput"),
  manualSearchBtn: document.getElementById("manualSearchBtn"),
};

// Si falta un elemento, la página guardada es de una versión anterior a este código:
// se borra esa copia y se recarga una sola vez.
const RELOAD_KEY = "mtg-scanner-reloaded";
if (Object.values(els).includes(null)) {
  if (!sessionStorage.getItem(RELOAD_KEY)) {
    sessionStorage.setItem(RELOAD_KEY, "1");
    caches
      .keys()
      .then((names) => Promise.all(names.map((name) => caches.delete(name))))
      .finally(() => location.reload());
  }
} else {
  sessionStorage.removeItem(RELOAD_KEY);
}

let currentCard = null; // último resultado de Scryfall
let isFoil = false; // si la carta escaneada/seleccionada es foil

function setFoilState(foil) {
  isFoil = foil;
  els.foilToggleBtn.textContent = foil ? "✨ Foil: Sí" : "✨ Foil: No";
  els.foilToggleBtn.classList.toggle("active", foil);
  els.foilToggleBtn.setAttribute("aria-pressed", String(foil));
  if (els.cardFoilCheckbox.checked !== foil) els.cardFoilCheckbox.checked = foil;
  if (currentCard) updatePriceFields();
}

els.foilToggleBtn.addEventListener("click", () => setFoilState(!isFoil));
els.cardFoilCheckbox.addEventListener("change", () => setFoilState(els.cardFoilCheckbox.checked));

function isConfigReady() {
  try {
    const key = GEMINI_API_KEY;
    const url = APPS_SCRIPT_URL;
    if (!key || !url) return false;
    if (key.startsWith("http")) return false;
    return true;
  } catch {
    return false;
  }
}

if (!isConfigReady()) {
  setStatus(
    els.ocrStatus,
    "Configuración incompleta o desactualizada. Borrá caché del sitio y recargá (config.js con GEMINI_API_KEY y APPS_SCRIPT_URL).",
    "err"
  );
}


// --------------------------- Captura + OCR ---------------------------

els.cameraInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (!isConfigReady()) return;

  els.resultSection.hidden = true;
  els.manualSection.hidden = true;

  const imgBitmap = await createImageBitmap(file);
  const canvas = els.preview;
  const ctx = canvas.getContext("2d");

  // Reducimos la imagen para que el OCR sea más rápido
  const maxWidth = 900;
  const scale = Math.min(1, maxWidth / imgBitmap.width);
  canvas.width = imgBitmap.width * scale;
  canvas.height = imgBitmap.height * scale;
  ctx.drawImage(imgBitmap, 0, 0, canvas.width, canvas.height);
  canvas.hidden = false;

  // Gemini recibe más resolución que la vista previa: necesita leer la línea chica
  // de abajo a la izquierda (edición, número e idioma), que define la versión exacta.
  const geminiCanvas = document.createElement("canvas");
  const maxGeminiSide = 2048;
  const gScale = Math.min(1, maxGeminiSide / Math.max(imgBitmap.width, imgBitmap.height));
  geminiCanvas.width = Math.round(imgBitmap.width * gScale);
  geminiCanvas.height = Math.round(imgBitmap.height * gScale);
  geminiCanvas.getContext("2d").drawImage(imgBitmap, 0, 0, geminiCanvas.width, geminiCanvas.height);

  await runVisionAndSearch(geminiCanvas);
});

async function runVisionAndSearch(canvas) {
  setStatus(els.ocrStatus, "Analizando imagen con IA (Gemini)...");
  try {
    const base64Image = canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
    
    const cardData = await identifyCardWithGemini(base64Image, GEMINI_API_KEY);
    
    if (!cardData || !(cardData.name || cardData.printed_name)) {
      setStatus(els.ocrStatus, "La IA no pudo identificar la carta. Escribí el nombre a mano abajo.", "err");
      els.manualSection.hidden = false;
      return;
    }

    const readName = cardData.printed_name || cardData.name;
    setStatus(els.ocrStatus, `Leído: "${readName}". Buscando en Scryfall...`);
    const { card, exact } = await findScannedCard(cardData);

    if (!card) {
      setStatus(els.ocrStatus, "No se encontró en Scryfall. Corregí el nombre abajo.", "err");
      els.manualNameInput.value = readName;
      els.manualSection.hidden = false;
      return;
    }

    await presentCard(card, { lang: normalizeLang(cardData.lang), exact, statusEl: els.ocrStatus });
  } catch (err) {
    console.error("Vision error:", err);
    setStatus(els.ocrStatus, `${err.message.replace(/\.?$/, ".")} También podés escribir el nombre abajo.`, "err");
    els.manualSection.hidden = false;
  }
}

const GEMINI_PROMPT = `Identify this Magic: The Gathering card from the photo. The card may be printed in any language, often Spanish.
Return ONLY a JSON object with these string fields:
- "name": the official English card name. If the card is not in English, identify it by its art, mana cost, type and rules text; do not translate the title literally.
- "printed_name": the title exactly as printed on the card, in its original language, with accents.
- "set": the set code printed in the bottom-left corner (e.g. "SOA"). If it is not printed, deduce it from the expansion symbol only if you are sure.
- "number": the collector number printed in the bottom-left corner (e.g. "0031" or "149/249").
- "lang": the language code printed next to the set code (e.g. "EN", "SP", "ES"). If it is not printed, the language of the rules text.
Copy "set" and "number" character by character. Use an empty string for anything you cannot read; never guess the number.`;

// Traduce el error de Gemini a qué pasó y qué hacer. El detalle completo queda en la consola.
function geminiErrorMessage(status, body) {
  if (status === 429) {
    // Google indica qué cuota se agotó en quotaId, ej: "GenerateRequestsPerDayPerProjectPerModel-FreeTier".
    if (/PerDay/i.test(body)) {
      return "Llegaron al límite diario de fotos de Gemini, que comparten entre todos. Se renueva a la madrugada (429).";
    }
    if (/PerMinute/i.test(body)) {
      return "Llegaron al límite de fotos por minuto de Gemini, que comparten entre todos. Esperá un minuto y sacá la foto de nuevo (429).";
    }
    return "Llegaron al límite de uso de Gemini, que comparten entre todos. Esperá un minuto; si sigue igual, probá mañana (429).";
  }
  if (status >= 500) {
    return `Los servidores de Google están saturados o con problemas; no es un límite de ustedes. Probá de nuevo en unos segundos (${status}).`;
  }
  if (body.includes("API key not valid")) {
    return `La API key de Gemini no es válida: creá una nueva en AI Studio y actualizá el secret (${status}).`;
  }
  return `Gemini rechazó la consulta (${status}): ${body.slice(0, 120)}.`;
}

async function identifyCardWithGemini(base64Data, apiKey) {
  const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent";
  
  const payload = {
    contents: [{
      parts: [
        { text: GEMINI_PROMPT },
        { inline_data: { mime_type: "image/jpeg", data: base64Data } }
      ]
    }],
    generationConfig: { temperature: 0, responseMimeType: "application/json" }
  };

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errBody = await response.text();
    console.error(`Gemini ${response.status}:`, errBody);
    throw new Error(geminiErrorMessage(response.status, errBody));
  }

  const data = await response.json();
  
  // Detectar si Gemini bloqueó la respuesta por safety filters
  if (!data.candidates || data.candidates.length === 0) {
    throw new Error("Gemini no devolvió candidatos (posible filtro de seguridad).");
  }
  
  const textResponse = data.candidates[0].content.parts[0].text;
  
  try {
    const cleanJson = textResponse.replace(/```json\n?/g, "").replace(/```/g, "").trim();
    return JSON.parse(cleanJson);
  } catch (e) {
    // Si no puede parsear JSON, intentar extraer el nombre del texto libre
    console.warn("Gemini respuesta no-JSON:", textResponse);
    throw new Error(`Gemini respondió pero no en formato JSON: "${textResponse.slice(0, 80)}".`);
  }
}

// --------------------------- Scryfall ---------------------------

// Scryfall admite unas 2 búsquedas por segundo y unas 10 consultas directas por segundo.
let scryfallQueue = Promise.resolve();

function scryfallGet(path) {
  const pause = /^\/cards\/(search|named)/.test(path) ? 500 : 100;
  const request = scryfallQueue.then(async () => {
    const res = await fetch(`https://api.scryfall.com${path}`);
    if (res.ok) return res.json();
    if (res.status === 404) return null; // no existe esa carta
    throw new Error(`Scryfall no respondió bien (${res.status}). Probá de nuevo en un minuto.`);
  });
  scryfallQueue = request.catch(() => {}).then(() => sleep(pause));
  return request;
}

function scryfallSearch(query, params = "") {
  return scryfallGet(`/cards/search?q=${encodeURIComponent(query)}${params}`);
}

function scryfallPrint(set, number, lang) {
  const path = [set, number, lang].filter(Boolean).map(encodeURIComponent).join("/");
  return scryfallGet(`/cards/${path}`);
}

// Las cartas imprimen algunos códigos de idioma distintos a los de Scryfall (ej: SP = español).
const PRINTED_LANGS = { sp: "es", jp: "ja", kr: "ko", cs: "zhs", ct: "zht" };
const SCRYFALL_LANGS = ["en", "es", "fr", "de", "it", "pt", "ja", "ko", "ru", "zhs", "zht"];

function normalizeLang(lang) {
  const code = String(lang || "").trim().toLowerCase();
  const mapped = PRINTED_LANGS[code] || code;
  return SCRYFALL_LANGS.includes(mapped) ? mapped : "en";
}

// "0031" -> "31", "149/249" -> "149"
function normalizeNumber(number) {
  return String(number || "").trim().split("/")[0].trim().replace(/^0+(?=\d)/, "").toLowerCase();
}

function normalizeName(name) {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

// Todos los nombres de una carta: en inglés, impreso y los de cada cara.
function hasName(card, name) {
  const wanted = normalizeName(name);
  if (!wanted) return false;
  return [card, ...(card.card_faces || [])]
    .flatMap((c) => [c.name, c.printed_name, c.flavor_name])
    .some((n) => normalizeName(n) === wanted);
}

// Devuelve la carta y si la versión es segura (leída del número de colección).
async function findScannedCard({ name, printed_name: printedName, set, number, lang }) {
  const setCode = String(set || "").trim().toLowerCase();
  const collectorNumber = normalizeNumber(number);
  const language = normalizeLang(lang);

  if (setCode && collectorNumber) {
    const print = await scryfallPrint(setCode, collectorNumber);
    // Se comprueba el nombre: con un dígito mal leído saldría otra carta.
    if (print && (hasName(print, name) || hasName(print, printedName))) {
      return { card: print, exact: true };
    }
    if (print && language !== "en") {
      const localized = await scryfallPrint(setCode, collectorNumber, language);
      if (localized && hasName(localized, printedName)) return { card: print, exact: true };
    }
  }

  // El nombre impreso es lo que se ve en la carta; la traducción de la IA puede fallar.
  let card = null;
  if (language !== "en" && printedName) card = await findByPrintedName(printedName, language);
  if (!card) card = await findByName(name || printedName);
  if (card && setCode && card.set !== setCode) {
    card = (await scryfallGet(`/cards/named?exact=${encodeURIComponent(card.name)}&set=${encodeURIComponent(setCode)}`)) || card;
  }
  return { card, exact: false };
}

// Busca por el título tal como está impreso en otro idioma.
async function findByPrintedName(name, lang) {
  const clean = name.replace(/["\\]/g, "").trim();
  if (!clean) return null;
  const result = await scryfallSearch(`!"${clean}" lang:${lang || "any"}`, "&unique=prints&order=released");
  const cards = result?.data || [];
  // Scryfall ignora los acentos: "Relámpago" (es) también trae "Relâmpago" (pt).
  const sameSpelling = (c) =>
    [c, ...(c.card_faces || [])].some((f) => f.printed_name?.toLowerCase() === clean.toLowerCase());
  const match = cards.find((c) => sameSpelling(c) && c.lang === "es") || cards.find(sameSpelling) || cards[0];
  return match ? scryfallGet(`/cards/named?exact=${encodeURIComponent(match.name)}`) : null;
}

// Acepta el nombre en inglés o en otro idioma.
async function findByName(name) {
  return (
    (await scryfallGet(`/cards/named?exact=${encodeURIComponent(name)}`)) ||
    (await findByPrintedName(name)) ||
    (await scryfallGet(`/cards/named?fuzzy=${encodeURIComponent(name)}`))
  );
}

// Usa la imagen y el link de la carta en su idioma, con los precios de la versión en inglés
// (las traducciones vienen sin precio en Scryfall).
async function localizeCard(card, lang) {
  if (lang === "en" || card.lang === lang) return card;
  const localized = await scryfallPrint(card.set, card.collector_number, lang).catch(() => null);
  if (!localized) return card;
  const hasImage = extractImageUrl(localized) && !["placeholder", "missing"].includes(localized.image_status);
  return {
    ...card,
    lang,
    pricesFromEnglish: true,
    scryfall_uri: localized.scryfall_uri,
    ...(hasImage && { image_uris: localized.image_uris, card_faces: localized.card_faces }),
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function extractImageUrl(card) {
  if (card.image_uris) return card.image_uris.normal;
  if (card.card_faces && card.card_faces[0] && card.card_faces[0].image_uris) {
    return card.card_faces[0].image_uris.normal;
  }
  return "";
}

function getCardPrices(card, foil) {
  const prices = card.prices || {};
  if (foil) {
    return { usd: prices.usd_foil || null, eur: prices.eur_foil || null };
  }
  return { usd: prices.usd || null, eur: prices.eur || null };
}

function updatePriceFields() {
  if (!currentCard) return;
  const { usd, eur } = getCardPrices(currentCard, isFoil);
  els.cardPriceUsd.value = usd ? `$${usd}` : "N/D";
  els.cardPriceEur.value = eur ? `€${eur}` : "N/D";
}

function formatEdition(card) {
  if (!card.set_name) return "";
  const lang = card.lang && card.lang !== "en" ? ` ${card.lang.toUpperCase()}` : "";
  return `${card.set_name} (${(card.set || "").toUpperCase()}) #${card.collector_number}${lang}`;
}

function showCard(card) {
  currentCard = card;
  els.cardImage.src = extractImageUrl(card);
  els.cardName.value = card.name || "";
  els.cardSet.value = formatEdition(card);
  els.priceNote.hidden = !card.pricesFromEnglish;
  els.cardFoilCheckbox.checked = isFoil;
  updatePriceFields();
  els.resultSection.hidden = false;
  els.sheetStatus.textContent = "";
}

// --------------------------- Elegir versión por el arte ---------------------------

let presentId = 0; // descarta respuestas de una carta anterior

async function presentCard(card, { lang = "en", exact = false, statusEl }) {
  const id = ++presentId;
  els.versionPicker.hidden = true;
  els.versionPicker.open = false;
  const localized = await localizeCard(card, lang);
  if (id !== presentId) return;
  showCard(localized);
  setStatus(statusEl, "¡Carta identificada! ✓", "ok");

  const result = await scryfallSearch(`!"${card.name}" game:paper`, "&unique=prints&order=released").catch(() => null);
  if (id !== presentId) return;
  const versions = result?.data || [];
  if (versions.length < 2) return;

  els.versionSummary.textContent = `Elegir otra versión (${result.total_cards})`;
  els.versionGrid.replaceChildren(...versions.map((version) => versionButton(version, lang)));
  markVersion(card);
  els.versionPicker.hidden = false;
  if (!exact) {
    els.versionPicker.open = true;
    setStatus(statusEl, "Carta encontrada, pero no pude confirmar la versión. Elegí abajo la que tenga el mismo arte.");
  }
}

function versionButton(version, lang) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.id = version.id;

  const img = document.createElement("img");
  img.loading = "lazy";
  img.alt = "";
  img.src = extractImageUrl(version).replace("/normal/", "/small/");

  const label = document.createElement("span");
  label.textContent = `${version.set_name} #${version.collector_number}`;

  button.append(img, label);
  button.addEventListener("click", async () => {
    const id = ++presentId;
    markVersion(version);
    const localized = await localizeCard(version, lang);
    if (id !== presentId) return;
    showCard(localized);
    els.versionPicker.open = false;
    els.cardImage.scrollIntoView({ block: "center" });
  });
  return button;
}

function markVersion(card) {
  for (const button of els.versionGrid.children) {
    button.setAttribute("aria-pressed", String(button.dataset.id === card.id));
  }
}

// --------------------------- Búsqueda manual / re-búsqueda ---------------------------

async function searchByName(name, statusEl) {
  if (!name) return;
  setStatus(statusEl, "Buscando en Scryfall...");
  try {
    const card = await findByName(name);
    if (!card) {
      setStatus(statusEl, "No se encontró ninguna carta con ese nombre.", "err");
      return;
    }
    await presentCard(card, { statusEl });
  } catch (err) {
    console.error(err);
    setStatus(statusEl, "No se pudo buscar en Scryfall. Revisá la conexión y probá de nuevo.", "err");
  }
}

els.manualSearchBtn.addEventListener("click", () => searchByName(els.manualNameInput.value.trim(), els.ocrStatus));
els.researchBtn.addEventListener("click", () => searchByName(els.cardName.value.trim(), els.sheetStatus));

// --------------------------- Persona (hoja de destino) ---------------------------

const OWNER_KEY = "mtg-scanner-owner";

function getOwner() {
  return els.ownerInputs.find((input) => input.checked)?.value || "";
}

// Recuerda la última persona elegida en este dispositivo.
for (const input of els.ownerInputs) {
  input.checked = input.value === localStorage.getItem(OWNER_KEY);
  input.addEventListener("change", () => {
    localStorage.setItem(OWNER_KEY, input.value);
    els.sheetStatus.textContent = "";
  });
}

// --------------------------- Guardar en Google Sheets ---------------------------

els.addToSheetBtn.addEventListener("click", async () => {
  if (!isConfigReady()) {
    setStatus(els.sheetStatus, "Falta APPS_SCRIPT_URL en config.js.", "err");
    return;
  }
  const scriptUrl = APPS_SCRIPT_URL;
  if (!currentCard) return;

  const owner = getOwner();
  if (!owner) {
    setStatus(els.sheetStatus, "Elegí de quién es la carta antes de guardarla.", "err");
    return;
  }

  const { usd, eur } = getCardPrices(currentCard, isFoil);
  const payload = {
    owner,
    name: els.cardName.value,
    setName: els.cardSet.value,
    foil: isFoil,
    priceUsd: usd || "",
    priceEur: eur || "",
    imageUrl: extractImageUrl(currentCard),
    scryfallUri: currentCard.scryfall_uri || "",
  };

  setStatus(els.sheetStatus, `Guardando en la hoja de ${owner}...`);
  try {
    // Content-Type text/plain evita el preflight CORS que Apps Script no soporta.
    const res = await fetch(scriptUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => null);
    if (json?.status === "ok" && json.sheet === owner) {
      setStatus(els.sheetStatus, `¡Agregada a la hoja de ${owner}! ✓`, "ok");
    } else if (json?.status === "ok") {
      // Un Code.gs anterior ignora "owner" y guarda todo en la hoja "Cartas".
      setStatus(els.sheetStatus, `Se guardó, pero no en la hoja de ${owner}. Falta actualizar Code.gs en Apps Script.`, "err");
    } else if (json?.status === "error") {
      setStatus(els.sheetStatus, `No se pudo guardar: ${json.message}`, "err");
    } else {
      setStatus(els.sheetStatus, "Se envió, pero no se pudo confirmar. Revisá la hoja.", "ok");
    }
  } catch (err) {
    console.error(err);
    setStatus(els.sheetStatus, "Error de conexión con Apps Script.", "err");
  }
});

// --------------------------- Utils ---------------------------

function setStatus(el, text, type) {
  el.textContent = text;
  el.classList.remove("ok", "err");
  if (type) el.classList.add(type);
}

// Service worker (opcional, para poder "instalar" la app)
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  });
}
