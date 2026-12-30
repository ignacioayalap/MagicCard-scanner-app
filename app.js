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

  manualSection: document.getElementById("manualSection"),
  manualNameInput: document.getElementById("manualNameInput"),
  manualSearchBtn: document.getElementById("manualSearchBtn"),
};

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

  // Reducimos resolución específicamente para Gemini (1024px es más que suficiente)
  const geminiCanvas = document.createElement("canvas");
  const maxGeminiWidth = 1024;
  const gScale = Math.min(1, maxGeminiWidth / canvas.width);
  geminiCanvas.width = canvas.width * gScale;
  geminiCanvas.height = canvas.height * gScale;
  geminiCanvas.getContext("2d").drawImage(canvas, 0, 0, geminiCanvas.width, geminiCanvas.height);

  await runVisionAndSearch(geminiCanvas);
});

async function runVisionAndSearch(canvas) {
  setStatus(els.ocrStatus, "Analizando imagen con IA (Gemini)...");
  try {
    const base64Image = canvas.toDataURL("image/jpeg", 0.75).split(",")[1];
    
    const cardData = await identifyCardWithGemini(base64Image, GEMINI_API_KEY);
    
    if (!cardData || !cardData.name) {
      setStatus(els.ocrStatus, "La IA no pudo identificar la carta. Escribí el nombre a mano abajo.", "err");
      els.manualSection.hidden = false;
      return;
    }

    setStatus(els.ocrStatus, `Leído: "${cardData.name}" (Set: ${cardData.set || '?'}). Buscando en Scryfall...`);
    const card = await searchScryfall(cardData.name, cardData.set);

    if (!card) {
      setStatus(els.ocrStatus, "No se encontró en Scryfall. Corregí el nombre abajo.", "err");
      els.manualNameInput.value = cardData.name;
      els.manualSection.hidden = false;
      return;
    }

    setStatus(els.ocrStatus, "¡Carta identificada! ✓", "ok");
    showCard(card);
  } catch (err) {
    console.error("Vision error:", err);
    setStatus(els.ocrStatus, `${err.message.replace(/\.?$/, ".")} También podés escribir el nombre abajo.`, "err");
    els.manualSection.hidden = false;
  }
}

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
        { text: "Identify this Magic: The Gathering card. Return ONLY a valid JSON object with 'name' (the exact card name in English) and 'set' (the 3-letter set code if visible or guessable from the expansion symbol, otherwise empty string). Example: {\"name\": \"Black Lotus\", \"set\": \"lea\"}. Do not include markdown formatting or backticks, just the raw JSON." },
        { inline_data: { mime_type: "image/jpeg", data: base64Data } }
      ]
    }]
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

async function scryfallFuzzy(name) {
  const url = `https://api.scryfall.com/cards/named?fuzzy=${encodeURIComponent(name)}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  return res.json();
}

async function searchScryfall(name, setCode) {
  if (setCode) {
    const url = `https://api.scryfall.com/cards/named?exact=${encodeURIComponent(name)}&set=${encodeURIComponent(setCode.toLowerCase())}`;
    const res = await fetch(url);
    if (res.ok) return res.json();
    await sleep(100); // Pausa antes del fallback para no saturar Scryfall
  }
  // Fallback a fuzzy search si no hay set o si falló la búsqueda exacta
  return await scryfallFuzzy(name);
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

function showCard(card) {
  currentCard = card;
  els.cardImage.src = extractImageUrl(card);
  els.cardName.value = card.name || "";
  els.cardSet.value = card.set_name ? `${card.set_name} (${(card.set || "").toUpperCase()})` : "";
  els.cardFoilCheckbox.checked = isFoil;
  updatePriceFields();
  els.resultSection.hidden = false;
  els.sheetStatus.textContent = "";
}

// --------------------------- Búsqueda manual / re-búsqueda ---------------------------

els.manualSearchBtn.addEventListener("click", async () => {
  const name = els.manualNameInput.value.trim();
  if (!name) return;
  setStatus(els.ocrStatus, "Buscando en Scryfall...");
  const card = await scryfallFuzzy(name);
  if (!card) {
    setStatus(els.ocrStatus, "No se encontró ninguna carta con ese nombre.", "err");
    return;
  }
  setStatus(els.ocrStatus, "¡Carta identificada! ✓", "ok");
  showCard(card);
});

els.researchBtn.addEventListener("click", async () => {
  const name = els.cardName.value.trim();
  if (!name) return;
  setStatus(els.sheetStatus, "Buscando de nuevo...");
  const card = await scryfallFuzzy(name);
  if (!card) {
    setStatus(els.sheetStatus, "No se encontró ninguna carta con ese nombre.", "err");
    return;
  }
  showCard(card);
});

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
